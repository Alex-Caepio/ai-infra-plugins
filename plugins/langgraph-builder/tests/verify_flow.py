"""Generate an actual flow project, restart at review and exercise optional adapters."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

import httpx

PLUGIN = Path(__file__).resolve().parents[1]
BINARY = (Path(sys.argv[1]) if len(sys.argv) > 1 else PLUGIN / "bin/langgraph-builder").resolve()


def invoke(*args, cwd):
    return json.loads(subprocess.check_output(args, cwd=cwd, timeout=60))


def generate(root):
    doc = json.loads((PLUGIN / "support.flow.json").read_bytes())
    doc["state_access"] = {"agent": {"reads": ["question"], "writes": ["points", "messages"]}}
    doc["state_fields"] = [
        {"name": "steps", "type": "list[str]", "reducer": "add"},
        {"name": "points", "type": "int", "reducer": "add"},
        {"name": "labels", "type": "dict[str, str]", "reducer": "merge"},
        {"name": "ready", "type": "bool", "reducer": "replace"},
        {"name": "tag", "type": "str", "reducer": "add"},
        {"name": "messages", "type": "list[AnyMessage]", "reducer": "add_messages"},
        {"name": "history", "type": "list", "reducer": "add_messages"},
    ]
    for node in doc["nodes"]:
        if node["kind"] == "model":
            node["config"] = {"provider": "fake", "model": "fake"}
    doc["nodes"].append({"id": "review", "label": "Review", "kind": "approval",
                         "config": {"prompt": "Approve?"}})
    doc["layout"]["review"] = {"x": 600, "y": 120}
    for edge in doc["edges"]:
        if edge["to"] == "end":
            edge["to"] = "review"
    doc["edges"].extend({"from": "review", "out": key, "to": "end", "in": "flow"}
                        for key in ("approve", "reject"))
    path = root / "input.flow.json"
    path.write_text(json.dumps(doc))
    args = ["--project", root, "--spec", path, "--json"]
    plan = invoke(BINARY, "plan", *args, cwd=root)
    result = invoke(BINARY, "create", *args, "--plan-id", plan["plan_id"], cwd=root)
    directory = root / "agents" / doc["name"]
    assert Path(result["target"]) == directory and result["outcome"] == "created"
    assert json.loads((directory / "source.flow.json").read_bytes()) == doc
    return directory


async def reducer_test():
    """Exercise generated annotations, nested branch deltas and checkpoint recovery."""
    from langchain_core.messages import RemoveMessage
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.errors import InvalidUpdateError
    from langgraph.graph import START
    from langgraph.types import Command
    from agent.graph import build_graph
    from agent.runtime import SPEC
    from tests.test_runtime import block, edge, nested, vote_for

    spec = {**nested(), "state_fields": SPEC["state_fields"]}
    spec["nodes"].extend([block("seed", "python", action="seed"), block("review", "approval", prompt="OK?")])
    spec["edges"].remove(edge("start", "split"))
    spec["edges"].remove(edge("left", "inner"))
    spec["edges"].extend([
        edge("start", "seed"), edge("seed", "split"), edge("left", "review"),
        edge("review", "inner", "approve"), edge("review", "collect", "reject"),
    ])
    spec["nodes"] = [block("copy", "python", action="copy") if n["id"] == "copy" else n
                     for n in spec["nodes"]]

    def seed(state):
        return {"steps": ["start"], "points": 10, "labels": {"seed": "yes"}, "ready": False,
                "messages": [{"role": "user", "content": "Q", "id": "request"}]}

    def left(state):
        return {"steps": ["left"], "points": 2, "labels": {"left": "yes"}, "ready": True,
                "messages": [{"role": "assistant", "content": "draft"}]}

    def work(state):
        assert state["points"] == 12 + 5 * (state["iteration"] - 1)
        assert state["messages"][-1].id == draft_id
        return {"steps": ["x"], "points": 1, "labels": {"last": "x"},
                "messages": {"role": "assistant", "content": str(state["iteration"]), "id": draft_id}}

    def copy(state):
        return {"steps": ["y"], "points": 4, "labels": {"last": "y"}, "history": [("assistant", "copy")]}

    def right(state):
        assert state["steps"] == ["start"] and state["points"] == 10
        if case == "remove":
            return {"messages": [RemoveMessage(id="request")]}
        return {"steps": ["right"], "points": 20, "labels": {"last": "right"},
                "messages": [{"role": "user", "content": "updated", "id": "request"}],
                **({"ready": False} if case == "conflict" else {})}

    def configure(graph, step):
        for action in (seed, left, work, copy, right):
            graph.add_node(action)
        graph.add_edge(START, "seed")
        graph.add_edge("left", "review")
        graph.add_conditional_edges("work", lambda s: "done", {"done": "merge", "more": "suffix", "retry": "work"})
        graph.add_conditional_edges("merge", lambda s: "again" if s["iteration"] == 1 else "done",
                                    {"done": "collect", "again": "inner"})

    config = {"configurable": {"thread_id": "reducer-test"}}
    for case in ("normal", "conflict", "remove"):
        saver = InMemorySaver()
        with patch("agent.graph.configure", configure), patch("agent.graph.STATE_ACCESS", None):
            graph = build_graph(saver, spec, None, None)
            try:
                await graph.ainvoke({"question": "Q", "ticket_id": "example"}, config)
                paused = await graph.aget_state(config)
                vote = vote_for(paused.interrupts[0].value["approvals"][0])
                assert paused.values["points"] == 10
                draft_id = paused.values["_updates"]["z"]["values"]["messages"][-1].id
                assert draft_id
                resumed = build_graph(saver, spec, None, None)
                state = await resumed.ainvoke(Command(resume=vote), config)
            except InvalidUpdateError as exc:
                if case == "normal":
                    raise
                assert {"conflict": "ready", "remove": "RemoveMessage"}[case] in str(exc)
                continue
        assert case == "normal" and state["ready"] is True
        assert state["steps"] == ["start", "left", "x", "y", "x", "y", "right"]
        assert state["points"] == 42 and state["_updates"] == {}
        assert state["labels"] == {"seed": "yes", "left": "yes", "last": "right"}
        assert state["branch_states"]["z"]["labels"]["last"] == "y"
        assert state["branch_states"]["z"]["points"] == 22
        assert state["branch_states"]["a"]["points"] == 30
        assert [(m.id, m.content) for m in state["messages"]] == [("request", "updated"), (draft_id, "2")]
        assert [m.content for m in state["history"]] == ["copy", "copy"]
        assert len({m.id for m in state["history"]}) == 2
    print("Verified State reducers across nested joins, loops and a resumed approval")


def with_model(provider):
    from agent.runtime import SPEC

    return {**SPEC, "nodes": [
        {**n, "config": {"provider": provider, "model": "drawing-model"}}
        if n["kind"] == "model" else n for n in SPEC["nodes"]
    ]}


async def chat_test(directory):
    from langchain_ollama import ChatOllama
    from agent.runtime import run

    calls = []

    def respond(request):
        body = json.loads(request.content)
        assert body["model"] == "drawing-model"
        calls.append(body)
        message = {"role": "assistant", "content": "Open at 09:00"}
        if len(calls) == 1:
            message["content"] = ""
            message["tool_calls"] = [{"function": {"name": "lookup", "arguments": {"query": "hours"}}}]
        else:
            assert body["messages"][-1]["role"] == "tool"
            assert "09:00" in body["messages"][-1]["content"]
        return httpx.Response(200, json={"model": "drawing-model", "message": message, "done": True})

    def client(**kwargs):
        return ChatOllama(**kwargs, client_kwargs={"transport": httpx.MockTransport(respond)})

    with patch.dict(os.environ, {}, clear=True), patch("langchain_ollama.ChatOllama", client):
        result = await run("start", "chat", question="Hours?", data_dir=directory, spec=with_model("chat"))
        assert result["status"] == "waiting" and result["text"] == "Open at 09:00"
        assert len(calls) == 2
    print("Verified flow adapter Ollama using mocked HTTP")


async def provider_test(directory, provider):
    from agent.runtime import run
    from agent.model import PROVIDERS

    if provider == "deepseek":
        from langchain_deepseek import ChatDeepSeek as Client
        target = "langchain_deepseek.ChatDeepSeek"
        endpoint = "https://api.deepseek.com/chat/completions"
    else:
        from langchain_openai import ChatOpenAI as Client
        target = "langchain_openai.ChatOpenAI"
        endpoint = "https://api.openai.com/v1/chat/completions"
    key = "test-key-" + provider
    spec = with_model(provider)
    calls = []

    def respond(request):
        assert str(request.url) == endpoint
        assert request.headers["authorization"] == "Bearer " + key
        body = json.loads(request.content)
        assert body["model"] == "drawing-model"
        if provider == "deepseek":
            assert body["thinking"] == {"type": "disabled"}
        if len(calls) == 2:
            return httpx.Response(401, json={"error": {"message": "Invalid key " + key}})
        calls.append(body)
        if len(calls) == 1:
            assert body["messages"][0]["role"] == "system"
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"id": "ref", "type": "function",
                 "function": {"name": "lookup", "arguments": '{"query":"hours"}'}},
            ]}
            reason = "tool_calls"
        else:
            assert body["messages"][-1]["role"] == "tool"
            assert "09:00" in body["messages"][-1]["content"]
            message = {"role": "assistant", "content": "Open at 09:00"}
            reason = "stop"
        return httpx.Response(200, json={
            "id": f"chatcmpl-test-{len(calls)}", "created": 1, "object": "chat.completion",
            "model": body["model"], "choices": [{"index": 0, "message": message,
                                                   "finish_reason": reason}],
        })

    def client(**kwargs):
        return Client(**kwargs, http_client=sync, http_async_client=async_client)

    transport = httpx.MockTransport(respond)
    env = {PROVIDERS[provider][1]: key, "AGENT_MODEL": "different-default"}
    with (patch.dict(os.environ, env, clear=True), patch(target, client),
          patch("socket.socket.connect", side_effect=AssertionError("Unexpected network access")),
          httpx.Client(transport=transport) as sync):
        async with httpx.AsyncClient(transport=transport) as async_client:
            result = await run("start", provider, question="Hours?", data_dir=directory, spec=spec)
            assert result["status"] == "waiting" and result["text"] == "Open at 09:00"
            try:
                await run("start", provider + "-fail", question="Hi", data_dir=directory, spec=spec)
            except RuntimeError as err:
                assert "401" in str(err) and key not in str(err)
            else:
                raise AssertionError("Expected HTTP 401")
            for thread in (provider, provider + "-fail"):
                assert key.encode() not in (directory / thread / "state.db").read_bytes()
    print("Verified flow adapter", provider, "using mocked HTTP")


def verify(root):
    directory = generate(root)
    subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", "-v"],
                   cwd=directory, check=True, timeout=120)

    def cli(action, *args):
        return invoke(sys.executable, "-B", "-m", "agent", action, "--thread-id", "t1",
                      *args, cwd=directory)

    first = cli("start", "--question", "Когда работает магазин?")
    assert first["status"] == "waiting" and first == cli("status") and "09:00" in first["text"]
    assert cli("resume", "--interrupt-id", first["interrupt_id"], "--revision", str(first["revision"]),
               "--decision", "approve") == {"status": "completed", "text": first["text"]}
    sys.path.insert(0, str(directory))
    asyncio.run(reducer_test())
    if importlib.util.find_spec("langchain_ollama"):
        asyncio.run(chat_test(root / "test-state"))
    for provider in ("deepseek", "openai"):
        if importlib.util.find_spec("langchain_" + provider):
            asyncio.run(provider_test(root / "test-state", provider))
    report = invoke(BINARY, "check", "--project", root, "--name", directory.name, cwd=root)
    assert report["changed_files"] == [] and report["issues"] == []
    print("Verified flow generation and SQLite approval across processes")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        verify(Path(work))
