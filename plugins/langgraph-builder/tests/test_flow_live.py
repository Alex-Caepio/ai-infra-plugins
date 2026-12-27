"""Exercise Lab and DeepSeek streams against staged code and a local HTTP fixture."""
from contextlib import redirect_stdout, redirect_stderr
import asyncio
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

import httpx
from langchain_deepseek import ChatDeepSeek

from flow_fixture import reviewed_flow

PLUGIN = Path(__file__).resolve().parents[1]
KEY = "sk-test-stream-only"
REASONING = "private-reasoning-marker"


def respond(request):
    assert str(request.url) == "https://api.deepseek.com/chat/completions"
    assert request.headers["authorization"] == "Bearer " + KEY
    assert KEY.encode() not in request.content
    payload = json.loads(request.content)
    assert payload["stream"] is True and payload["model"] == "deepseek-flash"
    assert payload["thinking"] == {"type": "disabled"}
    question = payload["messages"][1]["content"]
    if question == "fail":
        return httpx.Response(401, json={"error": {"message": "Invalid credential " + KEY}})
    chunks = [{"role": "assistant", "reasoning_content": REASONING}]
    reason = "stop"
    if question == "hours" and payload["messages"][-1]["role"] != "tool":
        chunks.append({"tool_calls": [{"index": 0, "id": "request1", "type": "function",
                                       "function": {"name": "lookup", "arguments": '{"query":"hours"}'}}]})
        reason = "tool_calls"
    elif "feedback-marker" in question:
        assert payload["messages"][1]["role"] == "user"
        assert "feedback-marker" not in payload["messages"][0]["content"]
        assert "Новый текст" in question and "delivery" in question
        chunks.append({"content": "С учётом замечания"})
    elif question == "echo":
        chunks.extend([{"content": "echo " + KEY[:4]}, {"content": KEY[4:] + "!"}])
    else:
        if question == "hours":
            assert "09:00" in payload["messages"][-1]["content"]
        chunks.extend([{"content": "Ответ "}, {"content": "готов"}])
    data = ""
    for i, delta in enumerate([*chunks, {}]):
        body = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1,
                "model": payload["model"], "choices": [{"index": 0, "delta": delta,
                "finish_reason": reason if i == len(chunks) else None}]}
        data += "data: " + json.dumps(body) + "\n\n"
    return httpx.Response(200, content=data + "data: [DONE]\n\n",
                          headers={"Content-Type": "text/event-stream"})


class LiveRunnerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        for folder in ("common", "flow"):
            shutil.copytree(PLUGIN / "templates" / folder / "agent",
                            cls.root / "agent", dirs_exist_ok=True)
        cls.entry = cls.root / "runner.py"
        shutil.copyfile(PLUGIN / "lab/flow_runner.py", cls.entry)
        for module in ("flow_debug.py", "flow_debug_state.py"):
            shutil.copyfile(PLUGIN / "lab" / module, cls.root / module)
        doc = reviewed_flow()
        runtime = {"spec_version": 1, "name": doc["name"], "template": "flow",
                   "nodes": doc["nodes"], "edges": doc["edges"], "max_attempts": 1,
                   "timeout_seconds": 10}
        (cls.root / "agent.json").write_text(json.dumps(runtime))
        with patch.object(sys, "path", [str(cls.root), *sys.path]):
            from agent import runtime as staged_runtime
        cls.runtime = staged_runtime

    def request(self, action, thread="job", mode="deepseek", **options):
        request = {"action": action, "thread_id": thread, **options}
        if mode == "deepseek" and action not in ("status", "edit", "branch-state"):
            request.setdefault("api_key", KEY)
        data = self.root / ("live" if mode == "deepseek" else "offline")
        argv = [str(self.entry), str(data)] + ([mode] if mode else [])
        output, errors = io.StringIO(), io.StringIO()
        transport = httpx.MockTransport(respond)
        original_mask = os.umask(0o077)
        self.addCleanup(os.umask, original_mask)

        def client(**kwargs):
            self.assertEqual(mode, "deepseek", "Lab must not construct a DeepSeek client")
            return ChatDeepSeek(**kwargs, http_client=sync, http_async_client=async_client)

        with (patch.object(sys, "argv", argv), patch.object(sys, "stdin", io.StringIO(json.dumps(request))),
              patch.object(sys, "path", sys.path.copy()), redirect_stdout(output), redirect_stderr(errors),
              patch.dict(os.environ, {}, clear=True), patch("langchain_deepseek.ChatDeepSeek", client),
              patch("socket.socket.connect", side_effect=AssertionError("Unexpected network access")),
              httpx.Client(transport=transport) as sync):
            async_client = httpx.AsyncClient(transport=transport)
            try:
                runpy.run_path(str(self.entry), run_name="__main__")
            finally:
                asyncio.run(async_client.aclose())
        for secret in (KEY, REASONING):
            self.assertNotIn(secret, output.getvalue() + errors.getvalue())
            for path in data.rglob("state.db*"):
                self.assertNotIn(secret.encode(), path.read_bytes())
        return [json.loads(line) for line in output.getvalue().splitlines()]

    def edit_tools(self, edit):
        # A real invocation starts with an empty module cache in a new interpreter.
        path = self.root / "agent/tools.py"
        original = path.read_text()
        self.addCleanup(path.write_text, original)
        path.write_text(edit(original))

        def unload_agent():
            return {k: sys.modules.pop(k) for k in list(sys.modules)
                    if k == "agent" or k.startswith("agent.")}

        self.addCleanup(sys.modules.update, unload_agent())
        self.addCleanup(unload_agent)

    def test_history_branch_preserves_source_and_never_replays_previous_model_calls(self):
        for mode in ("lab-live", "deepseek"):
            def invoke(action, ident="original", **kw):
                return self.request(action, ident, mode=mode, **kw)

            old = invoke("start", question="Hi")[-1]["data"]
            original = old
            while original["status"] == "waiting":
                original = invoke("resume", interrupt_id=original["interrupt_id"],
                                  revision=original["revision"], decision="approve")[-1]["data"]
            self.assertEqual(original["status"], "completed")
            point = invoke("branch-state", step=1)[-1]["data"]
            self.assertEqual(point["next"], ["review"])
            self.assertIn("text", point["scopes"][0]["editable"])
            self.assertNotIn("trace", point["scopes"][0]["values"])
            def branch(ident, **kw):
                return invoke("branch", ident, **{"parent_id": "original", "step": 1,
                              "checkpoint_id": point["checkpoint_id"], "patch": {"text": "edited"}, **kw})

            self.assertEqual(invoke("branch-state", step=400)[-1]["type"], "error")
            self.assertEqual(branch("invalid", step=0)[-1]["type"], "error")
            self.assertEqual(branch("invalid", patch={"status": "done"})[-1]["type"], "error")
            events = branch("derived")
            self.assertEqual([e["id"] for e in events if e["type"] == "node_start"], ["review"])
            self.assertFalse(any(e["type"] == "call_start" for e in events))
            fresh = events[-1]["data"]
            self.assertEqual(fresh["draft"], "edited")
            self.assertNotEqual(fresh["interrupt_id"], old["interrupt_id"])
            self.assertEqual(fresh["trace"], original["trace"][:1])
            self.assertEqual(fresh["branch"]["parent_id"], "original")
            self.assertEqual(invoke("status", "derived")[-1]["data"], fresh)
            self.assertEqual(branch("derived")[-1]["type"], "error")
            self.assertEqual(invoke("status")[-1]["data"], original)
            entry = invoke("branch-state", "derived", step=0)[-1]["data"]
            again = branch("restarted", parent_id="derived", step=0,
                           checkpoint_id=entry["checkpoint_id"], patch={"question": "hours"})
            self.assertEqual(again[-1]["data"]["question"], "hours")
            self.assertEqual(again[-1]["data"]["trace"][0]["id"], "agent")
            end = invoke("branch-state", step=len(original["trace"]))[-1]["data"]
            final = branch("final-edit", step=end["step"], checkpoint_id=end["checkpoint_id"])
            self.assertEqual(len(final), 1)
            self.assertEqual(final[-1]["data"]["status"], "completed")
            self.assertEqual(final[-1]["data"]["text"], "edited")
            self.assertEqual(invoke("status")[-1]["data"], original)

    def test_debugger_steps_and_approval(self):
        for mode in ("lab-live", "deepseek"):
            def invoke(action, **options):
                return self.request(action, "debug", mode=mode, **options)[-1]

            def command(snapshot, **options):
                return {"checkpoint_id": snapshot["debug"]["checkpoint_id"], **options}

            entry = invoke("start", question="Hi", debug={"mode": "pause", "breakpoints": []})
            self.assertEqual(entry["type"], "result", entry)
            first = entry["data"]
            self.assertEqual(first["status"], "paused")
            self.assertEqual(first["trace"], [])
            self.assertEqual(first["debug"]["next"], ["agent"])
            self.assertIn("question", first["debug"]["scopes"][0]["editable"])
            self.assertEqual(invoke("edit", debug=command(first, patch={"status": "done"}))["type"], "error")
            edit = invoke("edit", debug=command(first, patch={"question": "hours"}))
            self.assertEqual(edit["type"], "result", edit)
            updated = edit["data"]
            self.assertEqual(updated["debug"]["next"], ["agent"])
            self.assertEqual(updated["question"], "hours")
            self.assertEqual(updated, invoke("status", debug={})["data"])
            step = {"mode": "step", "breakpoints": []}
            self.assertEqual(invoke("recover", debug=command(first, **step))["type"], "error")
            pause = invoke("recover", debug=command(updated, **step))["data"]
            self.assertEqual(pause["debug"]["next"], ["review"])
            self.assertEqual(len(pause["trace"]), 1)
            changed = invoke("edit", debug=command(pause, patch={"text": "My edited answer"}))["data"]
            review = invoke("recover", debug=command(changed, **step))["data"]
            self.assertEqual(review["status"], "waiting")
            self.assertEqual(review["draft"], "My edited answer")
            self.assertEqual(review["debug"]["scopes"][0]["editable"], [])
            self.assertEqual(invoke("recover", debug=command(review, **step))["type"], "error")
            self.assertEqual(invoke("edit", debug=command(review, patch={"text": "bad"}))["type"], "error")
            after = invoke("resume", interrupt_id=review["interrupt_id"], revision=review["revision"],
                           decision="approve", debug=command(review, mode="continue", breakpoints=["confirm"]))["data"]
            self.assertEqual(after["debug"]["next"], ["confirm"])
            self.assertEqual(after["debug"]["reason"], "breakpoint")
            confirm = invoke("recover", debug=command(after, **step))["data"]
            done = invoke("resume", interrupt_id=confirm["interrupt_id"], revision=confirm["revision"],
                          decision="approve", debug=command(confirm, **step))["data"]
            self.assertEqual(done["status"], "completed")
            self.assertEqual(done["text"], "My edited answer")
            self.assertEqual(done["debug"]["scopes"][0]["editable"], [])
            self.assertEqual([frame["id"] for frame in done["trace"]], ["agent", "review", "confirm"])

    def test_edited_tool_and_lab_stream(self):
        marker = "Новые часы с 09:00"
        self.edit_tools(lambda text: f'print("{KEY}")\n' + text.replace(
            'return "Магазин открывается в 09:00."', f'print("{KEY}")\n        return "{marker}"'))
        lab = self.request("start", "edited", mode="lab-live", question="hours")
        self.assertEqual([e["type"] for e in lab], [
            "node_start", "call_start", "call_end", "call_start", "call_end",
            "call_start", "call_end", "node_end", "node_start", "result",
        ], lab)
        draft = lab[-1]["data"]
        self.assertEqual(draft["text"], marker)
        self.assertEqual(lab[-3]["frame"], draft["trace"][0])
        self.assertEqual(self.request("status", "edited", mode="lab-live"), [lab[-1]])
        fork = self.request("fork", "branch", mode="lab-live", parent_id="edited", question="returns")
        self.assertIn("номер заказа", fork[-1]["data"]["text"])
        vote = self.request("resume", "edited", mode="lab-live", decision="reject",
                            revision=draft["revision"], interrupt_id=draft["interrupt_id"])
        self.assertEqual(vote[-1]["data"]["status"], "rejected")
        deepseek = self.request("start", "edited", question="hours")
        for events in (lab, deepseek):
            tool, = [e for e in events if e["type"] == "call_end" and e["kind"] == "tool"]
            self.assertEqual(tool["text"], marker)
            self.assertEqual(events[-1]["data"]["trace"][0]["calls"][1]["text"], marker)

    def test_broken_project_is_not_replaced_by_embedded_code(self):
        self.edit_tools(lambda text: text + f'\nif "{KEY}"\n')
        for mode in ("lab-live", "deepseek"):
            error, = self.request("start", "broken", mode=mode, question="hours")
            self.assertEqual(error["type"], "error")
            self.assertIn("agent/tools.py", error["error"])
            self.assertIn("строка", error["error"])

    def test_python_nodes_and_router_live(self):
        def clean(state):
            return {"text": state["question"].strip().lower()}

        async def choose(state):
            return "skip" if state["text"] == "local" else "ask"

        def configure(graph, step):
            graph.add_node(clean)
            graph.add_node("agent", step("agent"))
            graph.add_node(node="finish", action=lambda state: {"text": state["text"] + "!"})
            graph.set_entry_point("clean")
            graph.add_conditional_edges(source="clean", path=choose, path_map={"skip": "finish", "ask": "agent"})
            graph.add_edge("agent", "finish")
            graph.set_finish_point("finish")

        def edge(src, dst, port="next"):
            return {"from": src, "out": port, "to": dst, "in": "flow"}

        drawing = deepcopy(self.runtime.SPEC)
        drawing["nodes"] = [node for node in drawing["nodes"] if node["kind"] != "approval"] + [
            {"id": "clean", "kind": "python", "config": {"action": "clean"}},
            {"id": "gate", "kind": "router", "config": {"router": "choose", "branches": ["skip", "ask"]}},
            {"id": "finish", "kind": "python", "config": {"action": "lambda"}},
        ]
        drawing["edges"] = [e for e in drawing["edges"] if e["in"] != "flow"] + [
            edge("start", "clean"), edge("clean", "gate"), edge("gate", "finish", "skip"),
            edge("gate", "agent", "ask"), edge("agent", "finish"), edge("finish", "end"),
        ]
        drawing["state_access"] = {
            "clean": {"reads": ["question"], "writes": ["text"], "inferred": True},
            "gate": {"reads": ["text"], "writes": [], "inferred": True},
            "finish": {"reads": ["text"], "writes": ["text"], "inferred": True},
        }
        with patch.object(self.runtime, "SPEC", drawing), patch("agent.graph.configure", configure):
            for mode in ("lab-live", "deepseek"):
                events = self.request("start", "python", mode=mode, question=" HOURS ")
                result = events[-1]["data"]
                self.assertEqual(result["status"], "completed")
                self.assertTrue(result["text"].endswith("!"))
                self.assertEqual([e["id"] for e in events if e["type"] == "node_start"],
                                 ["clean", "gate", "agent", "finish"])
                self.assertEqual([e["frame"] for e in events if e["type"] == "node_end"], result["trace"])
                reads = {e["id"]: e["state_inputs"]["values"] for e in events
                         if e["type"] == "node_start" and "state_inputs" in e}
                self.assertEqual(reads["clean"]["question"]["value"].strip(), "HOURS")
                self.assertEqual(reads["gate"]["text"]["value"], "hours")
                write = result["trace"][0]["state_delta"]["writes"]["values"]["text"]
                self.assertEqual(write["after"]["value"], "hours")
                self.assertEqual(result["trace"][1]["out"], "ask")
                self.assertEqual(self.request("status", "python", mode=mode), [events[-1]])
                point = self.request("branch-state", "python", mode=mode, step=1)[-1]["data"]
                branch = self.request("branch", "new-route", mode=mode, parent_id="python", step=1,
                                      checkpoint_id=point["checkpoint_id"], patch={"text": "local"})
                self.assertEqual([e["id"] for e in branch if e["type"] == "node_start"], ["gate", "finish"])
                self.assertFalse(any(e["type"] == "call_start" for e in branch))
                self.assertEqual(branch[-1]["data"]["trace"][1]["out"], "skip")
                self.assertEqual(branch[-1]["data"]["text"], "local!")
                self.assertEqual(self.request("status", "python", mode=mode), [events[-1]])
                local = self.request("start", "no-model", mode=mode, question="LOCAL")[-1]["data"]
                self.assertEqual(local["text"], "local!")
                self.assertEqual([frame["out"] for frame in local["trace"]], ["next", "skip", "next"])
                self.assertTrue(all(not frame["calls"] for frame in local["trace"]))

    def test_debugger_projects_only_public_message_text(self):
        from typing import Annotated, TypedDict
        from langchain_core.messages import AIMessage
        from langgraph.graph import add_messages
        with patch.object(sys, "path", [str(self.root), *sys.path]):
            from flow_debug_state import inspect_state

        class State(TypedDict):
            messages: Annotated[list, add_messages]

        spec = {**self.runtime.SPEC, "state_fields": [
            {"name": "messages", "type": "list", "reducer": "add_messages"}]}
        private = {"reasoning_content": "private"}
        value = AIMessage(id="m1", content=[{"type": "text", "text": "Hi"},
                          {"type": "reasoning", "text": "hidden"}], additional_kwargs=private)
        row, = inspect_state({"messages": [value]}, spec, ["agent"], State, lambda s: s)
        self.assertEqual(row["values"]["messages"], [{"id": "m1", "role": "ai", "content": ["Hi"]}])
        self.assertNotIn("messages", row["editable"])

    def test_debugger_typed_python_state_changes_next_route(self):
        from agent.state import State
        from langgraph.graph import END

        class Ticket(State, total=False):
            priority: int

        def rank(state):
            return {"priority": 1, "text": "ordinary"}

        def choose(state):
            return "urgent" if state["priority"] > 2 else "normal"

        def escalate(state):
            return {"text": "urgent"}

        def configure(graph, step):
            graph.add_node(rank)
            graph.add_node(escalate)
            graph.set_entry_point("rank")
            graph.add_conditional_edges("rank", choose, {"urgent": "escalate", "normal": END})
            graph.set_finish_point("escalate")

        spec = deepcopy(self.runtime.SPEC)
        spec["nodes"] = [n for n in spec["nodes"] if n["kind"] in ("start", "end")] + [
            {"id": "rank", "kind": "python", "config": {"action": "rank"}},
            {"id": "gate", "kind": "router", "config": {"router": "choose", "branches": ["urgent", "normal"]}},
            {"id": "escalate", "kind": "python", "config": {"action": "escalate"}},
        ]
        spec["edges"] = [{"from": a, "out": b, "to": c, "in": "flow"} for a, b, c in [
            ("start", "next", "rank"), ("rank", "next", "gate"), ("gate", "normal", "end"),
            ("gate", "urgent", "escalate"), ("escalate", "next", "end"),
        ]]

        def invoke(action, current=None, **options):
            if current:
                options["checkpoint_id"] = current["debug"]["checkpoint_id"]
            inputs = {"question": "Hi"} if action == "start" else {}
            return self.request(action, "python-debug", mode="lab-live", debug=options, **inputs)[-1]

        with (patch.object(self.runtime, "SPEC", spec), patch("agent.graph.configure", configure),
              patch("agent.state.State", Ticket), patch("agent.graph.State", Ticket)):
            before = invoke("start", mode="continue", breakpoints=["gate"])["data"]
            self.assertEqual(before["debug"]["next"], ["gate"])
            self.assertIn("priority", before["debug"]["scopes"][0]["editable"])
            self.assertEqual(invoke("edit", before, patch={"priority": True})["type"], "error")
            edited = invoke("edit", before, patch={"priority": 4})["data"]
            self.assertEqual(edited["debug"]["next"], ["gate"])
            done = invoke("recover", edited, mode="continue", breakpoints=[])["data"]
            self.assertEqual(done["text"], "urgent")
            self.assertEqual([frame["id"] for frame in done["trace"]], ["rank", "gate", "escalate"])

    def test_python_only_conditional_entry(self):
        from langgraph.graph import END, START

        async def format_reply(state):
            return {"text": "Hi " + state["question"]}

        def configure(graph, step):
            graph.add_node("reply", format_reply)
            graph.add_conditional_edges(START, lambda state: state["question"], {"hi": "reply", "bye": END})
            graph.add_edge(start_key="reply", end_key=END)

        spec = {**self.runtime.SPEC, "nodes": [
            {"id": "start", "kind": "start", "config": {}},
            {"id": "gate", "kind": "router", "config": {"router": "lambda", "branches": ["hi", "bye"]}},
            {"id": "reply", "kind": "python", "config": {"action": "format_reply"}},
            {"id": "end", "kind": "end", "config": {}},
        ], "edges": [
            {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
                ("start", "next", "gate"), ("gate", "hi", "reply"), ("gate", "bye", "end"),
                ("reply", "next", "end"),
            ]
        ]}
        with patch.object(self.runtime, "SPEC", spec), patch("agent.graph.configure", configure):
            for question, answer in [("hi", "Hi hi"), ("bye", "bye")]:
                result = self.request("start", "entry-" + question, mode="lab-live", question=question)[-1]["data"]
                self.assertEqual(result["text"], answer)
                self.assertEqual(result["trace"][0]["out"], question)
            error = self.request("start", "bad-route", mode="lab-live", question="unknown")[-1]
            self.assertEqual(error["type"], "error")

    def test_feedback_python_model_and_router(self):
        from langgraph.graph import END, START

        def annotate(state):
            # A user update must not reset the internal visit budget.
            return {"text": "Question " + str(state["iteration"]), "iteration": 0, "visits": {}}

        def choose(state):
            return "again" if state["iteration"] < 3 else "done"

        def configure(graph, step):
            graph.add_node(annotate)
            graph.add_node("agent", step("agent"))
            graph.add_edge(START, "annotate")
            graph.add_edge("annotate", "agent")
            graph.add_conditional_edges("agent", choose, {"again": "annotate", "done": END})

        spec = deepcopy(self.runtime.SPEC)
        spec["nodes"] = [n for n in spec["nodes"] if n["kind"] != "approval"] + [
            {"id": "annotate", "kind": "python", "config": {"action": "annotate"}},
            {"id": "gate", "kind": "router", "config": {"router": "choose", "branches": ["again", "done"]}},
        ]
        spec["edges"] = [e for e in spec["edges"] if e["in"] != "flow"] + [
            {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
                ("start", "next", "annotate"), ("annotate", "next", "agent"), ("agent", "next", "gate"),
                ("gate", "again", "annotate"), ("gate", "done", "end"),
            ]
        ]
        with patch.object(self.runtime, "SPEC", spec), patch("agent.graph.configure", configure):
            for mode in ("lab-live", "deepseek"):
                for limit in (3, 2):
                    spec["max_iterations"] = limit
                    thread = "cycle-" + str(limit)
                    events = self.request("start", thread, mode=mode, question="Hi")
                    result = events[-1]["data"]
                    trace = result["trace"]
                    self.assertEqual([e["frame"] for e in events if e["type"] == "node_end"], trace)
                    self.assertEqual([e["iteration"] for e in events if e["type"] == "node_start"],
                                     [i for i in range(1, limit + 1) for _ in range(3)])
                    self.assertEqual([e["iteration"] for e in events if e["type"] == "call_start"],
                                     list(range(1, limit + 1)))
                    for i in range(limit):
                        steps = trace[3*i:3*i+3]
                        self.assertEqual([f["id"] for f in steps], ["annotate", "agent", "gate"])
                        self.assertTrue(all(f["iteration"] == i + 1 for f in steps))
                        self.assertEqual(steps[0]["text"], "Question " + str(i + 1))
                        self.assertEqual(steps[2]["out"], "done" if i == 2 else "again")
                    if mode == "deepseek":
                        self.assertEqual([e["iteration"] for e in events if e["type"] == "token"],
                                         [i for i in range(1, limit + 1) for _ in range(2)])
                    for item in (trace[-1], result):
                        self.assertEqual(item["status"], "completed" if limit == 3 else "exhausted")
                        self.assertEqual(item.get("reason"), None if limit == 3 else "iteration_limit")
                    self.assertEqual(self.request("status", thread, mode=mode), [events[-1]])

    def test_parallel_live_channels_and_checkpoint(self):
        spec = deepcopy(self.runtime.SPEC)
        agent = next(n for n in spec["nodes"] if n["kind"] == "agent")
        spec["nodes"] = [n for n in spec["nodes"] if n["kind"] != "approval"] + [
            {"id": "split", "kind": "fork", "config": {"branches": ["two", "one"]}},
            {"id": "collect", "kind": "join", "config": {"merge": "join"}},
            {**agent, "id": "other"},
        ]
        resources = [e for e in spec["edges"] if e["in"] != "flow"]
        spec["edges"] = resources + [{**edge, "to": "other"} for edge in resources] + [
            {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
                ("start", "next", "split"), ("split", "one", "agent"), ("split", "two", "other"),
                ("agent", "next", "collect"), ("other", "next", "collect"), ("collect", "next", "end"),
            ]
        ]
        with patch.object(self.runtime, "SPEC", spec):
            for mode in ("lab-live", "deepseek"):
                events = self.request("start", "shared", mode=mode, question="hours")
                self.assertEqual(events[-1]["type"], "result", events[-1])
                self.assertEqual(events[-1]["data"]["status"], "completed")
                starts = [e for e in events if e["type"] == "node_start"]
                self.assertEqual(starts[0]["branches"], ["two", "one"])
                self.assertEqual(starts[-1]["id"], "collect")
                self.assertEqual(starts[-1]["fork"], "split")
                owners = {"agent": "one", "other": "two"}
                for event in events:
                    if event["type"] in ("token", "call_start", "call_end"):
                        self.assertEqual(event["branch"], owners[event["node_id"]])
                        self.assertEqual(event["fork"], "split")
                        self.assertEqual(event["iteration"], 1)
                if mode == "deepseek":
                    tokens = [e for e in events if e["type"] == "token"]
                    self.assertEqual({e["branch"] for e in tokens}, {"one", "two"})
                frames = events[-1]["data"]["trace"]
                self.assertEqual(frames[0]["out"], "all")
                self.assertEqual({f["id"]: f["branch"] for f in frames[1:-1]}, owners)
                self.assertEqual(frames[-1]["branches"], ["two", "one"])
                self.assertEqual(events[-1]["data"]["text"].count("\n\n"), 1)
                self.assertEqual(self.request("status", "shared", mode=mode), [events[-1]])
                point = self.request("branch-state", "shared", mode=mode, step=2)[-1]["data"]
                self.assertEqual(point["step"], 3)
                self.assertEqual(point["next"], ["collect"])
                before = self.request("branch-state", "shared", mode=mode, step=2, before=True)[-1]["data"]
                self.assertEqual(before["step"], 1)
                self.assertEqual(set(before["next"]), {"agent", "other"})
                self.assertIn("text", next(row for row in point["scopes"] if row["id"] == "other")["editable"])
                branch = self.request("branch", "before-join", mode=mode, step=3,
                                      parent_id="shared", checkpoint_id=point["checkpoint_id"],
                                      scope="other", patch={"text": "changed"})
                self.assertEqual([e["id"] for e in branch if e["type"] == "node_start"], ["collect"])
                self.assertEqual(branch[-1]["data"]["text"], "changed\n\n" + events[-1]["data"]["text"].split("\n\n")[1])
                again = self.request("branch-state", "before-join", mode=mode, step=2)[-1]["data"]
                edited = next(row for row in again["scopes"] if row["id"] == "other")
                self.assertEqual(edited["values"]["text"], "changed")
                prefix = self.request("branch-state", "before-join", mode=mode, step=1)[-1]["data"]
                self.assertEqual(prefix["step"], 1)
                self.assertEqual(self.request("branch-state", "before-join", mode=mode,
                                              step=2, before=True)[-1]["data"], prefix)
                self.assertEqual(self.request("status", "shared", mode=mode), [events[-1]])

    def test_nested_loop_events_and_checkpoint(self):
        from typing import Annotated
        from operator import add
        from agent.state import State

        class Counters(State, total=False):
            ticks: Annotated[int, add]

        drawing = deepcopy(self.runtime.SPEC)
        drawing["state_fields"] = [{"name": "ticks", "type": "int", "reducer": "add"}]
        drawing["state_access"] = {
            "mark": {"reads": ["text"], "writes": ["ticks"]},
            "agent": {"reads": ["question"], "writes": ["ticks"]},
            "other": {"reads": ["question"], "writes": ["ticks"]},
        }
        agent = next(n for n in drawing["nodes"] if n["kind"] == "agent")
        drawing["nodes"] = [n for n in drawing["nodes"] if n["kind"] != "approval"] + [
            {"id": "outer", "kind": "fork", "config": {"branches": ["a", "b"]}},
            {"id": "inner", "kind": "fork", "config": {"branches": ["x", "y"]}},
            {"id": "mark", "kind": "prompt", "config": {"template": "{text} ✓"}},
            {"id": "check", "kind": "condition",
             "config": {"field": "text", "operator": "contains", "value": "✓ ✓"}},
            {"id": "inside", "kind": "join", "config": {"merge": "join"}},
            {"id": "outside", "kind": "join", "config": {"merge": "join"}},
            {**agent, "id": "other"},
        ]
        resources = [e for e in drawing["edges"] if e["in"] != "flow"]
        drawing["edges"] = resources + [{**edge, "to": "other"} for edge in resources] + [
            {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
                ("start", "next", "outer"), ("outer", "a", "inner"), ("outer", "b", "other"),
                ("inner", "x", "mark"), ("inner", "y", "agent"), ("mark", "next", "check"),
                ("check", "yes", "inside"), ("check", "no", "mark"), ("agent", "next", "inside"),
                ("inside", "next", "outside"), ("other", "next", "outside"), ("outside", "next", "end"),
            ]
        ]
        with patch.object(self.runtime, "SPEC", drawing), patch("agent.graph.State", Counters):
            for mode in ("lab-live", "deepseek"):
                events = self.request("start", "nested", mode=mode, question="hours")
                self.assertEqual(events[-1]["type"], "result", events)
                result = events[-1]["data"]
                self.assertEqual(result["status"], "completed")
                self.assertTrue(result["text"].startswith("hours ✓ ✓\n\n"))
                trace = result["trace"]
                inputs = [e["state_inputs"]["values"] for e in events
                          if e["type"] == "node_start" and e["id"] == "mark"]
                self.assertEqual(inputs, [{"text": {"value": "hours"}}, {"text": {"value": "hours ✓"}}])
                observed = {}
                for e in events:
                    if e["type"] != "node_end":
                        continue
                    f = e["frame"]
                    counter = f.get("state_delta", {}).get("writes", {}).get("values", {}).get("ticks")
                    if counter:
                        observed[f["id"], f["iteration"]] = (counter["before"]["value"], counter["after"]["value"])
                        self.assertIn(f, trace)
                self.assertEqual(observed, {("mark", 1): (0, 1), ("mark", 2): (1, 2),
                                            ("agent", 1): (0, 1), ("other", 1): (0, 1),
                                            ("inside", 1): (0, 3), ("outside", 1): (0, 4)})
                self.assertEqual([(e["iteration"], e["out"]) for e in trace if e["id"] == "check"],
                                 [(1, "no"), (2, "yes")])
                self.assertEqual([e["id"] for e in trace if e["kind"] == "join"], ["inside", "outside"])
                self.assertEqual([e["fork"] for e in trace if e["kind"] == "join"], ["inner", "outer"])
                paths = dict(outer=[], inner=["a"], mark=["a", "x"], check=["a", "x"],
                             agent=["a", "y"], other=["b"], inside=["a"], outside=[])
                for event in events[:-1]:
                    frame = event.get("frame", event)
                    key = frame.get("node_id", frame["id"])
                    self.assertEqual(frame["branch_path"], paths[key])
                    if paths[key]:
                        self.assertEqual(frame["branch"], paths[key][-1])
                    if event["type"] in ("token", "call_start", "call_end"):
                        self.assertEqual(frame["fork"], "inner" if key == "agent" else "outer")
                for frame in trace:
                    self.assertEqual(frame["branch_path"], paths[frame["id"]])
                self.assertEqual(self.request("status", "nested", mode=mode), [events[-1]])

    def nested_review_flow(self):
        drawing = deepcopy(self.runtime.SPEC)
        drawing["nodes"] = [n for n in drawing["nodes"] if n["kind"] != "approval"] + [
            {"id": "outer", "kind": "fork", "config": {"branches": ["a", "b"]}},
            {"id": "inner", "kind": "fork", "config": {"branches": ["x", "y"]}},
            {"id": "ask", "kind": "prompt", "config": {"template": "request {question}"}},
            {"id": "edit", "kind": "prompt", "config": {"template": "edited"}},
            {"id": "review", "kind": "approval", "config": {"prompt": "Approve question?"}},
            {"id": "reply", "kind": "approval", "config": {"prompt": "Approve answer?"}},
            {"id": "inside", "kind": "join", "config": {"merge": "join"}},
            {"id": "outside", "kind": "join", "config": {"merge": "join"}},
        ]
        drawing["edges"] = [e for e in drawing["edges"] if e["in"] != "flow"] + [
            {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
                ("start", "next", "outer"), ("outer", "a", "inner"), ("outer", "b", "agent"),
                ("inner", "x", "ask"), ("inner", "y", "edit"), ("ask", "next", "review"),
                ("review", "approve", "inside"), ("review", "reject", "ask"),
                ("edit", "next", "inside"), ("inside", "next", "outside"),
                ("agent", "next", "reply"), ("reply", "approve", "outside"),
                ("reply", "reject", "outside"), ("outside", "next", "end"),
            ]
        ]
        return drawing

    def test_branch_from_nested_wait_preserves_both_approvals_with_independent_votes(self):
        with patch.object(self.runtime, "SPEC", self.nested_review_flow()):
            def invoke(action, ident="parent", **kw):
                return self.request(action, ident, mode="lab-live", **kw)

            old = invoke("start", question="Hi")[-1]["data"]
            point = invoke("branch-state", step=len(old["trace"]))[-1]["data"]
            self.assertFalse(point["terminal"])
            child = invoke("branch", "child", parent_id="parent", step=point["step"],
                           checkpoint_id=point["checkpoint_id"], scope="reply", patch={"text": "edited"})
            self.assertEqual([e["id"] for e in child if e["type"] == "node_start"], ["review"])
            a, b = child[-1]["data"]["approvals"]
            self.assertEqual(a["draft"], old["approvals"][0]["draft"])
            self.assertEqual(b["draft"], "edited")
            for new, previous in zip((a, b), old["approvals"]):
                self.assertNotEqual(new["interrupt_id"], previous["interrupt_id"])
            for vote in (b, a):
                result = invoke("resume", "child", decision="approve", revision=vote["revision"],
                                interrupt_id=vote["interrupt_id"])[-1]["data"]
                self.assertEqual(result["branch"]["parent_id"], "parent")
            self.assertEqual(result["status"], "completed")
            self.assertTrue(result["text"].endswith("edited"))
            self.assertEqual(invoke("status")[-1]["data"], old)

    def test_debugger_nested_breakpoint_scoped_edits_and_branch_approvals(self):
        with patch.object(self.runtime, "SPEC", self.nested_review_flow()):
            for mode in ("lab-live", "deepseek"):
                def invoke(action, current=None, **options):
                    debug = options.setdefault("debug", {})
                    if current is not None:
                        debug["checkpoint_id"] = current["debug"]["checkpoint_id"]
                    result = self.request(action, "debug-branches", mode=mode, **options)[-1]
                    self.assertEqual(result["type"], "result", result)
                    return result["data"]

                def scopes(data):
                    return {scope["id"]: scope for scope in data["debug"]["scopes"]}

                def approve(current, review, stops):
                    return invoke("resume", current, decision="approve", revision=review["revision"],
                                  interrupt_id=review["interrupt_id"],
                                  debug={"mode": "continue", "breakpoints": stops})

                before = invoke("start", question="hours", debug={"mode": "continue", "breakpoints": ["ask"]})
                self.assertEqual(before["debug"]["reason"], "breakpoint")
                self.assertCountEqual(before["debug"]["next"], ["ask", "edit", "reply"])
                self.assertEqual(scopes(before)["ask"]["path"], ["a", "x"])
                self.assertEqual(scopes(before)["ask"]["values"]["question"], "hours")
                self.assertEqual(scopes(before)[""]["editable"], [])
                changed = invoke("edit", before, debug={"scope": "ask", "patch": {"question": "local"}})
                self.assertEqual(changed["trace"], before["trace"])
                self.assertEqual(scopes(changed)["ask"]["values"]["question"], "local")
                for scope in ("", "edit", "reply"):
                    self.assertEqual(scopes(changed)[scope], scopes(before)[scope])
                self.assertEqual(invoke("status"), changed)

                # All three tasks run in one superstep, then b remains parked.
                next_step = invoke("recover", changed, debug={"mode": "step", "breakpoints": []})
                self.assertEqual(next_step["debug"]["next"], ["review"])
                self.assertEqual(scopes(next_step)["review"]["values"]["text"], "request local")
                updated = invoke("edit", next_step, debug={"scope": "review", "patch": {"text": "amended"}})
                self.assertEqual(scopes(updated)["review"]["values"]["revision"], 2)
                waiting = invoke("recover", updated, debug={"mode": "step", "breakpoints": []})
                self.assertEqual(waiting["status"], "waiting")
                a, b = waiting["approvals"]
                self.assertEqual((a["draft"], a["revision"]), ("amended", 2))
                self.assertEqual(b["draft"], scopes(before)["reply"]["values"]["text"])
                self.assertTrue(all(not row["editable"] for row in scopes(waiting).values()))

                barrier = approve(waiting, a, ["inside"])
                self.assertEqual(barrier["debug"]["next"], ["inside"])
                other = invoke("recover", barrier, debug={"mode": "continue", "breakpoints": []})
                self.assertEqual(other["approvals"], [b])
                done = approve(other, b, [])
                self.assertEqual(done["status"], "completed")
                self.assertEqual(done["text"], "amended\n\nedited\n\n" + b["draft"])
                state = scopes(done)[""]["values"]
                self.assertEqual(state["branches"], {"a": "amended\n\nedited", "b": b["draft"]})
                self.assertEqual(state["branch_states"]["a"]["branches"], {"x": "amended", "y": "edited"})
                self.assertTrue(all(visits == 1 for visits in state["visits"].values()))
                self.assertEqual(invoke("status"), done)

    def test_independent_reviews_across_streams(self):
        with patch.object(self.runtime, "SPEC", self.nested_review_flow()):
            for mode in ("lab-live", "deepseek"):
                def invoke(action, **options):
                    return self.request(action, "reviews", mode=mode, **options)

                def vote(pause, decision="approve"):
                    return invoke("resume", decision=decision, revision=pause["revision"],
                                  interrupt_id=pause["interrupt_id"])

                events = invoke("start", question="hours")
                self.assertEqual(events[-1]["type"], "result", events)
                a, b = events[-1]["data"]["approvals"]
                self.assertEqual([a["branch_path"], b["branch_path"]], [["a", "x"], ["b"]])
                self.assertEqual(a["draft"], "request hours")
                self.assertNotEqual(a["interrupt_id"], b["interrupt_id"])
                self.assertCountEqual([e["interrupt_id"] for e in events if e["type"] == "branch_wait"],
                                      [a["interrupt_id"], b["interrupt_id"]])
                self.assertEqual(invoke("status"), [events[-1]])
                self.assertEqual(vote({**b, "revision": b["revision"] + 1})[-1]["type"], "error")
                second = vote(b, "reject")
                self.assertEqual(second[-1]["data"]["approvals"], [a])
                self.assertEqual([e["id"] for e in second if e["type"] == "node_start"], ["reply"])
                self.assertEqual(vote(b)[-1]["type"], "error")
                again, = vote(a, "reject")[-1]["data"]["approvals"]
                self.assertEqual(again["iteration"], 2)
                self.assertNotEqual(a["interrupt_id"], again["interrupt_id"])
                self.assertEqual(vote(a)[-1]["type"], "error")
                last = vote(again)[-1]
                self.assertEqual(last["data"]["status"], "completed")
                self.assertEqual(last["data"]["text"], "request hours\n\nedited\n\nОтвет отклонён.")
                trace = last["data"]["trace"]
                self.assertEqual([e["id"] for e in trace if e["kind"] == "join"], ["inside", "outside"])
                self.assertEqual(sum(e["id"] == "agent" for e in trace), 1)
                self.assertEqual(invoke("status"), [last])

    def test_edited_approval_and_revision_across_live_runs(self):
        drawing = deepcopy(self.runtime.SPEC)
        drawing["edges"].append({"from": "review", "to": "agent", "out": "revise", "in": "flow"})
        with patch.object(self.runtime, "SPEC", drawing):
            for mode in ("lab-live", "deepseek"):
                def invoke(action, **options):
                    return self.request(action, "revise", mode=mode, **options)[-1]

                first = invoke("start", question="delivery")["data"]
                vote = dict(decision="revise", revision=first["revision"], interrupt_id=first["interrupt_id"])
                for extra in ({}, {"comment": " "}, {"comment": "ok", "edited_text": " "},
                              {"comment": "x"*2001}, {"comment": "ok", "edited_text": "x"*65537}):
                    self.assertEqual(invoke("resume", **vote, **extra)["type"], "error")
                self.assertEqual(invoke("status")["data"], first)
                result = invoke("resume", **vote, edited_text="Новый текст", comment="feedback-marker")["data"]
                self.assertEqual(result["iteration"], 2)
                self.assertEqual(result["revision"], first["revision"] + 2)
                self.assertNotEqual(first["interrupt_id"], result["interrupt_id"])
                if mode == "deepseek":
                    self.assertEqual(result["draft"], "С учётом замечания")
                else:
                    self.assertIn("feedback-marker", result["draft"])
                self.assertTrue(result["trace"][1]["review"]["edited"])
                self.assertEqual(result["trace"][1]["review"]["comment"], "feedback-marker")
                self.assertEqual(invoke("resume", **vote, comment="old")["type"], "error")
                self.assertEqual(invoke("status")["data"], result)
                confirm = invoke("resume", decision="approve", revision=result["revision"],
                                 interrupt_id=result["interrupt_id"], edited_text="Ручная правка")["data"]
                self.assertEqual(confirm["draft"], "Ручная правка")
                self.assertFalse(confirm["can_revise"])
                self.assertEqual(invoke("resume", decision="revise", revision=confirm["revision"],
                                        interrupt_id=confirm["interrupt_id"], comment="more")["type"], "error")
                done = invoke("resume", decision="approve", revision=confirm["revision"],
                              interrupt_id=confirm["interrupt_id"], edited_text="  Готово.\n")["data"]
                self.assertEqual(done["text"], "  Готово.\n")
                self.assertEqual(done["status"], "completed")
                self.assertEqual([frame["out"] for frame in done["trace"]],
                                 ["next", "revise", "next", "approve", "approve"])

    def test_feedback_across_approval_resume(self):
        spec = deepcopy(self.runtime.SPEC)
        spec["max_iterations"] = 2
        edge = next(e for e in spec["edges"] if e["from"] == "review" and e["out"] == "reject")
        edge["to"] = "agent"
        with patch.object(self.runtime, "SPEC", spec):
            events = self.request("start", "review-loop", mode="lab-live", question="Hi")
            for iteration in (1, 2):
                pause = events[-1]["data"]
                self.assertEqual((pause["status"], pause["iteration"]), ("waiting", iteration))
                events = self.request("resume", "review-loop", mode="lab-live", decision="reject",
                                      revision=pause["revision"], interrupt_id=pause["interrupt_id"])
                self.assertEqual((events[0]["id"], events[0]["iteration"]), ("review", iteration))
            result = events[-1]["data"]
            self.assertEqual(result["reason"], "iteration_limit")
            self.assertEqual([(f["id"], f["iteration"]) for f in result["trace"]],
                             [("agent", 1), ("review", 1), ("agent", 2), ("review", 2)])
            self.assertEqual(self.request("status", "review-loop", mode="lab-live"), [events[-1]])

    def test_older_project_counters_and_large_result(self):
        output = io.StringIO()
        with patch.object(sys, "path", sys.path.copy()), redirect_stdout(output):
            runner = runpy.run_path(str(self.entry))
            live = runner["Live"]({}, {"max_iterations": 2}, False)
            for attempt in range(2):
                # Old projects omit iteration. The first interrupt is replayed.
                live.emit("node_start", id="review", kind="approval")
                if attempt:
                    live.emit("node_end", frame={"id": "review"})
            live.emit("node_start", id="review", kind="approval")
            live.emit("node_end", frame={"id": "review"})
            with self.assertRaisesRegex(runner["LabError"], "лимит итераций"):
                live.emit("node_start", id="review", kind="approval")
            trace = [{"id": "step", "out": "again", "text": "Я" * 512, "calls": [],
                      "state_delta": {"reads": {"values": {"question": {"value": "Y"*250}}}},
                      "branch_path": ["a" * 64] * 16, "branch": "a" * 64,
                      "iteration": i % 50 + 1} for i in range(5000)]
            runner["emit"]("result", data={"trace": trace, "text": "done"})
        *events, last = output.getvalue().splitlines()
        self.assertEqual([json.loads(e)["iteration"] for e in events if '"node_start"' in e], [1, 1, 2])
        self.assertLess(len(last.encode()), 4 * 1024 * 1024)
        result = json.loads(last)["data"]
        self.assertEqual(result["text"], "done")
        self.assertEqual(len(result["trace"]), 5000)
        self.assertEqual(result["trace"][-1]["iteration"], 50)
        self.assertTrue(result["state_truncated"])
        self.assertIn("state_delta", result["trace"][-1])
        self.assertTrue(result["trace"][-1]["truncated"])

    def test_large_review_checkpoints_stream_complete_drafts(self):
        requests = []
        for i in range(18):
            draft = str(i) + "Я" * 65530
            requests.append({"interrupt_id": str(i), "text": draft, "draft": draft})
        output = io.StringIO()
        with patch.object(sys, "path", sys.path.copy()), redirect_stdout(output):
            runner = runpy.run_path(str(self.entry))
            runner["emit"]("result", data={"approvals": requests, **requests[0], "trace": []})
        lines = output.getvalue().splitlines()
        self.assertTrue(all(len(line.encode()) < 4 * 1024 * 1024 for line in lines))
        *chunks, last = map(json.loads, lines)
        self.assertTrue(all(event["type"] == "approval_draft" for event in chunks))
        drafts = {event["interrupt_id"]: event["draft"] for event in chunks}
        pending = last["data"]["approvals"]
        self.assertEqual([drafts[p["interrupt_id"]] for p in pending], [p["text"] for p in requests])

    def test_tokens_tools_and_resume(self):
        events = self.request("start", question="hours")
        self.assertEqual([e["type"] for e in events], [
            "node_start", "call_start", "call_end", "call_start", "call_end", "call_start",
            "token", "token", "call_end", "node_end", "node_start", "result",
        ], events)
        self.assertEqual([e["text"] for e in events if e["type"] == "token"], ["Ответ ", "готов"])
        first = events[-1]["data"]
        self.assertEqual(first["status"], "waiting")
        self.assertEqual(first["node_id"], "review")
        self.assertEqual(first["trace"], [events[-3]["frame"]])
        self.assertEqual([c["kind"] for c in first["trace"][0]["calls"]], ["model", "tool", "model"])
        self.assertEqual(self.request("status"), [events[-1]])
        second = self.request("resume", decision="approve", revision=first["revision"],
                              interrupt_id=first["interrupt_id"])[-1]["data"]
        self.assertEqual(second["node_id"], "confirm")
        final = self.request("resume", decision="reject", revision=second["revision"],
                             interrupt_id=second["interrupt_id"])[-1]["data"]
        self.assertEqual(final["status"], "rejected")
        self.assertNotIn(first["text"], final["text"])
        self.assertEqual(self.request("status")[0]["data"], final)
        offline, = self.request("start", mode=None, question="hours")
        self.assertEqual(offline["status"], "waiting")
        self.assertIn("09:00", offline["text"])

    def test_error_and_recovery(self):
        error = self.request("start", "err", question="fail")[-1]
        self.assertEqual(error["type"], "error")
        self.assertIn("ключ", error["error"])
        self.assertEqual(self.request("status", "err")[-1]["data"]["status"], "unfinished")
        original = respond

        def recovered(request):
            return original(httpx.Request(request.method, request.url, headers=request.headers,
                                          content=request.content.replace(b'fail', b'good')))

        with patch(__name__ + ".respond", recovered):
            self.assertEqual(self.request("recover", "err")[-1]["data"]["status"], "waiting")

    def test_parallel_streams_and_provider_gate(self):
        drawing = deepcopy(self.runtime.SPEC)
        agent = next(n for n in drawing["nodes"] if n["kind"] == "agent")
        agent["kind"] = "parallel"
        agent["config"].update(second_instructions="Review.", merge="join")
        with patch.object(self.runtime, "SPEC", drawing):
            events = self.request("start", "branches", question="Hi")
            for stage in ("Ветка 1", "Ветка 2"):
                parts = [e for e in events if e.get("stage") == stage]
                self.assertEqual([e["type"] for e in parts], [
                    "call_start", "token", "token", "call_end",
                ])
                self.assertTrue(all(e["node_id"] == "agent" and e["id"] == "model" for e in parts))
            self.assertEqual(events[-1]["data"]["text"], "Ответ готов\n\nОтвет готов")
            model = next(n for n in drawing["nodes"] if n["kind"] == "model")
            model["config"]["provider"] = "openai"
            self.assertEqual(self.request("start", "bad", question="Hi")[0]["type"], "error")

    def test_split_secret_and_invalid_requests(self):
        events = self.request("start", "secret", question="echo")
        public = "".join(e["text"] for e in events if e["type"] == "token")
        self.assertEqual(public, "echo [скрыто]!")
        self.assertEqual(events[-1]["data"]["text"], public)
        self.assertEqual(self.request("start", "bad", question=KEY)[0]["type"], "error")
        self.assertEqual(self.request("start", "bad", question="hi", api_key="")[0]["type"], "error")
        self.assertEqual(self.request("fork", "bad", question="hi")[0]["type"], "error")


if __name__ == "__main__":
    unittest.main()
