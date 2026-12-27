"""Compile the saved drawing and run focused fixtures without API calls."""
import asyncio
import tempfile
from typing import Annotated, TypedDict, get_type_hints
import unittest
from unittest.mock import patch

from langgraph.checkpoint.memory import InMemorySaver

from agent.graph import build_graph
from agent.groups import run_group
from agent.nodes import render
from agent.runtime import SPEC as PROJECT, run, run_queued
from agent.state import State

# Test fixtures own their Python callback fields (e.g. "tag" and "score").
# A user's field with the same name must not change the fixture's semantics.
SPEC = {k: v for k, v in PROJECT.items() if k not in ("state_fields", "state_access")}


def edge(src, dst, out="next"):
    return {"from": src, "out": out, "to": dst, "in": "flow"}


def block(key, kind, **config):
    return {"id": key, "kind": kind, "config": config}


def fixture(**config):
    return {
        **SPEC,
        "nodes": [
            block("start", "start"), block("end", "end"),
            block("answer", "agent", **({"instructions": "Help.", "max_rounds": 3} | config)),
            block("client", "model", provider="fake", model="fake"),
            block("ref", "tool", name="lookup"),
            block("sum", "tool", name="calculator"),
        ],
        "edges": [
            edge("start", "answer"), edge("answer", "end"),
            {"from": "client", "out": "model", "to": "answer", "in": "model"},
            {"from": "ref", "out": "tool", "to": "answer", "in": "tool"},
            {"from": "sum", "out": "tool", "to": "answer", "in": "tool"},
        ],
    }


def reviews():
    spec = fixture()
    spec["nodes"].extend(block(k, "approval", prompt=k) for k in ("first", "second"))
    spec["edges"].remove(edge("answer", "end"))
    spec["edges"].extend([
        edge("answer", "first"), edge("first", "second", "approve"),
        edge("first", "end", "reject"), edge("second", "end", "approve"),
        edge("second", "end", "reject"),
    ])
    return spec


def fanout(mode="join"):
    # Equal start time, unequal lengths, non-alphabetical branch and node IDs.
    return {
        **SPEC,
        "nodes": [
            block("start", "start"), block("end", "end"),
            block("split", "fork", branches=["z", "a"]),
            block("left", "python", action="left"),
            block("suffix", "prompt", template="{text}!"),
            block("right", "python", action="right"),
            block("collect", "join", merge=mode),
        ],
        "edges": [
            edge("start", "split"), edge("split", "right", "a"), edge("split", "left", "z"),
            edge("left", "suffix"), edge("suffix", "collect"), edge("right", "collect"),
            edge("collect", "end"),
        ],
    }


def nested():
    # Both forks reuse the same names. One child has several possible exits
    # to its join, and the parent can run the entire inner group again.
    spec = fanout()
    spec["nodes"].extend([
        block("inner", "fork", branches=["z", "a"]),
        block("work", "python", action="work"),
        block("copy", "prompt", template="copy {text}"),
        block("inside", "router", router="choose", branches=["done", "more", "retry"]),
        block("merge", "join", merge="join"),
        block("outside", "router", router="repeat", branches=["done", "again"]),
    ])
    spec["edges"].remove(edge("left", "suffix"))
    spec["edges"].remove(edge("suffix", "collect"))
    spec["edges"].extend([
        edge("left", "inner"), edge("inner", "work", "z"), edge("inner", "copy", "a"),
        edge("work", "inside"), edge("inside", "merge", "done"), edge("inside", "suffix", "more"),
        edge("inside", "work", "retry"), edge("suffix", "merge"), edge("copy", "merge"),
        edge("merge", "outside"), edge("outside", "inner", "again"), edge("outside", "collect", "done"),
    ])
    return spec


def branch_reviews():
    return {
        **SPEC, "max_iterations": 2,
        "nodes": [
            block("start", "start"), block("end", "end"),
            block("outer", "fork", branches=["a", "b", "c"]),
            block("first", "approval", prompt="Review A"),
            block("accepted", "prompt", template="A {text}"),
            block("inner", "fork", branches=["x", "y"]),
            block("draft", "prompt", template="X {text}"),
            block("inside", "approval", prompt="Review X"),
            block("copy", "prompt", template="Y {text}"),
            block("suffix", "prompt", template="{text}!"),
            block("merge", "join", merge="join"),
            block("third", "approval", prompt="Review C"),
            block("collect", "join", merge="join"),
        ],
        "edges": [
            edge("start", "outer"), edge("outer", "first", "a"),
            edge("outer", "inner", "b"), edge("outer", "third", "c"),
            edge("first", "accepted", "approve"), edge("first", "collect", "reject"),
            edge("accepted", "collect"), edge("inner", "draft", "x"), edge("draft", "inside"),
            edge("inside", "merge", "approve"), edge("inside", "inside", "reject"),
            edge("inner", "copy", "y"), edge("copy", "suffix"), edge("suffix", "merge"),
            edge("merge", "collect"), edge("third", "collect", "approve"),
            edge("third", "collect", "reject"), edge("collect", "end"),
        ],
    }


def vote_for(pause, decision="approve"):
    return {"decision": decision, "interrupt_id": pause["interrupt_id"], "revision": pause["revision"]}


class ProjectTests(unittest.TestCase):
    def test_saved_graph_compiles_without_credentials(self):
        graph = build_graph(None, PROJECT, None, lambda: self.fail("Model requested"))
        drawn = {name for name in graph.nodes
                 if name not in ("__start__", "_branch_gate") and not name.startswith("_finish_")}
        self.assertEqual(drawn, {
            "node_" + n["id"] for n in PROJECT["nodes"]
            if n["kind"] not in {"start", "end", "model", "tool"}
        })


class FlowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = tmp.name
        self.enterContext(patch("agent.graph.STATE_ACCESS", None, create=True))
        custom = {field["name"] for field in PROJECT.get("state_fields", [])}
        if custom:
            # Resolve hints before replacing State, also on Python 3.14+
            # where annotation evaluation would otherwise be deferred.
            from agent.graph import _builtin_route
            get_type_hints(_builtin_route)
            hints = get_type_hints(State, include_extras=True)
            schema = TypedDict("FixtureState", {k: v for k, v in hints.items() if k not in custom}, total=False)
            self.enterContext(patch("agent.graph.State", schema))

    def declare(self, spec, **fields):
        from agent.graph import State as Base

        schema = get_type_hints(Base, include_extras=True)
        spec["state_fields"] = []
        for name, (hint, kind, reducer) in fields.items():
            spec["state_fields"].append({"name": name, "type": kind, "reducer": reducer})
            schema[name] = hint
        self.enterContext(patch("agent.graph.State", TypedDict("AccessState", schema, total=False)))

    async def test_builtin_state_access_and_public_messages(self):
        from operator import add, or_

        from langchain_core.messages import AIMessage, AnyMessage
        from langgraph.graph import add_messages

        spec = fixture()
        self.declare(spec, saved=(str, "str", "replace"),
                     history=(Annotated[list[str], add], "list[str]", "add"),
                     turns=(Annotated[int, add], "int", "add"),
                     matched=(bool, "bool", "replace"),
                     answers=(Annotated[dict[str, str], or_], "dict[str, str]", "merge"),
                     messages=(Annotated[list[AnyMessage], add_messages], "list[AnyMessage]", "add_messages"))
        spec["nodes"].extend([
            block("copy", "prompt", template="Draft {text}"),
            block("reset", "prompt", template="Different"),
            block("check", "condition", field="text", operator="equals", value="Draft Q"),
        ])
        spec["edges"] = [e for e in spec["edges"] if e["in"] != "flow"] + [
            edge("start", "copy"), edge("copy", "reset"), edge("reset", "answer"),
            edge("answer", "check"), edge("check", "end", "yes"), edge("check", "end", "no"),
        ]
        spec["state_access"] = {
            "copy": {"reads": ["question"], "writes": ["saved", "history", "turns"]},
            "answer": {"reads": ["saved", "question"], "writes": ["history", "messages", "turns", "answers"]},
            "check": {"reads": ["saved"], "writes": ["history", "matched"]},
        }
        events = []

        class Live:
            def emit(self, event, **payload):
                events.append((event, payload))

            def mask(self, text):
                return text

            def callbacks(self, *args):
                return None

            def state_inputs(self, state, access):
                return {name: state[name] for name in access["reads"]}

            def state_delta(self, state, update, fields, access):
                if "messages" in update:
                    messages = fields["messages"](state["messages"], update["messages"])
                    return {"id": messages[-1].id, "before": state["text"]}

        graph = build_graph(None, spec, None, None, lab=True, live=Live())
        with patch("agent.nodes.answer", return_value=AIMessage(content="OK").text) as reply:
            result = await graph.ainvoke({"question": "Q", "ticket_id": "id"})
        self.assertEqual(reply.await_args.args[0], "saved: Draft Q\nquestion: Q")
        self.assertEqual(result["history"], ["Draft Q", "OK", "yes"])
        self.assertEqual(result["turns"], 2)
        self.assertTrue(result["matched"])
        self.assertEqual(result["text"], "OK")
        self.assertEqual(result["answers"], {"answer": "OK"})
        self.assertIs(type(result["answers"]["answer"]), str)
        self.assertEqual(result["messages"][0].content, "OK")
        inputs = [p["state_inputs"] for e, p in events if e == "node_start" and p["id"] == "answer"]
        self.assertEqual(inputs, [{"saved": "Draft Q", "question": "Q"}])
        delta = result["trace"][2]["state_delta"]
        self.assertEqual(delta, {"id": result["messages"][0].id, "before": "Different"})
        self.assertTrue(delta["id"])

    async def test_python_access_filters_before_callbacks_and_enforces_writes(self):
        from operator import add
        from langgraph.errors import InvalidUpdateError
        from langgraph.graph import START, END

        spec = {
            **SPEC,
            "nodes": [block("start", "start"), block("end", "end"),
                      block("seed", "prompt", template="{question}"),
                      block("write", "python", action="write"),
                      block("choose", "router", router="choose", branches=["done"])],
            "edges": [edge("start", "seed"), edge("seed", "write"),
                      edge("write", "choose"), edge("choose", "end", "done")],
            "state_access": {
                "seed": {"reads": [], "writes": ["history"]},
                "write": {"reads": ["history"], "writes": ["text"]},
                "choose": {"reads": ["text"], "writes": []},
            },
        }
        self.declare(spec, history=(Annotated[list[str], add], "list[str]", "add"))

        def write(state):
            self.assertEqual(state.keys() - {"review"}, {"history", "iteration"})
            state["history"].append("private mutation")
            return {"text": state["question"]} if mode == "read" else {mode: "answer"}

        async def choose(state):
            self.assertEqual(state.keys() - {"review"}, {"text", "iteration"})
            self.assertEqual(state["text"], "answer")
            return "done"

        def configure(graph, step):
            graph.add_edge(START, "seed")
            graph.add_edge("seed", "write")
            graph.add_node(write)
            graph.add_conditional_edges("write", choose, {"done": END})

        with patch("agent.graph.configure", configure):
            graph = build_graph(None, spec, None, None)
            mode = "text"
            args = {"ticket_id": "id", "question": "Q"}
            result = await graph.ainvoke(args)
            self.assertEqual(result["history"], ["Q"])
            self.assertEqual(result["text"], "answer")
            for mode in ("read", "question", "history", "review"):
                with self.assertRaisesRegex(InvalidUpdateError, "State:"):
                    await graph.ainvoke(args)
            with patch("agent.graph.STATE_ACCESS", {}), self.assertRaisesRegex(InvalidUpdateError, "STATE_ACCESS"):
                build_graph(None, spec, None, None)

            # Static discovery is not an allowlist. Helpers and computed
            # keys can use additional fields alongside a manual rule.
            def write(state):
                state["history"].append("private mutation")
                return {"text": state["question"] + "!"}

            async def choose(state):
                self.assertEqual(state["text"], "Q!")
                return "done"

            spec["state_access"]["write"] = {"reads": ["history"], "writes": [], "inferred": True}
            manual = {k: v for k, v in spec["state_access"].items() if k != "write"}
            with patch("agent.graph.STATE_ACCESS", manual):
                graph = build_graph(None, spec, None, None)
                result = await graph.ainvoke(args)
                self.assertEqual(result["text"], "Q!")
                self.assertEqual(result["history"], ["Q"])

    async def test_state_access_nested_joins_and_resumed_approvals(self):
        from operator import add
        from langgraph.types import Command

        spec = branch_reviews()
        self.declare(spec, log=(Annotated[list[str], add], "list[str]", "add"))
        spec["state_access"] = {
            key: {"reads": ["question"] if key == "inside" else [], "writes": ["log"]}
            for key in ("first", "draft", "inside", "copy", "merge", "third", "collect")
        }
        config = {"configurable": {"thread_id": "access"}}
        saver = InMemorySaver()
        graph = build_graph(saver, spec, None, None)
        await graph.ainvoke({"ticket_id": "id", "question": "Q"}, config)
        pauses = (await graph.aget_state(config)).interrupts[0].value["approvals"]
        self.assertEqual([p["text"] for p in pauses], ["Q", "Q", "Q"])
        for pause in reversed(pauses):
            vote = vote_for(pause)
            if pause["node_id"] == "inside":
                vote["edited_text"] = "edited"
            graph = build_graph(saver, spec, None, None)
            result = await graph.ainvoke(Command(resume=vote), config)
        self.assertEqual(result["log"], ["Q", "X Q", "edited", "Y Q", "edited\n\nY Q!",
                                         "Q", "A Q\n\nedited\n\nY Q!\n\nQ"])

    def test_selected_inputs_reject_missing_and_hidden_data(self):
        from langchain_core.messages import AIMessage
        from langgraph.errors import InvalidUpdateError
        from agent.graph import _state_input

        for payload in ({}, {"x": " "}, {"x": [{"api_key": "unavailable"}]},
                        {"x": {"metadata": {}}}, {"x": object()}, {"x": "x" * 65537}):
            with self.assertRaisesRegex(InvalidUpdateError, "State:"):
                _state_input(payload, ["x"], None)
        text = _state_input({"x": [AIMessage(content="ok", response_metadata={"extra": "private"})]},
                            ["x"], None)
        self.assertIn("ok", text)
        self.assertNotIn("private", text)

    def test_branch_message_preview_and_checkpoint_share_ids(self):
        from langchain_core.messages import AIMessage
        from langgraph.graph import add_messages
        from agent.graph import _branch_fields

        # Some LangChain versions assign IDs in the constructor.
        message = AIMessage(content="original").model_copy(update={"id": None})
        raw = [message, {"role": "assistant", "content": "next"}]
        update = {"messages": raw}
        changes = update.copy()
        deltas = _branch_fields({}, {}, update, changes, {"messages": add_messages})
        ids = [m.id for m in update["messages"]]
        self.assertTrue(all(ids))
        self.assertEqual(ids, [m.id for m in changes["messages"]])
        self.assertEqual(ids, [m.id for m in deltas["messages"]])
        self.assertIsNone(message.id)
        self.assertNotIn("id", raw[1])

    def test_typed_builtin_contributions(self):
        from agent.graph import _state_output

        for kind, expected in {
            "int": 1, "float": 1.0, "str": "ok", "bool": False,
            "dict[str, int]": {"node": 1}, "dict[str, float]": {"node": 1.0},
            "dict[str, bool]": {"node": False}, "dict": {"node": "ok"},
            "dict[str, str]": {"node": "ok"}, "list": ["ok"], "list[str]": ["ok"],
            "list[dict]": [{"node": "ok"}], "list[float]": [1.0], "list[int]": [1],
        }.items():
            field = {"type": kind, "reducer": "replace"}
            self.assertEqual(repr(_state_output(field, "node", "ok", "no")), repr(expected))

    async def trace(self, spec, text):
        saver = InMemorySaver()
        with patch("agent.runtime.load_model", side_effect=AssertionError):
            result = await run_queued(saver, "test", "start", {"question": text}, control=None,
                                      receiver=None, model="fake", spec=spec)
        graph = build_graph(saver, spec, None, lambda: "fake")
        snap = await graph.aget_state({"configurable": {"thread_id": "test"}})
        return result, snap.values["trace"]

    async def test_real_tool_dispatch_and_limit(self):
        result, trace = await self.trace(fixture(), "Когда работает магазин?")
        self.assertIn("09:00", result["text"])
        self.assertEqual([x["id"] for x in trace[0]["calls"]], ["client", "ref", "client"])
        self.assertEqual((await self.trace(fixture(), "38 + 4"))[0]["text"], "42")
        _, direct = await self.trace(fixture(), "Hello")
        self.assertEqual(len(direct[0]["calls"]), 1)
        limited, _ = await self.trace(fixture(max_rounds=1), "hours")
        self.assertEqual(limited["status"], "exhausted")

    async def test_bounded_loop_and_early_exit(self):
        spec = fixture(iterations=3, until="STOP")
        spec["nodes"][2]["kind"] = "loop"
        result, trace = await self.trace(spec, "Hi")
        self.assertEqual([x["stage"] for x in trace[0]["calls"]],
                         ["Итерация 1", "Итерация 2", "Итерация 3"])
        self.assertEqual(result["text"].count("«"), 3)
        _, short = await self.trace(spec, "stop")
        self.assertEqual(len(short[0]["calls"]), 1)

    async def test_feedback_limit_without_tracing_and_long_trace(self):
        spec = {
            **SPEC, "max_iterations": 50,
            "nodes": [
                block("start", "start"), block("end", "end"),
                block("first", "prompt", template="{question}"),
                block("second", "prompt", template="{text}!"),
                block("check", "condition", field="text", operator="equals", value="stop!"),
            ],
            "edges": [
                edge("start", "first"), edge("first", "second"), edge("second", "check"),
                edge("check", "first", "no"), edge("check", "end", "yes"),
            ],
        }
        short, steps = await self.trace(spec, "stop")
        self.assertEqual(short, {"status": "completed", "text": "stop!"})
        self.assertEqual(len(steps), 3)
        expected = {"status": "exhausted", "reason": "iteration_limit", "text": "Hi!"}
        result, steps = await self.trace(spec, "Hi")
        self.assertEqual(result, expected)
        self.assertEqual([frame["iteration"] for frame in steps], [i for i in range(1, 51) for _ in range(3)])
        self.assertEqual(steps[-1]["out"], "no")
        self.assertEqual(steps[-1]["reason"], "iteration_limit")
        # A regular CLI run has no public step trace. The budget must still apply.
        spec["max_iterations"] = 2
        self.assertEqual(await run("start", "bounded", data_dir=self.directory,
                                   question="Hi", spec=spec), expected)
        self.assertEqual(await run("status", "bounded", data_dir=self.directory, spec=spec), expected)

    async def test_self_loop_approval_survives_replay(self):
        spec = reviews() | {"max_iterations": 2}
        next(e for e in spec["edges"] if e["from"] == "first" and e["out"] == "approve")["to"] = "first"
        next(e for e in spec["edges"] if e["from"] == "first" and e["out"] == "reject")["to"] = "second"
        saver = InMemorySaver()

        async def event(action, **payload):
            return await run_queued(saver, "self", action, payload, control=None, receiver=None, spec=spec)

        first = await event("start", question="Hi")
        vote = dict(interrupt_id=first["interrupt_id"], revision=first["revision"], decision="approve")
        second = await event("resume", **vote)
        self.assertEqual((first["iteration"], second["iteration"]), (1, 2))
        self.assertEqual(await event("resume", **vote), second)
        vote["interrupt_id"] = second["interrupt_id"]
        ended = await event("resume", **vote)
        self.assertEqual(ended.get("reason"), "iteration_limit")
        self.assertEqual(await event("resume", **vote), ended)

    async def test_edit_moves_the_exact_draft_to_the_next_review(self):
        opts = dict(data_dir=self.directory, spec=reviews(), model="fake")
        first = await run("start", "edit", question="Hi", **opts)
        self.assertTrue(first["can_edit"])
        self.assertFalse(first["can_revise"])
        for invalid in [
            {"edited_text": "  "}, {"edited_text": "a" * 65537}, {"comment": "bad"},
            {"decision": "reject", "edited_text": "bad"}, {"decision": "revise", "comment": "bad"},
        ]:
            with self.assertRaises(ValueError):
                await run("resume", "edit", **opts, **(vote_for(first) | invalid))
        self.assertEqual(await run("status", "edit", **opts), first)
        edited = "Изменённый ответ.\n\nС уважением,\nКоманда"
        second = await run("resume", "edit", **opts, **vote_for(first), edited_text=edited)
        self.assertEqual((second["draft"], second["revision"]), (edited, first["revision"] + 1))
        with self.assertRaises(ValueError):
            await run("resume", "edit", **opts, **vote_for(first), edited_text="stale")
        done = await run("resume", "edit", **opts, **vote_for(second))
        self.assertEqual(done, {"status": "completed", "text": edited})

    async def test_revision_with_tools_and_iteration_limit(self):
        spec = reviews() | {"max_iterations": 2}
        spec["edges"].append(edge("first", "answer", "revise"))
        opts = dict(data_dir=self.directory, spec=spec, model="fake")
        first = await run("start", "feedback", question="hours", **opts)
        self.assertTrue(first["can_revise"])
        self.assertIn("09:00", first["draft"])
        for comment in ("", " ", "a" * 2001):
            with self.assertRaises(ValueError):
                await run("resume", "feedback", **opts, **vote_for(first, "revise"), comment=comment)
        second = await run("resume", "feedback", **opts, **vote_for(first, "revise"),
                           comment="Add hours and 2 + 2", edited_text="x" * 65536)
        self.assertEqual((second["node_id"], second["iteration"], second["revision"]), ("first", 2, 3))
        self.assertNotEqual(first["interrupt_id"], second["interrupt_id"])
        self.assertIn("x" * 256, second["draft"])
        self.assertIn("Add hours and 2 + 2", second["draft"])
        self.assertEqual(await run("status", "feedback", **opts), second)
        done = await run("resume", "feedback", **opts, **vote_for(second, "revise"), comment="Again")
        self.assertEqual(done, {"status": "exhausted", "reason": "iteration_limit", "text": second["draft"]})

    async def test_nested_feedback_does_not_resume_or_edit_siblings(self):
        spec = branch_reviews()
        spec["nodes"].append(block("client", "model", provider="fake", model="fake"))
        spec["nodes"][next(i for i, n in enumerate(spec["nodes"]) if n["id"] == "draft")] = block(
            "draft", "agent", instructions="Help.", max_rounds=2)
        spec["edges"].extend([
            {"from": "client", "to": "draft", "out": "model", "in": "model"},
            edge("inside", "draft", "revise"),
        ])
        saver = InMemorySaver()

        async def event(action, **payload):
            return await run_queued(saver, "nested-edit", action, payload, control=None, receiver=None,
                                    spec=spec, model="fake")

        a, x, c = (await event("start", question="Topic"))["approvals"]
        vote = vote_for(x, "revise") | {"comment": "More detail", "edited_text": "Edited X"}
        revised = await event("resume", **vote)
        self.assertEqual(await event("resume", **vote), revised)
        next_x = revised["approvals"][1]
        self.assertEqual(revised["approvals"], [a, next_x, c])
        self.assertNotEqual(x["interrupt_id"], next_x["interrupt_id"])
        for text in ("Topic", "Edited X", "More detail"):
            self.assertIn(text, next_x["draft"])
        self.assertEqual((await event("resume", **vote_for(a), edited_text="new"))["approvals"], [next_x, c])
        self.assertEqual((await event("resume", **vote_for(next_x), edited_text="X"))["approvals"], [c])
        self.assertEqual(await event("resume", **vote_for(c)),
                         {"status": "completed", "text": "A new\n\nX\n\nY Topic!\n\nTopic"})
        graph = build_graph(saver, spec, None, lambda: "fake", lab=True)
        state = (await graph.aget_state({"configurable": {"thread_id": "nested-edit"}})).values
        self.assertEqual(state["visits"]["draft"], 2)
        self.assertEqual(state["visits"]["suffix"], 1)
        first, final = [step for step in state["trace"] if step["id"] == "inside"]
        self.assertEqual((first["out"], first["text"], first["revision"]), ("revise", "Edited X", 2))
        self.assertEqual(first["review"]["comment"], "More detail")
        self.assertTrue(final["review"]["edited"])
        self.assertNotIn("comment", final["review"])

    async def test_python_revision_survives_failure_and_consumes_comment_once(self):
        from langgraph.graph import END, START

        calls = []

        def author(state):
            if state["iteration"] == 1:
                return {"text": "draft"}
            calls.append((state["text"], state["review"]["comment"]))
            if len(calls) == 1:
                raise ValueError("recover after feedback")
            return {}

        def check(state):
            self.assertIsNone(state.get("review"))
            return {"text": "new answer"}

        def configure(graph, step):
            graph.add_node(author)
            graph.add_node(check)
            graph.add_edge(START, "author")
            graph.add_edge("author", "check")
            graph.add_edge("check", "review")
            graph.add_conditional_edges("review", lambda state: state["route"],
                                        {"approve": END, "reject": END, "revise": "author"})

        spec = {
            **SPEC, "max_iterations": 2,
            "nodes": [block("start", "start"), block("end", "end"),
                      block("author", "python", action="author"), block("check", "python", action="check"),
                      block("review", "approval", prompt="OK?")],
            "edges": [edge("start", "author"), edge("author", "check"), edge("check", "review"),
                      edge("review", "end", "approve"), edge("review", "end", "reject"),
                      edge("review", "author", "revise")],
        }
        opts = dict(data_dir=self.directory, spec=spec, model="fake")
        with patch("agent.graph.configure", configure):
            first = await run("start", "recovery", question="Topic", **opts)
            with self.assertRaisesRegex(ValueError, "recover after feedback"):
                await run("resume", "recovery", **opts, **vote_for(first, "revise"),
                          edited_text="correction", comment="Check dates")
            second = await run("recover", "recovery", **opts)
            self.assertEqual(calls, [("correction", "Check dates")] * 2)
            self.assertEqual((second["draft"], second["iteration"]), ("new answer", 2))

    async def test_sequential_subgraph_and_parallel_agents(self):
        spec = fixture(second_instructions="Review.")
        stage = spec["nodes"][2]
        stage["kind"] = "subgraph"
        result, trace = await self.trace(spec, "Hi")
        self.assertEqual([x["stage"] for x in trace[0]["calls"]], ["Шаг 1", "Шаг 2"])
        self.assertEqual(result["text"].count("«"), 2)
        stage["kind"] = "parallel"
        stage["config"]["merge"] = "join"
        result, trace = await self.trace(spec, "Hi")
        self.assertEqual([x["stage"] for x in trace[0]["calls"]], ["Ветка 1", "Ветка 2"])
        self.assertEqual(len(result["text"].split("\n\n")), 2)
        stage["config"]["max_rounds"] = 1
        self.assertEqual((await self.trace(spec, "hours"))[0]["status"], "exhausted")

    async def test_parallel_reducer_uses_branch_order(self):
        config = {"instructions": "first", "second_instructions": "last"}
        for mode, expected in (("join", "first\n\nlast"), ("first", "first"), ("last", "last")):
            finished = asyncio.Event()

            async def invoke(text, instructions, stage):
                self.assertEqual(text, "same input")
                if instructions == "first":
                    await asyncio.wait_for(finished.wait(), 2)
                else:
                    finished.set()
                return instructions

            result = await run_group("parallel", config | {"merge": mode}, "same input", invoke)
            self.assertEqual(result, expected)

    async def test_fanout_isolation_barrier_and_order(self):
        async def left(state):
            self.assertEqual(state["branch"], "z")
            await asyncio.wait_for(finished.wait(), 2)
            self.assertEqual(state["question"], "Topic")
            return {"text": "first", "score": 1, "items": ["saved"]}

        def suffix(state):
            # Only returned fields are committed, even for nested values.
            state["items"].append("temporary")
            return {"text": state["text"] + "!"}

        async def right(state):
            self.assertEqual(state["branch"], "a")
            self.assertEqual(state["text"], "Topic")
            finished.set()
            return {"text": "last", "score": 2, "question": "private"}

        def configure(graph, step):
            graph.add_node(left)
            graph.add_node(right)
            graph.add_node(suffix)
            graph.add_edge("split", "left")
            graph.add_edge("split", "right")
            graph.add_edge("left", "suffix")
            graph.add_edge(["suffix", "right"], "collect")

        for mode, expected in (("join", "first!\n\nlast"), ("first", "first!"), ("last", "last")):
            finished = asyncio.Event()
            spec = fanout(mode)
            spec["nodes"][4] = block("suffix", "python", action="suffix")
            with patch("agent.graph.configure", configure):
                graph = build_graph(None, spec, None, lambda: "fake", lab=True)
                state = await graph.ainvoke({"question": "Topic", "ticket_id": mode})
            self.assertEqual(state["text"], expected)
            self.assertEqual(state["question"], "Topic")
            self.assertEqual(list(state["branches"].items()), [("z", "first!"), ("a", "last")])
            self.assertEqual([s["score"] for s in state["branch_states"].values()], [1, 2])
            self.assertEqual(state["branch_states"]["z"]["items"], ["saved"])
            self.assertEqual([s["id"] for s in state["trace"]], ["split", "left", "right", "suffix", "collect"])
            self.assertEqual(state["visits"], {key: 1 for key in ["split", "left", "right", "suffix", "collect"]})

    async def test_resume_only_missing_branch(self):
        calls = []

        def left(state):
            calls.append("left")
            return {"text": "first"}

        def right(state):
            calls.append("right")
            if calls.count("right") == 1:
                raise ValueError("recover me")
            return {"text": "second"}

        def configure(graph, step):
            graph.add_node(left)
            graph.add_node(right)
            graph.add_edge("left", "suffix")

        options = dict(data_dir=self.directory, spec=fanout(), model="fake")
        with patch("agent.graph.configure", configure):
            with self.assertRaisesRegex(ValueError, "recover me"):
                await run("start", "interrupt", question="Hi", **options)
            result = await run("recover", "interrupt", **options)
        self.assertEqual(result, {"status": "completed", "text": "first!\n\nsecond"})
        self.assertEqual(calls.count("left"), 1)
        self.assertEqual(calls.count("right"), 2)

    async def test_implicit_fork_join_and_group_loop(self):
        from langgraph.graph import END, START

        def left(state):
            return {"text": "L" + str(state["iteration"]), "count": state["iteration"]}

        def right(state):
            return {"text": "R" + str(state["iteration"])}

        def combine(state):
            number = state["iteration"]
            self.assertEqual(state["branches"], {"z": f"L{number}!", "a": f"R{number}"})
            self.assertEqual(state["branch_states"]["z"]["count"], number)
            return {"text": f"round {number}"}

        def configure(graph, step):
            graph.add_node(left)
            graph.add_node(right)
            graph.add_node("suffix", step("suffix"))
            graph.add_node(combine)
            graph.add_edge(START, "left")
            graph.add_edge(START, "right")
            graph.add_edge("left", "suffix")
            graph.add_edge(["suffix", "right"], "combine")
            graph.add_edge("combine", END)

        spec = fanout()
        spec["nodes"].append(block("combine", "python", action="combine"))
        spec["edges"].remove(edge("collect", "end"))
        spec["edges"].extend([edge("collect", "combine"), edge("combine", "end")])
        with patch("agent.graph.configure", configure):
            result, _ = await self.trace(spec, "Topic")
            self.assertEqual(result["text"], "round 1")
        spec["nodes"].append(block("check", "condition", field="text", operator="equals", value="round 3"))
        spec["edges"].remove(edge("combine", "end"))
        spec["edges"].extend([edge("combine", "check"), edge("check", "split", "no"), edge("check", "end", "yes")])

        def explicit(graph, step):
            graph.add_node(left)
            graph.add_node(right)
            graph.add_node(combine)
            graph.add_node("split", step("split", branches=["z", "a"]))
            graph.add_node("collect", step("collect", merge="join"))
            graph.add_edge("left", "suffix")
            graph.add_edge("combine", "check")
            graph.add_conditional_edges("check", lambda state: "yes", {"yes": END, "no": "split"})

        with patch("agent.graph.configure", explicit):
            result, trace = await self.trace(spec | {"max_iterations": 3}, "Topic")
            self.assertEqual(result, {"status": "completed", "text": "round 3"})
            self.assertEqual([s["iteration"] for s in trace if s["id"] == "collect"], [1, 2, 3])
            result, trace = await self.trace(spec | {"max_iterations": 2}, "Topic")
            self.assertEqual(result["reason"], "iteration_limit")
            self.assertEqual(result["text"], "round 2")

    async def test_parallel_call_limit_skips_subsequent_work(self):
        spec = fixture(max_rounds=1)
        spec["nodes"].extend([
            block("split", "fork", branches=["one", "two"]),
            block("path", "prompt", template="draft"),
            block("skip", "agent", instructions="Never called", max_rounds=2),
            block("collect", "join", merge="last"),
        ])
        spec["edges"] = [e for e in spec["edges"] if e["in"] != "flow"] + [
            edge("start", "split"), edge("split", "answer", "one"), edge("split", "path", "two"),
            edge("path", "skip"), edge("skip", "collect"), edge("answer", "collect"), edge("collect", "end"),
            {"from": "client", "out": "model", "to": "skip", "in": "model"},
        ]
        result, trace = await self.trace(spec, "hours")
        self.assertEqual(result["status"], "exhausted")
        self.assertNotIn("skip", {s["id"] for s in trace})
        self.assertEqual(trace[-1]["status"], "exhausted")

    async def test_nested_router_paths_recovery_and_limits(self):
        calls = []

        def left(state):
            calls.append("left")
            return {"text": "L", "tag": ["initial"]}

        def right(state):
            calls.append("right")
            self.assertNotIn("tag", state)
            return {"text": "R"}

        def work(state):
            self.assertEqual((state["fork"], state["branch_path"]), ("inner", ["z", "z"]))
            self.assertEqual(state["tag"], ["initial"])
            state["tag"].append("local")
            calls.append(("work", state["iteration"]))
            if fail and calls.count(("work", 2)) == 1:
                raise ValueError("recover nested")
            return {"text": str(state["iteration"]), "count": state["iteration"]}

        def choose(state):
            if looping:
                return "retry"
            return "done" if state["iteration"] == 1 else "more"

        def repeat(state):
            index = state["iteration"]
            self.assertEqual((state["fork"], state["branch_path"]), ("split", ["z"]))
            self.assertEqual(state["branch_states"]["z"]["count"], index)
            self.assertNotIn("count", state)
            self.assertEqual(state["tag"], ["initial"])
            return "again" if index == 1 else "done"

        def configure(graph, step):
            graph.add_node(left)
            graph.add_node(right)
            graph.add_node(work)
            graph.add_conditional_edges("work", choose, {"done": "merge", "more": "suffix", "retry": "work"})
            graph.add_conditional_edges("merge", repeat, {"done": "collect", "again": "inner"})

        spec = nested() | {"max_iterations": 2}
        with patch("agent.graph.configure", configure):
            looping = fail = False
            graph = build_graph(None, spec, None, lambda: "fake", lab=True)
            state = await graph.ainvoke({"question": "Q", "ticket_id": "nested"})
            expected = "2!\n\ncopy 1\n\ncopy L\n\nR"
            self.assertEqual(state["text"], expected)
            self.assertEqual(state["branch_states"]["z"]["branches"]["z"], "2!")
            self.assertEqual(state["_updates"], {})
            self.assertEqual([state["visits"][n] for n in ("work", "copy", "merge", "right")], [2, 2, 2, 1])

            calls.clear()
            fail = True
            options = dict(data_dir=self.directory, spec=spec, model="fake")
            with self.assertRaisesRegex(ValueError, "recover nested"):
                await run("start", "nested", question="Hi", **options)
            result = await run("recover", "nested", **options)
            self.assertEqual(result, {"status": "completed", "text": expected})
            self.assertEqual(calls.count("left"), 1)
            self.assertEqual(calls.count("right"), 1)
            self.assertEqual(calls.count(("work", 1)), 1)
            self.assertEqual(calls.count(("work", 2)), 2)

            fail, looping = False, True
            result, trace = await self.trace(spec, "Q")
            self.assertEqual(result, {"status": "exhausted", "reason": "iteration_limit", "text": "2"})
            self.assertEqual([f["iteration"] for f in trace if f["id"] == "work"], [1, 2])
            self.assertEqual(trace[-1]["id"], "collect")
            self.assertNotIn("outside", [frame["id"] for frame in trace])

    async def test_invalid_parallel_boundaries(self):
        for dst in ("right", "end", "collect"):
            spec = nested()
            spec["edges"].remove(edge("inside", "merge", "done"))
            spec["edges"].append(edge("inside", dst, "done"))
            with patch("agent.graph._bind", return_value={}), self.assertRaises(ValueError):
                build_graph(None, spec, None, lambda: "fake", lab=True)

    async def test_local_loop_exhausts_before_outer_fork(self):
        spec = {
            **SPEC, "max_iterations": 2,
            "nodes": [
                block("start", "start"), block("end", "end"),
                block("split", "fork", branches=["a", "b"]),
                block("repeat", "prompt", template="{text}!"),
                block("check", "condition", field="text", operator="contains", value="!!"),
                block("once", "prompt", template="B"),
                block("combine", "join", merge="first"),
                block("again", "condition", field="text", operator="equals", value="end"),
            ],
            "edges": [
                edge("start", "split"), edge("split", "repeat", "a"), edge("split", "once", "b"),
                edge("repeat", "check"), edge("check", "repeat", "no"), edge("check", "combine", "yes"),
                edge("once", "combine"), edge("combine", "again"),
                edge("again", "split", "no"), edge("again", "end", "yes"),
            ],
        }
        result, trace = await self.trace(spec, "Q")
        self.assertEqual(result, {"status": "exhausted", "reason": "iteration_limit", "text": "Q!!"})
        self.assertEqual([f["iteration"] for f in trace if f["id"] == "repeat"], [1, 2])
        self.assertEqual([f["iteration"] for f in trace if f["id"] == "once"], [1])

    async def test_prompt_condition_and_shared_model(self):
        spec = fixture()
        spec["nodes"].extend([
            block("format", "prompt", template="Topic {question}"),
            block("check", "condition", field="text", operator="contains", value="HOURS"),
            block("editor", "agent", instructions="Review.", max_rounds=2),
        ])
        spec["edges"].remove(edge("start", "answer"))
        spec["edges"].extend([
            edge("start", "format"), edge("format", "check"), edge("check", "answer", "yes"),
            edge("check", "editor", "no"), edge("editor", "answer"),
            {"from": "client", "out": "model", "to": "editor", "in": "model"},
        ])
        _, direct = await self.trace(spec, "hours")
        self.assertEqual([e["id"] for e in direct], ["format", "check", "answer"])
        _, edited = await self.trace(spec, "returns")
        self.assertEqual([e["id"] for e in edited], ["format", "check", "editor", "answer"])
        self.assertEqual(edited[-1]["revision"], 3)
        self.assertEqual(render("{question}", {"question": "{text}"}), "{text}")
        with self.assertRaises(ValueError):
            render("{text}{text}", {"text": "a" * 32769})

    async def test_two_reviews_and_lost_acknowledgement(self):
        saver = InMemorySaver()
        spec = reviews()

        async def event(action, **payload):
            return await run_queued(saver, "job", action, payload, control=None, receiver=None,
                                    spec=spec)

        first = await event("start", question="hours")
        vote = dict(interrupt_id=first["interrupt_id"], revision=first["revision"], decision="approve")
        second = await event("resume", **vote)
        self.assertEqual(second["node_id"], "second")
        self.assertNotEqual(second["interrupt_id"], first["interrupt_id"])
        self.assertEqual(await event("resume", **vote), second)
        with self.assertRaisesRegex(ValueError, "Stale"):
            await event("resume", interrupt_id=second["interrupt_id"], revision=2, decision="approve")
        result = await event("resume", interrupt_id=second["interrupt_id"], revision=second["revision"],
                             decision="reject")
        self.assertEqual(result, {"status": "rejected", "text": "Ответ отклонён."})

    async def test_independent_nested_approvals_and_queue_replay(self):
        saver = InMemorySaver()
        spec = branch_reviews()
        graph = build_graph(saver, spec, None, lambda: "fake", lab=True)
        cfg = {"configurable": {"thread_id": "reviews"}}

        async def event(action, **payload):
            return await run_queued(saver, "reviews", action, payload, control=None, receiver=None,
                                    spec=spec, model="fake")

        pending = await event("start", question="Q")
        self.assertEqual(pending["status"], "waiting")
        a, x, c = pending["approvals"]
        self.assertEqual([p["branch_path"] for p in (a, x, c)], [["a"], ["b", "x"], ["c"]])
        self.assertEqual((x["fork"], x["branch"], x["draft"], x["revision"]), ("inner", "x", "X Q", 1))
        self.assertEqual((a["draft"], a["revision"]), ("Q", 0))
        self.assertEqual(len({p["interrupt_id"] for p in (a, x, c)}), 3)
        self.assertEqual(await event("start", question="Q"), pending)
        snapshot = await graph.aget_state(cfg)
        self.assertIn("suffix", [f["id"] for f in snapshot.values["trace"]])
        self.assertNotIn("merge", [f["id"] for f in snapshot.values["trace"]])
        with self.assertRaises(ValueError):
            await event("resume", **(vote_for(x) | {"revision": 0}))

        redo = await event("resume", **vote_for(x, "reject"))
        self.assertEqual(await event("resume", **vote_for(x, "reject")), redo)
        new_x = redo["approvals"][1]
        self.assertEqual(redo["approvals"], [a, new_x, c])
        self.assertNotEqual(new_x["interrupt_id"], x["interrupt_id"])
        self.assertEqual((new_x["iteration"], new_x["revision"]), (2, 2))
        self.assertEqual((await event("resume", **vote_for(new_x)))["approvals"], [a, c])
        snapshot = await graph.aget_state(cfg)
        self.assertEqual(snapshot.values["last_resume_id"], new_x["interrupt_id"])
        self.assertEqual(snapshot.values["trace"][-1]["id"], "merge")
        self.assertEqual((await event("resume", **vote_for(c, "reject")))["approvals"], [a])
        done = await event("resume", **vote_for(a))
        self.assertEqual(done, {"status": "completed", "text": "A Q\n\nОтвет отклонён.\n\nY Q!\n\nОтвет отклонён."})
        self.assertEqual(await event("resume", **vote_for(a)), done)
        state = (await graph.aget_state(cfg)).values
        self.assertEqual(state["_updates"], {})
        self.assertEqual(state["visits"], {n["id"]: 2 if n["id"] == "inside" else 1
                                          for n in spec["nodes"] if n["kind"] not in ("start", "end")})

    async def test_recover_after_branch_vote_preserves_siblings(self):
        from agent.graph import _execute

        calls = []

        async def unstable(state, *, node, **options):
            calls.append(node["id"])
            if node["id"] == "accepted" and calls.count("accepted") == 1:
                raise ValueError("recover after vote")
            return await _execute(state, node=node, **options)

        async def action(name, **options):
            return await run(name, "after-vote", spec=branch_reviews(), data_dir=self.directory,
                             model="fake", **options)

        with patch("agent.graph._execute", unstable):
            waiting = await action("start", question="Q")
            a, x, c = waiting["approvals"]
            self.assertEqual(await action("status"), waiting)
            with self.assertRaisesRegex(ValueError, "recover after vote"):
                await action("resume", **vote_for(a))
            self.assertEqual((await action("status"))["status"], "unfinished")
            recovered = await action("recover")
            self.assertEqual(recovered["approvals"], [x, c])
            self.assertEqual(await action("status"), recovered)
            with self.assertRaises(ValueError):
                await action("resume", **vote_for(a))
            self.assertEqual((await action("resume", **vote_for(c)))["approvals"], [x])
            done = await action("resume", **vote_for(x))
            self.assertEqual(done, {"status": "completed", "text": "A Q\n\nX Q\n\nY Q!\n\nQ"})
            self.assertEqual(sorted(calls), ["accepted", "accepted", "copy", "draft", "suffix"])

    async def test_exhausted_branch_drains_pending_votes(self):
        options = dict(data_dir=self.directory, spec=branch_reviews() | {"max_iterations": 1})
        pending = await run("start", "limit", question="Q", **options)
        _, x, _ = pending["approvals"]
        done = await run("resume", "limit", **vote_for(x, "reject"), **options)
        self.assertEqual(done, {"status": "exhausted", "reason": "iteration_limit", "text": "Ответ отклонён."})
        self.assertEqual(await run("status", "limit", **options), done)

    async def test_wait_events_mask_model_echo_and_discard_exhausted_pauses(self):
        events = []

        class Live:
            def emit(self, event, **payload):
                events.append((event, payload))

            def mask(self, text):
                return text.replace("test-marker", "[hidden]")

            def callbacks(self, *args):
                return None

        spec = fixture(max_rounds=1)
        spec["nodes"].extend([
            block("split", "fork", branches=["a", "b"]),
            block("first", "approval", prompt="Review"),
            block("second", "approval", prompt="Review test-marker"),
            block("merge", "join", merge="join"),
        ])
        spec["edges"] = [e for e in spec["edges"] if e["in"] != "flow"] + [
            edge("start", "split"), edge("split", "first", "a"), edge("split", "answer", "b"),
            edge("answer", "second"), edge("first", "merge", "approve"), edge("first", "merge", "reject"),
            edge("second", "merge", "approve"), edge("second", "merge", "reject"), edge("merge", "end"),
        ]
        cfg = {"configurable": {"thread_id": "stream"}}
        graph = build_graph(InMemorySaver(), spec, None, lambda: "fake", lab=True, live=Live())
        with patch("agent.nodes.answer", return_value="echo test-marker"):
            await graph.ainvoke({"question": "Q", "ticket_id": "stream"}, cfg)
        snap = await graph.aget_state(cfg)
        waits = [payload for kind, payload in events if kind == "branch_wait"]
        self.assertEqual(waits, snap.interrupts[0].value["approvals"])
        self.assertEqual(waits[1]["draft"], "echo [hidden]")
        self.assertNotIn("test-marker", repr((events, snap.values, snap.interrupts)))

        # A model limit may arrive in the same step as another path's wait.
        graph = build_graph(InMemorySaver(), spec, None, lambda: "fake", lab=True)
        await graph.ainvoke({"question": "hours", "ticket_id": "stream"}, cfg)
        snap = await graph.aget_state(cfg)
        self.assertEqual(snap.values["status"], "exhausted")
        self.assertEqual(snap.values["_updates"], {})
        self.assertFalse(snap.interrupts or snap.next)

    async def test_sqlite_version_guard(self):
        spec = reviews()
        wait = await run("start", "job", data_dir=self.directory, question="Hi", spec=spec)
        with self.assertRaisesRegex(ValueError, "version"):
            await run("resume", "job", data_dir=self.directory, interrupt_id=wait["interrupt_id"],
                      revision=wait["revision"], decision="approve", spec=reviews() | {"max_attempts": 2})
        self.assertEqual(await run("status", "job", data_dir=self.directory, spec=spec), wait)

    async def test_transient_retry_and_recovery(self):
        spec = fixture() | {"max_attempts": 2}
        with patch("agent.nodes.answer", side_effect=[ConnectionError(), "OK"]) as reply:
            result = await run("start", "temporary", data_dir=self.directory, question="Hi", spec=spec)
            self.assertEqual(result["text"], "OK")
            self.assertEqual(reply.await_count, 2)
        with patch("agent.nodes.answer", side_effect=ValueError("Invalid response")) as reply:
            with self.assertRaisesRegex(ValueError, "Invalid response"):
                await run("start", "retry", data_dir=self.directory, question="hours", spec=spec)
            self.assertEqual(reply.await_count, 1)
        status = await run("status", "retry", data_dir=self.directory, spec=spec)
        self.assertEqual(status["status"], "unfinished")
        result = await run("recover", "retry", data_dir=self.directory, spec=spec)
        self.assertIn("09:00", result["text"])
