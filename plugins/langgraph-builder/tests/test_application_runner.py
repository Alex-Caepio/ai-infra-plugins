"""Exercise native application callbacks without a provider or database."""
import io
import json
import operator
from pathlib import Path
import sys
from typing import Annotated, TypedDict
import unittest
from unittest.mock import patch

from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.func import entrypoint, task
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode
from langgraph.types import Command, Send

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lab"))
import application_runner as runner


class ToolTraceTest(unittest.TestCase):
    def setUp(self):
        self.output = io.StringIO()
        self.journal = []
        self.enterContext(patch.multiple(runner, OUTPUT=self.output, TRACE_STORE=self.journal,
                                         SECRET="private-provider-value", DATABASE_SECRETS=["private-db-value"]))
        self.handler = runner.trace_handler()

    def events(self):
        events = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertEqual(events, self.journal)
        return events

    def test_native_tool_with_namespace(self):
        @tool("Calculator")
        def calculator(expression: str) -> str:
            """Calculate a sample expression locally."""
            return "42" if expression == "6*7" else "unexpected"

        config = {"callbacks": [self.handler], "metadata": {
            "langgraph_node": "tools", "langgraph_checkpoint_ns": "child:1|tools:2"}}
        calculator.invoke({"type": "tool_call", "name": "Calculator", "id": "sample",
                           "args": {"expression": "6*7"}}, config=config)
        start, end = self.events()
        self.assertEqual((start["type"], end["type"]), ("call_start", "call_end"))
        for field in ("call_id", "name", "call_kind", "node", "scope"):
            self.assertEqual(start[field], end[field])
        self.assertEqual(start["scope"], ["child:1", "tools:2"])
        self.assertEqual(start["args"], {"expression": "6*7"})
        self.assertEqual(end["output"]["content"], "42")

    def test_inputs_precede_raw_arguments_and_do_not_affect_models(self):
        self.handler.on_tool_start({}, "injected", inputs={}, run_id="tool")
        self.handler.on_llm_start({}, ["private-prompt"], run_id="llm")
        self.handler.on_tool_error(ValueError("private-error"), run_id="tool")
        self.handler.on_llm_end(None, run_id="llm")
        start, model, end, _ = self.events()
        self.assertEqual(start["args"], {})
        self.assertNotIn("args", model)
        self.assertEqual(end["error"], "ValueError")
        self.assertNotRegex(self.output.getvalue(), "injected|private-")

    def test_nested_fields_and_serialized_messages_stay_private(self):
        fields = ["x-api-key", "apiKey", "private_key", "key", "clientSecret", "accessToken",
                  "authorization", "password", "auth", "cookie", "credentials", "reasoning_content"]
        private = {name: "private-value" for name in fields}
        private["requestHeaders"] = {"custom": "private-value"}
        sample = {"query": "weather", "nested": [private, {
            "one": "private-provider-value", "two": "private-db-value", "three": "Bearer private-value",
            "four": "https://example.test/?access_token=private-value",
            "five": "postgresql://user:private-value@localhost/db"}]}
        self.handler.on_tool_start({}, "private-raw", inputs=sample, run_id="a")
        self.handler.on_tool_end(sample, run_id="a")
        self.handler.on_tool_start({}, "hello", run_id="b")
        msg = ToolMessage(content=json.dumps(private), tool_call_id="b", artifact="private-artifact")
        self.handler.on_tool_end(msg, run_id="b")
        runner.emit("state", state={"messages": [msg]})
        runner.emit("node_start", input=[{"type": "tool_call", "name": "lookup", "args": sample}])
        start, end, _, _, _, node = self.events()
        self.assertEqual(start["args"]["query"], "weather")
        self.assertEqual(start["args"], end["output"])
        self.assertEqual(start["args"], node["input"][0]["args"])
        self.assertNotIn("private-", self.output.getvalue())
        self.assertEqual(private["key"], "private-value")

    def test_normal_state_keeps_its_original_fields_and_text(self):
        state = {"token_count": 40, "max_tokens": 400, "header_color": "green", "key": "id",
                 "thinking_time": 2, "text": "key: id, max_tokens=400", "args": {"key": "name"}}
        runner.emit("state", state=state)
        event, = self.events()
        self.assertEqual(event["state"], state)

    def test_legacy_string_fallback(self):
        for index, value in enumerate(('{"query":"foo","api_key":"hidden"}',
                                       "{'query':'foo','api_key':'hidden'}", "hello",
                                       "{'password':'hidden'", "X-Api-Key: hidden")):
            self.handler.on_tool_start({}, value, run_id=index)
        json_call, python_call, plain, _, _ = self.events()
        self.assertEqual(json_call["args"], {"query": "foo", "api_key": "[redacted]"})
        self.assertEqual(json_call["args"], python_call["args"])
        self.assertEqual(plain["args"], {"input": "hello"})
        self.assertNotIn("hidden", self.output.getvalue())

    def test_tool_previews_are_bounded(self):
        large = ["unicode 🌲" * 1000] * 100
        self.handler.on_tool_start({}, "", inputs={"many": [large] * 100}, run_id=1)
        self.handler.on_tool_end("🌲" * 15000, run_id=1)
        start, end = self.events()
        self.assertEqual(start["args"], "[event size limit]")
        self.assertEqual(end["output"], "[event size limit]")

    def test_model_bindings_are_names_only(self):
        names = ["calculate", "unused"]
        private = {"name": "calculate", "parameters": {"default": "private-value"}}
        self.handler.on_chat_model_start({}, [], run_id="a", invocation_params={
            "api_key": "do-not-export", "tools": [
                {"type": "function", "function": private},
                {"name": "unused", "headers": {"authorization": "private-value"}},
                {"function": private}, {"name": "private-db-value"}, {"name": "x\nprivate-value"},
                {"type": "mcp", "server_url": "private-endpoint"}]})
        model, = self.events()
        self.assertEqual(model["tools"], names)
        self.assertNotRegex(self.output.getvalue(), "private-|do-not-export")


class SharedState(TypedDict):
    results: Annotated[list[str], operator.add]


class RuntimeGraphTest(unittest.IsolatedAsyncioTestCase):
    async def stream(self, graph, value):
        output = io.StringIO()
        journal = []
        with patch.multiple(runner, OUTPUT=output, TRACE_STORE=journal):
            runner.emit("runtime_graph", scope=[], graph=runner.graph_map(graph, True))
            await runner.stream_graph(graph, value, {"callbacks": [runner.trace_handler()]})
        self.assertEqual([json.loads(s) for s in output.getvalue().splitlines()], journal)
        return journal

    async def test_interrupted_values_do_not_commit_a_phantom_step(self):
        from langgraph.types import interrupt
        from langgraph.checkpoint.memory import InMemorySaver
        question = {"kind": "rag_clarification", "question": "Уточните вопрос"}
        graph = (StateGraph(SharedState).add_node("clarify", lambda _: {"results": [interrupt(question)]})
                 .add_edge(START, "clarify").add_edge("clarify", END).compile(checkpointer=InMemorySaver()))
        config = {"configurable": {"thread_id": "ask"}}
        with patch.multiple(runner, OUTPUT=io.StringIO(), TRACE_STORE=[]):
            result = await runner.stream_graph(graph, {"results": []}, config, durable=True)
            events = list(runner.TRACE_STORE)
        snapshot = await graph.aget_state(config)
        self.assertEqual(result["interrupts"], 1)
        self.assertEqual([e["type"] for e in events if e["type"] != "checkpoint"],
                         ["state", "node_start", "node_end", "interrupt"])
        event = events[-1]
        self.assertEqual((event["node"], event["interrupt_id"], event["value"]),
                         ("clarify", snapshot.interrupts[0].id, question))

    async def test_parallel_command_and_send_identify_individual_senders_and_join(self):
        b = StateGraph(SharedState)
        b.add_node("dispatch_a", lambda state: Command(goto="worker_a"))
        b.add_node("dispatch_b", lambda state: Command(goto=Send("worker_b", state)))
        b.add_node("worker_a", lambda state: {"results": ["a"]})
        b.add_node("worker_b", lambda state: {"results": ["b"]})
        b.add_node("collect", lambda state: {"results": ["done"]})
        b.add_edge(START, "dispatch_a")
        b.add_edge(START, "dispatch_b")
        b.add_edge(["worker_a", "worker_b"], "collect")
        b.add_edge("collect", END)
        events = await self.stream(b.compile(), {"results": []})
        starts = {e["node"]: (e["step"], e["sources"]) for e in events if e["type"]=="node_start"}
        self.assertEqual(starts, {"dispatch_a": (1, [START]), "dispatch_b": (1, [START]),
                                  "worker_a": (2, ["dispatch_a"]), "worker_b": (2, ["dispatch_b"]),
                                  "collect": (3, ["worker_a", "worker_b"])})
        self.assertEqual([e for e in events if e["type"]=="state"][-1]["state"]["results"],
                         ["a", "b", "done"])

    async def test_tool_declarations_are_scoped_and_distinct_from_actual_calls(self):
        @tool
        def lookup(query: str) -> str:
            """private-description"""
            return query

        @tool
        def unused() -> str:
            """Not selected."""
            raise AssertionError("Inspection invoked an unused tool")

        model = FakeMessagesListChatModel(responses=[AIMessage(content="", tool_calls=[
            {"id":"call-id", "name":"lookup", "args":{"query":"test"}}])]).bind(
                tools=[{"type": "function", "function": {"name": "lookup", "description": "private-value"}}])

        async def ask(state):
            return {"messages": [await model.ainvoke(state["messages"])]}

        def nest(name, child):
            inner = child.with_config(tags=["skip_stream"])
            return (StateGraph(MessagesState).add_node(name, inner)
                    .add_edge(START, name).add_edge(name, END).compile())

        agent = (StateGraph(MessagesState).add_node("ask", ask)
                 .add_node("execute", ToolNode([lookup, unused]))
                 .add_edge(START, "ask").add_edge("ask", "execute").add_edge("execute", END).compile())
        events = await self.stream(nest("team", nest("researcher", agent)), {"messages": [("user", "query")]})
        graphs = [e for e in events if e["type"]=="runtime_graph"]
        self.assertEqual([len(g["scope"]) for g in graphs], [0, 1, 2])
        self.assertEqual([part.split(":")[0] for part in graphs[-1]["scope"]], ["team", "researcher"])
        execute = next(n for n in graphs[-1]["graph"]["nodes"] if n["id"]=="execute")
        self.assertEqual(execute["role"], "tools")
        self.assertEqual(execute["tools"], ["lookup", "unused"])
        calls = [e for e in events if e["type"]=="call_start"]
        self.assertEqual(calls[0]["tools"], ["lookup"])
        self.assertEqual([e["name"] for e in calls if e["call_kind"]=="tool"], ["lookup"])
        self.assertEqual(calls[1]["scope"][:-1], graphs[-1]["scope"])
        self.assertNotIn("private-", json.dumps(events))

    async def test_dynamic_functional_task_carries_its_caller(self):
        @task
        async def compute(n):
            return n + 1

        @entrypoint()
        async def process(n):
            return await compute(n)

        events = await self.stream(process, 1)
        self.assertFalse(any(n["id"]=="compute" for n in events[0]["graph"]["nodes"]))
        parent = next(e for e in events if e["type"]=="node_start" and e["node"]=="process")
        self.assertEqual(parent["sources"], [START])
        child = next(e for e in events if e["type"]=="node_end" and e["node"]=="compute")
        self.assertEqual(child["sources"], ["process"])
        self.assertEqual(child["step"], parent["step"])

    async def test_parent_command_closes_the_child_before_the_next_agent(self):
        def transfer(state):
            return Command(graph=Command.PARENT, goto="expert")

        child = (StateGraph(SharedState).add_node("handoff", transfer)
                 .add_edge(START, "handoff").compile())
        graph = (StateGraph(SharedState).add_node("supervisor", child)
                 .add_node("expert", lambda state: {"results": ["done"]})
                 .add_edge(START, "supervisor").add_edge("expert", END).compile())
        events = await self.stream(graph, {"results":[]})
        start, end = [e for e in events if e["type"] in ("node_start", "node_end") and e["node"]=="handoff"]
        self.assertEqual(end["task_id"],start["task_id"])
        self.assertEqual(end["scope"],start["scope"])
        self.assertFalse(end["error"] or end["interrupted"])
        expert = next(e for e in events if e["type"]=="node_start" and e["node"]=="expert")
        self.assertLess(end["seq"],expert["seq"])
        self.assertEqual(expert["sources"],["supervisor"])

    async def test_dynamic_inner_graph_without_registered_child(self):
        async def build(state):
            graph = StateGraph(SharedState)
            name = state["results"][0]
            graph.add_node(name, lambda state: {"results": ["ran"]})
            graph.add_edge(START, name)
            graph.add_edge(name, END)
            return await graph.compile().ainvoke(state)

        outer = StateGraph(SharedState).add_node("build", build).add_edge(START, "build").compile()
        events = await self.stream(outer, {"results": ["runtime_task"]})
        name = next(e for e in events if e["type"]=="node_start" and e["node"]=="runtime_task")
        self.assertTrue(name["scope"][0].startswith("build:"))
        self.assertEqual(name["sources"], [START])


if __name__ == "__main__":
    unittest.main()
