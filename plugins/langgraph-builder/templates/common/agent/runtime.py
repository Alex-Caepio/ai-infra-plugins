"""One writer per thread, locked by the local CLI or the queue worker."""
import fcntl
import hashlib
import json
import re
from contextlib import contextmanager
from functools import cache
from pathlib import Path
from uuid import uuid4

from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.errors import GraphDrained
from langgraph.types import Command

from .adapters import load_model
from .graph import TEMPLATE, build_graph

SPEC = json.loads((Path(__file__).resolve().parents[1] / "agent.json").read_text("utf-8"))


def graph_version(spec):
    base = f"{TEMPLATE}/1"
    if TEMPLATE != "flow":
        return base
    # agent.json is canonical and independent of labels and drawing positions.
    return base + "/" + hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()


GRAPH_VERSION = graph_version(SPEC)


@contextmanager
def locked_thread(root, thread_id):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", thread_id):
        raise ValueError("Invalid thread ID")
    directory = Path(root) / thread_id
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink():
        raise ValueError("A thread directory cannot be a symbolic link")
    with (directory / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise BlockingIOError("Thread is busy. Check status after the current run.") from exc
        yield directory


def _approval_requests(pause):
    # A deferred gate holds a stable, individually addressable request per
    # branch. Its own LangGraph interrupt ID changes after each decision.
    if TEMPLATE == "flow" and "approvals" in pause.value:
        return pause.value["approvals"]
    return [{"interrupt_id": pause.id, **pause.value}]


def valid_decision(request, payload):
    """Validate before committing a resume, both at enqueue and execution."""
    def text(field, limit):
        value = payload.get(field)
        return (isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip())
                and "\x00" not in value and not re.search(r"[\ud800-\udfff]", value))

    if (type(payload.get("revision")) is not int or request["revision"] != payload["revision"]
            or request["interrupt_id"] != payload.get("interrupt_id")):
        return False
    decision = payload.get("decision")
    if "edited_text" in payload and not (
        TEMPLATE == "flow" and request.get("can_edit") is True
        and decision in ("approve", "revise") and text("edited_text", 65536)
    ):
        return False
    if decision == "revise":
        return TEMPLATE == "flow" and request.get("can_revise") is True and text("comment", 2000)
    return decision in ("approve", "reject") and "comment" not in payload


def describe(snapshot):
    if snapshot.interrupts:
        pause = snapshot.interrupts[0]
        return {"status": "waiting", **_approval_requests(pause)[0], **pause.value}
    if snapshot.next or snapshot.tasks:
        # A crash can leave all task writes saved but the step checkpoint missing.
        # The next invocation applies the writes, even when no task needs rerunning.
        return {"status": "unfinished", "next": list(snapshot.next)}
    result = {"status": snapshot.values.get("status", "new")}
    if TEMPLATE == "flow" and snapshot.values.get("reason") == "iteration_limit":
        result["reason"] = "iteration_limit"
        result["text"] = snapshot.values.get("text", "")
    if (result["status"] in ("completed", "published")
            or TEMPLATE == "flow" and result["status"] == "rejected"):
        result["text"] = snapshot.values["text"]
    return result


async def run(action, thread_id, *, data_dir, question=None, interrupt_id=None,
              revision=None, decision=None, edited_text=None, comment=None,
              control=None, spec=SPEC, model=None):
    payload = {"question": question, "interrupt_id": interrupt_id,
               "revision": revision, "decision": decision}
    if edited_text is not None:
        payload["edited_text"] = edited_text
    if comment is not None:
        payload["comment"] = comment
    with locked_thread(data_dir, thread_id) as directory:
        async with AsyncSqliteSaver.from_conn_string(str(directory / "state.db")) as saver:
            return await _execute(saver, thread_id, action, payload, directory=directory,
                                  control=control, spec=spec, model=model)


async def run_queued(saver, thread_id, action, payload, *, control, receiver, model=None, spec=SPEC):
    """Run an accepted event under the worker's exclusive thread lock."""
    if action not in ("start", "resume", "recover"):
        raise ValueError("Invalid queued action")
    if TEMPLATE == "review-team" and receiver is None:
        raise ValueError("A server reply receiver is required")
    return await _execute(saver, thread_id, action, payload, replay=True, receiver=receiver,
                          control=control, spec=spec, model=model)


async def _execute(saver, thread_id, action, payload, *, control, spec, model,
                   directory=None, receiver=None, replay=False, live=None):
    if action != "resume" and ("comment" in payload or "edited_text" in payload):
        raise ValueError("Review fields require a decision")
    if spec["spec_version"] != 1 or spec["template"] != TEMPLATE:
        raise ValueError("Incompatible agent.json. Use the original template and version.")
    version = graph_version(spec) if TEMPLATE == "flow" else GRAPH_VERSION
    cfg = {
        "configurable": {"thread_id": thread_id},
        # Each sequential step commits one visit. Let the graph report its
        # own budget exhaustion, even on a long route with feedback edges.
        "recursion_limit": (len(spec["nodes"]) + 2 * sum(
            n["kind"] == "approval" for n in spec["nodes"]
        )) * spec.get("max_iterations", 10) + 2
        if TEMPLATE == "flow" else 64,
        "metadata": {"execution_id": str(uuid4()), "graph_version": version},
    }

    @cache
    def get_model():
        return model if model is not None else load_model(spec)

    options = {"lab": model == "fake", "live": live} if TEMPLATE == "flow" else {}
    graph = build_graph(saver, spec, directory, get_model, receiver=receiver, **options)
    snap = await graph.aget_state(cfg)
    if action == "status":
        return describe(snap)
    if snap.metadata is not None and snap.metadata.get("graph_version") != version:
        raise ValueError("Use the original graph version or migrate the saved thread")

    # A worker can die after a checkpoint but before acknowledging the event.
    # Once the event has advanced the graph, never inject its input a second time.
    if replay and snap.metadata is not None:
        if snap.interrupts:
            # A committed vote may have reached another interrupt before the
            # worker acknowledged the event. Never use that vote twice.
            if (action != "resume" or (TEMPLATE == "flow" and payload.get("interrupt_id")
                    and snap.values.get("last_resume_id") == payload["interrupt_id"])):
                return describe(snap)
        elif snap.next or snap.tasks:
            action = "recover"
        else:
            return describe(snap)

    if action == "start" and snap.metadata is None:
        question = payload.get("question")
        if not question or not question.strip():
            raise ValueError("A question is required")
        get_model()  # Validate configuration before the first checkpoint.
        data = {"ticket_id": thread_id, "question": question}
    elif action == "resume" and len(snap.interrupts) == 1:
        pause = snap.interrupts[0]
        if not any(valid_decision(p, payload) for p in _approval_requests(pause)):
            raise ValueError("Stale or invalid decision. Check status.")
        vote = payload["decision"]
        if TEMPLATE == "flow":
            vote = {k: payload[k] for k in ("decision", "interrupt_id", "edited_text", "comment")
                    if k in payload}
        data = Command(resume={pause.id: vote})
    elif action == "recover" and (snap.next or snap.tasks) and not snap.interrupts:
        data = None
    else:
        raise ValueError("Action unavailable for this thread. Check status.")
    try:
        await graph.ainvoke(data, cfg, durability="sync", control=control, version="v2")
    except GraphDrained:
        # A worker can drain before the approval node consumes its decision.
        # Requeue that event instead of requesting a second vote.
        latest = await graph.aget_state(cfg)
        if (replay and action == "resume"
                and any(p["interrupt_id"] == payload["interrupt_id"]
                        for i in latest.interrupts for p in _approval_requests(i))):
            return {"status": "unfinished", "next": list(latest.next)}
        return describe(latest)
    return describe(await graph.aget_state(cfg))
