from langchain_core.messages import AIMessage, SystemMessage, ToolMessage

from .model import PROVIDERS, chat_model, invoke_chat
from .tools import TOOLS


class FakeModel:
    async def answer(self, goal, messages, allow_tools):
        last = messages[-1]
        if isinstance(last, ToolMessage):
            return AIMessage(content=last.text)
        if allow_tools:
            return AIMessage(content="", tool_calls=[
                {"id": "lookup-1", "name": "lookup", "args": {"query": last.text[:256]}},
            ])
        return AIMessage(content="Local answer: " + last.text)


class ChatModel:
    def __init__(self, client):
        self.client = client
        self.with_tools = client.bind_tools(list(TOOLS.values()))

    async def answer(self, goal, messages, allow_tools):
        model = self.with_tools if allow_tools else self.client
        return await invoke_chat(model, [SystemMessage(content=goal), *messages])


def load_model(spec):
    if spec["model"] == "fake":
        return FakeModel()
    if spec["model"] == "chat" or spec["model"] in PROVIDERS:
        return ChatModel(chat_model(spec["model"]))
    raise ValueError("Expected model fake, chat, openai or deepseek")
