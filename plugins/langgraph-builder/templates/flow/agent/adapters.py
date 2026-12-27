"""Keep clients and provider credentials out of graph state."""
import re

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from .model import PROVIDERS, chat_model
from .tools import HOURS, RETURNS


class FakeModel(BaseChatModel):
    """Deterministic model. Real LangChain performs all dispatch and tool calls."""

    @property
    def _llm_type(self):
        return "offline-flow"

    def bind_tools(self, tools, **kwargs):
        return self.bind(available=[t.name for t in tools])

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        last = messages[-1]
        text = last.text
        available = kwargs.get("available", ())
        addition = re.search(r"(?<!\d)(\d{1,8})\s*\+\s*(\d{1,8})(?!\d)", text)
        if isinstance(last, ToolMessage):
            answer = AIMessage(content=text)
        elif "lookup" in available and (HOURS.search(text) or RETURNS.search(text)):
            query = "hours" if HOURS.search(text) else "returns"
            answer = AIMessage(content="", tool_calls=[
                {"id": "ref-1", "name": "lookup", "args": {"query": query}},
            ])
        elif "calculator" in available and addition:
            a, b = map(int, addition.groups())
            answer = AIMessage(content="", tool_calls=[
                {"id": "sum-1", "name": "calculator", "args": {"a": a, "b": b}},
            ])
        else:
            answer = AIMessage(content="Демонстрационный ответ на «" + text + "»")
        return ChatResult(generations=[ChatGeneration(message=answer)])


def load_model(spec):
    clients = {}
    for node in spec["nodes"]:
        if node["kind"] != "model":
            continue
        config = node["config"]
        provider = config["provider"]
        if provider == "fake":
            client = FakeModel()
        elif provider == "chat" or provider in PROVIDERS:
            client = chat_model(provider, model_id=config["model"])
        else:
            raise ValueError("Unsupported model provider")
        clients[node["id"]] = client
    return clients
