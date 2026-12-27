"""Exercise a generated project's provider client without a network or a real key."""

import asyncio
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

import httpx

sys.path.insert(0, str(Path.cwd()))
from agent.runtime import SPEC, run
from agent.model import chat_model, provider_settings


def update_from_plugin(config, action, values):
    module = Path(__file__).resolve().parents[3] / "deepseek/module-ui/provider.mjs"
    script = """
        import {readFileSync} from 'node:fs'
        const {updateProvider} = await import(process.argv[1])
        const result = await updateProvider(process.argv[2], process.argv[3],
                                          JSON.parse(readFileSync(0, 'utf8')))
        if (result.error) throw new Error(result.error)
        console.log(JSON.stringify(result))
    """
    result = subprocess.check_output(
        ["node", "--input-type=module", "-e", script, module.as_uri(), Path.cwd().parents[1], action],
        input=json.dumps(values),
        text=True, env={**os.environ, "XDG_CONFIG_HOME": config}, timeout=15,
    )
    assert "api_key" not in values or values["api_key"] not in result


def save_from_plugin(config, provider, key, model):
    values = {"model_id": model, "api_key": key}
    if provider != "default-deepseek":
        values["name"] = SPEC["name"]
    update_from_plugin(config, "save-" + provider, values)
    files = (Path(config) / "ai-infra-langgraph").glob("*.json")
    file, = [file for file in files if json.loads(file.read_text())["api_key"] == key]
    assert file.stat().st_mode & 0o777 == 0o600
    return file


def check_shared_settings(directory, env, override, model, key, shared, common):
    def rejected():
        try:
            provider_settings("deepseek")
        except ValueError as exc:
            assert common not in str(exc) and key not in str(exc)
        else:
            raise AssertionError("Unexpected fallback or unsafe DeepSeek settings accepted")

    with patch.dict(os.environ, env, clear=True):
        assert provider_settings("deepseek") == (model, key)
        alternate_agent = Path(directory) / "other" / "agents" / SPEC["name"] / "agent" / "model.py"
        with patch("agent.model.__file__", str(alternate_agent)):
            assert provider_settings("deepseek") == ("deepseek-flash", common)
            with patch.dict(os.environ, AGENT_MODEL="deepseek-v4-pro"):
                assert provider_settings("deepseek") == ("deepseek-v4-pro", common)
                with patch("langchain_deepseek.ChatDeepSeek") as client:
                    chat_model("deepseek", model_id="deepseek-flash")
                    assert client.call_args.kwargs["model"] == "deepseek-flash"
                    assert client.call_args.kwargs["api_key"] == common

        # A broken override must never silently select another billing account.
        original = override.read_bytes()
        override.write_text("invalid json " + key)
        rejected()
        override.unlink()
        override.symlink_to(shared)
        rejected()
        override.unlink()
        override.write_bytes(original)
        override.chmod(0o600)
        shared.chmod(0o644)
        assert provider_settings("deepseek") == (model, key)

    update_from_plugin(directory, "remove-deepseek", {"name": SPEC["name"]})
    with patch.dict(os.environ, env, clear=True):
        rejected()
        shared.chmod(0o600)
        shared.parent.chmod(0o755)
        rejected()
        shared.parent.chmod(0o700)
        assert provider_settings("deepseek") == ("deepseek-flash", common)
    update_from_plugin(directory, "remove-default-deepseek", {"confirmed": True})
    with patch.dict(os.environ, env, clear=True):
        rejected()


async def verify(directory, provider):
    if provider == "deepseek":
        from langchain_deepseek import ChatDeepSeek as Client
        target = "langchain_deepseek.ChatDeepSeek"
        endpoint = "https://api.deepseek.com/chat/completions"
        model, other = "deepseek-v4-pro", "openai"
    else:
        from langchain_openai import ChatOpenAI as Client
        target = "langchain_openai.ChatOpenAI"
        endpoint = "https://api.openai.com/v1/chat/completions"
        model, other = "gpt-4.1-mini", "deepseek"

    key = "sk-test-offline-" + provider
    decoy = "sk-test-offline-" + other
    env = {"XDG_CONFIG_HOME": directory, "OPENAI_BASE_URL": "https://example.invalid/v1",
           "DEEPSEEK_API_BASE": "https://example.invalid", other.upper() + "_API_KEY": decoy,
           "AGENT_FACTS": "Open at 09:00", "AGENT_POLICY": "Give the time"}
    save_from_plugin(directory, other, decoy, "gpt-4.1-mini" if other == "openai" else "deepseek-flash")
    common = "sk-test-offline-default-deepseek"
    if provider == "openai":
        save_from_plugin(directory, "default-deepseek", common, "deepseek-flash")
    with patch.dict(os.environ, env, clear=True):
        try:
            provider_settings(provider)
        except ValueError as exc:
            assert provider.upper() + "_API_KEY" in str(exc)
        else:
            raise AssertionError("Used the wrong provider's key")
    if provider == "deepseek":
        shared = save_from_plugin(directory, "default-deepseek", common, "deepseek-flash")
        assert shared.name == "default.deepseek.json"
    settings = save_from_plugin(directory, provider, key, model)
    calls = []
    deny = False

    def respond(request):
        assert str(request.url) == endpoint
        assert decoy not in str(request.headers) and decoy.encode() not in request.content
        assert request.headers["authorization"] == "Bearer " + key
        assert key.encode() not in request.content
        if deny:
            return httpx.Response(401, json={"error": {"message": "Invalid key " + key}})
        body = json.loads(request.content)
        assert body["model"] == model
        if provider == "deepseek":
            assert body["thinking"] == {"type": "disabled"}
            if body.get("response_format"):
                assert body["response_format"] == {"type": "json_object"}
                assert "json" in body["messages"][0]["content"].lower()
        calls.append(body)
        message = {"role": "assistant", "content": "Open at 09:00"}
        reason = "stop"
        if body.get("response_format"):
            message["content"] = json.dumps({"decision": "pass", "reason": "Matches the guide."})
        elif body.get("tools") and body["messages"][-1]["role"] != "tool":
            message["content"] = None
            message["tool_calls"] = [{"id": "call_lookup", "type": "function", "function": {
                "name": "lookup", "arguments": json.dumps({"query": "hours"}),
            }}]
            reason = "tool_calls"
        return httpx.Response(200, json={
            "id": f"chatcmpl-test-{len(calls)}", "created": 1, "object": "chat.completion",
            "model": body["model"],
            "choices": [{"index": 0, "message": message, "finish_reason": reason}],
        })

    def client(**kwargs):
        return Client(**kwargs, http_client=sync, http_async_client=async_client)

    transport = httpx.MockTransport(respond)
    with (patch.dict(os.environ, env, clear=True), patch(target, client),
          patch("socket.socket.connect", side_effect=AssertionError("Unexpected network access")),
          httpx.Client(transport=transport) as sync):
        with patch.dict(os.environ, {provider.upper() + "_API_KEY": "env-test", "AGENT_MODEL": "other"}):
            assert provider_settings(provider) == ("other", "env-test")
        settings.chmod(0o644)
        try:
            provider_settings(provider)
        except ValueError as exc:
            assert key not in str(exc)
        else:
            raise AssertionError("Insecure provider settings accepted")
        settings.chmod(0o600)
        async with httpx.AsyncClient(transport=transport) as async_client:
            result = await run("start", provider, data_dir=directory, question="Hours?",
                               spec={**SPEC, "model": provider})
            deny = True
            try:
                await run("start", "unauthorized", data_dir=directory, question="Hours?",
                          spec={**SPEC, "model": provider})
            except RuntimeError as error:
                assert "401" in str(error) and key not in str(error)
            else:
                raise AssertionError("Expected HTTP 401")
            assert key.encode() not in Path(directory, "unauthorized", "state.db").read_bytes()

    assert key not in json.dumps(result)
    if provider == "deepseek":
        check_shared_settings(directory, env, settings, model, key, shared, common)
    checkpoint = Path(directory, provider, "state.db")
    assert key.encode() not in checkpoint.read_bytes()
    if SPEC["template"] == "review-team":
        assert result["status"] == "waiting" and result["revision"] == 1
        assert len(calls) == 3 and all(c.get("response_format") for c in calls[1:])
    else:
        assert result == {"status": "completed", "text": "Open at 09:00"}
        tool = calls[-1]["messages"][-1]
        assert len(calls) == 2 and tool["role"] == "tool" and tool["tool_call_id"] == "call_lookup"
        assert "09:00" in tool["content"]
    print("Verified", provider, "with test responses for", SPEC["template"])


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(verify(tmp, sys.argv[1]))
