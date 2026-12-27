"""One offline LangGraph Lab request. The host supplies a private copy of agent/."""
import asyncio
import fcntl
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.graph import START
from langgraph.runtime import get_runtime
from langgraph.types import Command

from agent.adapters import FakeModel
from agent.graph import TEMPLATE, build_graph


class LabError(Exception):
    """Only these fixed messages are safe to display in the workbench."""


def check(ok, message):
    if not ok:
        raise LabError(message)


def text(value):
    check(isinstance(value, str) and value.strip() and len(value) <= 512,
          "Введите от 1 до 512 символов.")
    return value


def validate_request(req):
    check(isinstance(req, dict) and req.get("template") == TEMPLATE, "Неверный шаблон.")
    check(isinstance(req.get("thread"), str) and re.fullmatch(r"[a-z0-9-]{1,64}", req["thread"]),
          "Неверное имя потока.")
    if req.get("action") == "start":
        text(req.get("question"))
        rounds = req.get("rounds", 3)
        check(type(rounds) is int and 1 <= rounds <= 5, "Лимит раундов должен быть от 1 до 5.")
        check(req.get("fault", "none") in ("none", "transient", "timeout", "failure"),
              "Неизвестный сценарий сбоя.")


class PracticeModel(FakeModel):
    """Let the template's actual RetryPolicy and TimeoutPolicy handle faults."""

    def __init__(self, db, fault):
        self.db = db
        self.fault = fault

    async def before_call(self):
        info = get_runtime().execution_info
        attempt = info.node_attempt
        # A failed task does not create a new checkpoint. Preserve its attempts
        # separately from those of a subsequent recovery at the same point.
        await self.db.execute("INSERT OR REPLACE INTO lab_attempts VALUES (?, ?, ?)",
                              (info.checkpoint_id, self.fault, attempt))
        await self.db.commit()
        if self.fault == "failure":
            raise ConnectionError("Lab: service unavailable")
        if attempt == 1 and self.fault == "transient":
            raise ConnectionError("Lab: temporary error")
        if attempt == 1 and self.fault == "timeout":
            await asyncio.sleep(2)
        self.fault = "none"

    async def answer(self, *args):
        await self.before_call()
        return await super().answer(*args)

    async def draft(self, *args):
        await self.before_call()
        return await super().draft(*args)


async def discard(key, reply):
    """Exercise the delivery node without writing to a real inbox."""


def state_values(snap):
    state = dict(snap.values)
    if "messages" in state:
        state["messages"] = [
            {"type": msg.type, "content": msg.content,
             **({"tool_calls": msg.tool_calls} if getattr(msg, "tool_calls", None) else {}),
             **({"tool_call_id": msg.tool_call_id} if msg.type == "tool" else {})}
            for msg in state["messages"]
        ]
    return state


def edit_field(snap):
    if "revision" not in snap.values and not snap.values.get("messages"):
        return "question"
    if TEMPLATE == "review-team" and set(snap.next) == {"facts", "policy"}:
        return "text"
    return None


def status(snap):
    if snap.interrupts:
        return "waiting"
    if any(task.error for task in snap.tasks):
        return "failed"
    return "ready" if snap.next else "finished"


def checkpoint(config):
    return config["configurable"]["checkpoint_id"]


async def history(graph, cfg):
    # LangGraph returns newest first. Exclude its synthetic pre-START snapshot.
    return {checkpoint(s.config): s async for s in graph.aget_state_history(cfg)
            if s.metadata["source"] != "input"}


async def describe(graph, cfg, db, settings, selected):
    snapshots = await history(graph, cfg)
    head = next(iter(snapshots))
    selected = head if selected is None else selected
    check(selected in snapshots, "Контрольная точка не найдена.")
    parents = {key: checkpoint(s.parent_config) for key, s in snapshots.items()}
    ancestors = set(parents.values())
    branches = [
        {"id": key, "status": status(s), "question": s.values["question"],
         "text": s.values.get("text", "")}
        for key, s in snapshots.items() if key not in ancestors
    ]
    attempts = {}
    async with db.execute("SELECT id, fault, attempt FROM lab_attempts") as rows:
        async for ident, fault, count in rows:
            attempts[ident, fault == "failure"] = count
    # Follow the parent chain, never concatenate sibling timelines.
    frames = []
    current = selected
    while current in snapshots:
        snap = snapshots[current]
        parent = parents[current]
        nodes = snapshots[parent].next if parent in snapshots else ["START"]
        updated = snap.metadata["source"] == "update"
        frame = {
            "id": current, "parent": parent if parent in snapshots else None,
            "nodes": ["update_state"] if updated else list(nodes), "next": list(snap.next),
            "state": state_values(snap), "edit": edit_field(snap),
            "attempts": 0 if updated else attempts.get((parent, False), 0),
        }
        if snap.interrupts:
            pause = snap.interrupts[0]
            frame["interrupt"] = {"id": pause.id, "value": pause.value}
        if status(snap) == "failed":
            frame["attempts"] = attempts.get((current, True), 0)
            frame["failure"] = "ConnectionError · модель недоступна, попытки исчерпаны."
        frames.append(frame)
        current = parent
    result = {**settings, "head": head, "frames": frames[::-1], "branches": branches,
              "status": status(snapshots[selected])}
    if "interrupt" in frames[0]:
        result["interrupt"] = frames[0]["interrupt"]
    return result


async def execute(req, directory, saver):
    action = req["action"]
    cfg = {"configurable": {"thread_id": req["thread"]}}
    previous = await saver.aget_tuple(cfg)
    if action == "start":
        check(previous is None, "Поток уже существует. Откройте его или задайте новое имя.")
        settings = {"template": TEMPLATE, "thread": req["thread"],
                    "rounds": req.get("rounds", 3), "fault": req.get("fault", "none")}
        await saver.conn.execute("CREATE TABLE IF NOT EXISTS lab_attempts "
                                 "(id TEXT, fault TEXT, attempt INTEGER, PRIMARY KEY (id, fault))")
        await saver.conn.commit()
    else:
        check(previous is not None, "Поток не найден.")
        settings = json.loads(previous.metadata["lab"])
        check(settings["template"] == TEMPLATE, "Выберите исходный шаблон потока.")
        if action != "status":
            check(req.get("head") == checkpoint(previous.config),
                  "Состояние уже изменилось. Обновите поток.")
    # Checkpoint metadata only propagates scalar values.
    cfg["metadata"] = {"lab": json.dumps(settings)}
    spec = {"goal": "Offline practice", "model": "fake", "max_rounds": settings["rounds"],
            "max_attempts": 2, "timeout_seconds": 1}
    model = PracticeModel(saver.conn, "none")
    graph = build_graph(saver, spec, directory, lambda: model, receiver=discard)

    if action == "start":
        await graph.ainvoke({"ticket_id": req["thread"], "question": req["question"]}, cfg,
                            interrupt_before="*", durability="sync")
    elif action == "fork":
        snapshots = await history(graph, cfg)
        check(len(snapshots) < 150, "История заполнена. Начните новый поток.")
        base = snapshots.get(req.get("checkpoint"))
        check(base is not None and edit_field(base), "Выберите шаг START или draft.")
        field = edit_field(base)
        await graph.aupdate_state({**base.config, "metadata": cfg["metadata"]},
                                  {field: text(req.get("value"))},
                                  as_node=START if field == "question" else "draft")
    elif action != "status":
        snap = await graph.aget_state(cfg)
        allowed = {"waiting": ("approve", "reject"), "ready": ("step", "run"),
                   "failed": ("recover",), "finished": ()}
        check(action in allowed[status(snap)], "Действие недоступно. Обновите поток.")
        command = None
        if snap.interrupts:
            command = Command(resume={snap.interrupts[0].id: action})
        if snap.metadata["step"] == 0 and action != "recover":
            model.fault = settings["fault"]
        try:
            await graph.ainvoke(command, cfg, durability="sync",
                                interrupt_after=None if action == "run" else "*")
        except ConnectionError:
            if model.fault != "failure":
                raise
    return await describe(graph, cfg, saver.conn, settings,
                          req.get("checkpoint") if action == "status" else None)


async def main():
    req = json.load(sys.stdin)
    validate_request(req)
    root = Path(sys.argv[1])
    check(root.is_absolute(), "Неверный каталог данных.")
    directory = root / req["thread"]
    if req.get("action") == "start":
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = directory / "state.db"
    check(req.get("action") == "start" or db.is_file(), "Поток не найден.")
    check(not directory.is_symlink() and not db.is_symlink(), "Неверный каталог данных.")
    lock = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        async with AsyncSqliteSaver.from_conn_string(str(db)) as saver:
            return await execute(req, directory, saver)
    finally:
        os.close(lock)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(asyncio.run(main()), ensure_ascii=False))
    except LabError as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False))
    except BlockingIOError:
        print(json.dumps({"error": "Поток занят. Повторите запрос."}, ensure_ascii=False))
    except Exception:
        print(json.dumps({"error": "Не удалось выполнить шаг. Проверьте окружение и поток."},
                         ensure_ascii=False))
