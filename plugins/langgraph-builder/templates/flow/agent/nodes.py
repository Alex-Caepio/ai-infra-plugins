"""Small, trusted operations selected by the flow document."""
import asyncio
from contextvars import Context
import re

from langchain.agents import create_agent
from langchain.agents.middleware import AgentMiddleware, ModelCallLimitMiddleware
from langchain.agents.middleware.model_call_limit import ModelCallLimitExceededError
from langchain_core.messages import HumanMessage

from .adapters import FakeModel
from .groups import run_group
from .model import invoke_chat, transient
from .state import State
from .tools import TOOLS

MAX_TEXT = 65536
FIELD = re.compile(r"\{(question|text)\}")


def render(template, state):
    # Bound expansion before allocating it. A repeated {text} can grow rapidly.
    size = len(template)
    for match in FIELD.finditer(template):
        size += len(state[match[1]]) - len(match[0])
    if size > MAX_TEXT:
        raise ValueError("Prompt exceeds output limit")
    return FIELD.sub(lambda match: state[match[1]], template)


def preview(text, limit):
    return {"text": text[:limit], **({"truncated": True} if len(text) > limit else {})}


class ToolPolicy(AgentMiddleware):
    """Check replies before dispatch and report public output to the editor."""

    def __init__(self, model_id, tools, calls, stream):
        self.model_id = model_id
        self.tools_by_name = tools
        self.calls = calls
        self.stream = stream

    def record(self, kind, key, text):
        if self.stream:
            text = self.stream.mask(text)
            self.stream.call("call_end", kind, key, text=text)
        if self.calls is not None:
            self.calls.append({"kind": kind, "id": key, **preview(text, 128)})

    async def aafter_model(self, state, runtime):
        reply = state["messages"][-1]
        requested = reply.tool_calls
        if reply.invalid_tool_calls or len(requested) > 2:
            raise ValueError("Invalid or excessive tool requests")
        seen = set()
        for call in requested:
            name, ident = call["name"], call["id"]
            if name not in self.tools_by_name or not ident or ident in seen:
                raise ValueError("Unexpected tool name or call ID")
            seen.add(ident)
        text = reply.text or ", ".join(call["name"] for call in requested)
        self.record("model", self.model_id, text)

    async def awrap_tool_call(self, request, handler):
        key = self.tools_by_name[request.tool_call["name"]]
        if self.stream:
            self.stream.call("call_start", "tool", key)
        result = await handler(request)
        self.record("tool", key, result.text)
        return result


async def answer(text, config, model, model_id, tools, calls, stream=None):
    # A new subgraph per invocation isolates message histories and call budgets.
    # Only the outer graph checkpoints the final text or a pending review.
    agent = create_agent(
        model=model,
        system_prompt=config["instructions"],
        tools=[TOOLS[name] for name in tools],
        middleware=[
            ModelCallLimitMiddleware(run_limit=config["max_rounds"], exit_behavior="error"),
            ToolPolicy(model_id, tools, calls, stream),
        ],
        checkpointer=False,
    )
    # Keep the outer graph's sync durability, checkpoint namespace and pending
    # interrupts out of this stateless agent. Cancellation still propagates.
    settings = {"recursion_limit": 64}
    if stream:
        settings["callbacks"] = [stream]
    request = invoke_chat(agent, {"messages": [HumanMessage(content=text)]}, config=settings)
    try:
        result = await asyncio.create_task(request, context=Context())
    except ModelCallLimitExceededError:
        raise
    except Exception as exc:
        if not stream:
            raise
        # A checkpointer can retain task errors. Never give it a provider body.
        if transient(exc):
            raise ConnectionError("Temporary model failure") from None
        failure = RuntimeError("Model request failed")
        failure.status_code = getattr(exc, "status_code", None)
        raise failure from None
    reply = result["messages"][-1].text
    if not reply.strip() or "\x00" in reply or len(reply) > MAX_TEXT:
        raise ValueError("Invalid or oversized model reply")
    return stream.mask(reply) if stream else reply


async def execute(state: State, *, node, get_model, model_id, tools, lab, live=None):
    key, kind, config = node["id"], node["kind"], node["config"]
    update = {}
    tracing = lab or live is not None
    calls = [] if tracing else None
    out = "next"
    revision = state.get("revision", 0)

    def replace(text):
        if live:
            text = live.mask(text)
        if not text.strip() or "\x00" in text or len(text) > MAX_TEXT:
            raise ValueError("Invalid or oversized text")
        update.update(text=text, revision=revision + 1, review=None)

    if kind == "prompt":
        replace(render(config["template"], state))
    elif kind in ("agent", "loop", "parallel", "subgraph"):
        model = FakeModel() if lab else get_model()[model_id]
        text = state.get("text", state["question"])
        stages = {}

        async def invoke(value, instructions, stage=None):
            events = stages.setdefault(stage, []) if tracing and stage else calls
            stream = live.callbacks(key, model_id, stage) if live else None
            return await answer(value, {**config, "instructions": instructions},
                                model, model_id, tools, events, stream)

        try:
            if kind == "agent":
                replace(await invoke(text, config["instructions"]))
            else:
                replace(await run_group(kind, config, text, invoke))
        except ModelCallLimitExceededError:
            out = "exhausted"
            replace("Достигнут лимит вызовов модели.")
        if tracing:
            for stage in sorted(stages):
                calls.extend({**event, "stage": stage} for event in stages[stage])
    elif kind == "condition":
        value = state[config["field"]].casefold()
        operand = config["value"].casefold()
        match = (operand == value) if config["operator"] == "equals" else (operand in value)
        out = "yes" if match else "no"
    else:
        raise ValueError("Unsupported flow operation")

    update["route"] = out
    return update, out, calls
