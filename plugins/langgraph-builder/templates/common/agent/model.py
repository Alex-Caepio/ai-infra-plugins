"""Keep clients and environment configuration outside the persisted state."""
import hashlib
import json
import os
from pathlib import Path
import stat
import sys

from httpx import TransportError
from langgraph.errors import NodeTimeoutError
from langgraph.types import RetryPolicy, TimeoutPolicy


# Keep the original OpenAI filename. Keys for different providers must never
# be interchangeable, even when both use the same SDK and agent directory.
PROVIDERS = {
    "openai": ("OpenAI", "OPENAI_API_KEY", "gpt-4.1-mini", ".json"),
    "deepseek": ("DeepSeek", "DEEPSEEK_API_KEY", "deepseek-flash", ".deepseek.json"),
}


def provider_settings(provider):
    # A worker's environment takes priority over all saved settings.
    label, variable, default_model, suffix = PROVIDERS[provider]
    key = os.getenv(variable)
    model = os.getenv("AGENT_MODEL")
    if key:
        return model or default_model, key
    root = Path(__file__).resolve().parents[1]
    config = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
    directory = config / "ai-infra-langgraph"
    name = hashlib.sha256(str(root).encode()).hexdigest() + suffix
    message = f"Save your {label} API key in LangGraph Builder or set {variable}"
    try:
        info = directory.lstat()
        if (not config.is_absolute() or not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError

        def private_file(path, flags):
            flags |= os.O_NOFOLLOW | os.O_NONBLOCK
            try:
                return os.open(path, flags)
            except FileNotFoundError:
                # Only a missing override selects the shared key. Permission,
                # symlink or format errors must never switch billing accounts.
                if provider != "deepseek":
                    raise
                return os.open(directory / "default.deepseek.json", flags)

        with open(directory / name, encoding="utf-8", opener=private_file) as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_size > 16384):
                raise ValueError
            data = json.load(file)
        key = data["api_key"]
        if provider == "deepseek" and (
            data["model_id"] not in ("deepseek-flash", "deepseek-v4-pro")
            or not isinstance(key, str) or len(key) > 4096
        ):
            raise ValueError
        model = model or data["model_id"]
        if (not isinstance(key, str) or not key or not key.isascii() or not key.isprintable()
                or " " in key or not isinstance(model, str) or not model.strip()):
            raise ValueError
        return model, key
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        raise ValueError(message) from None


def deepseek_model(model_id, api_key, *, streaming=False):
    try:
        from langchain_deepseek import ChatDeepSeek
    except ImportError as exc:
        raise ValueError("Install DeepSeek support with pip install -e '.[deepseek]'") from exc
    # Tool loops replay previous messages. Non-thinking mode keeps the
    # reasoning trace out of both the request history and checkpoints.
    return ChatDeepSeek(
        model=model_id, api_key=api_key, base_url="https://api.deepseek.com",
        use_responses_api=False, max_retries=0, streaming=streaming,
        extra_body={"thinking": {"type": "disabled"}},
    )


def chat_model(provider, *, model_id=None):
    if provider == "deepseek":
        name, key = provider_settings(provider)
        return deepseek_model(model_id or name, key)
    if provider == "openai":
        name, key = provider_settings(provider)
        try:
            from langchain_openai import ChatOpenAI
        except ImportError as exc:
            raise ValueError("Install OpenAI support with pip install -e '.[openai]'") from exc
        return ChatOpenAI(
            model=model_id or name, api_key=key, base_url="https://api.openai.com/v1",
            use_responses_api=False, max_retries=0,
        )
    name = model_id or os.getenv("AGENT_MODEL")
    if not name:
        raise ValueError("Set AGENT_MODEL to an installed Ollama model tag")
    try:
        from langchain_ollama import ChatOllama
    except ImportError as exc:
        raise ValueError("Install chat support with pip install -e '.[chat]'") from exc
    return ChatOllama(
        model=name,
        base_url=os.getenv("AGENT_OLLAMA_URL", "http://127.0.0.1:11434"),
        temperature=0,
    )


async def invoke_chat(client, messages, **options):
    try:
        return await client.ainvoke(messages, **options)
    except Exception as exc:
        # Provider errors can quote an invalid key. Never checkpoint the
        # response body or propagate it to CLI output.
        sdk = sys.modules.get("openai")
        if sdk is None or not isinstance(exc, sdk.OpenAIError):
            raise
        if isinstance(exc, sdk.APIConnectionError):
            raise ConnectionError("Model provider connection failed") from None
        code = getattr(exc, "status_code", None)
        error = RuntimeError(f"Model request failed (HTTP {code})" if code else "Model request failed")
        error.status_code = code
        raise error from None


def transient(exc):
    if isinstance(exc, (ConnectionError, TimeoutError, TransportError, NodeTimeoutError)):
        return True
    code = getattr(exc, "status_code", None)
    return isinstance(code, int) and (code == 429 or 500 <= code < 600)


def limits(spec):
    return {
        "retry_policy": RetryPolicy(max_attempts=spec["max_attempts"], retry_on=transient),
        "timeout": TimeoutPolicy(run_timeout=spec["timeout_seconds"]),
    }
