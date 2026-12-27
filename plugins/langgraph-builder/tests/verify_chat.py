"""Run from either generated project. Exercise ChatOllama without a model server."""

import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
from unittest.mock import patch

import httpx
from langchain_ollama import ChatOllama

sys.path.insert(0, str(Path.cwd()))
from agent.runtime import SPEC, run


async def verify(directory):
    calls = []

    def respond(request):
        assert request.url.path == "/api/chat"
        body = json.loads(request.content)
        assert body["model"] == "fixture"
        calls.append(body)
        message = {"role": "assistant", "content": "Open at 09:00"}
        if body.get("format"):
            message["content"] = json.dumps({"decision": "pass", "reason": "Matches the guide."})
        elif body.get("tools") and body["messages"][-1]["role"] != "tool":
            message["content"] = ""
            message["tool_calls"] = [{"function": {"name": "lookup", "arguments": {"query": "hours"}}}]
        return httpx.Response(200, json={"model": "fixture", "message": message, "done": True})

    # Inject the transport at the client constructor. Preserve the actual model
    # adapter, tool binding, message conversion and structured output parsing.
    def client(**kwargs):
        return ChatOllama(**kwargs, client_kwargs={"transport": httpx.MockTransport(respond)})

    env = {"AGENT_MODEL": "fixture", "AGENT_FACTS": "Open at 09:00", "AGENT_POLICY": "Give the time"}
    with patch.dict(os.environ, env, clear=True), patch("langchain_ollama.ChatOllama", client):
        result = await run("start", "chat", data_dir=directory, question="Hours?",
                           spec={**SPEC, "model": "chat"})
    if SPEC["template"] == "review-team":
        assert result["status"] == "waiting" and result["revision"] == 1
        assert len(calls) == 3 and all(c.get("format") for c in calls[1:])
    else:
        assert result == {"status": "completed", "text": "Open at 09:00"}
        assert len(calls) == 2 and calls[-1]["messages"][-1]["role"] == "tool"
        assert "09:00" in calls[-1]["messages"][-1]["content"]
    print("Verified ChatOllama with test responses for", SPEC["template"])


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(verify(tmp))
