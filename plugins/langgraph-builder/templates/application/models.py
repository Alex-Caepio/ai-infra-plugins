"""Model factory. Provider clients are created only when the app is invoked."""
import os

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult

from .config import DEFAULT_MODEL, DEFAULT_PROVIDER


class OfflineModel(BaseChatModel):
    """Deterministic local model, including one real tool call for agent tests."""

    use_tools: bool = False

    @property
    def _llm_type(self) -> str:
        return "local-offline"

    def bind_tools(self, tools, *, tool_choice=None, **kwargs):
        return self.model_copy(update={"use_tools": bool(tools)})

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        index = max(
            (i for i, message in enumerate(messages) if isinstance(message, HumanMessage)),
            default=-1,
        )
        question = str(messages[index].content) if index >= 0 else ""
        results = [message for message in messages[index + 1:] if isinstance(message, ToolMessage)]
        if self.use_tools and not results:
            message = AIMessage(
                content="",
                tool_calls=[{
                    "name": "lookup_reference",
                    "args": {"query": question},
                    "id": "local-reference",
                    "type": "tool_call",
                }],
            )
        else:
            answer = "Offline: " + question
            if results:
                answer += " | " + str(results[-1].content)
            message = AIMessage(content=answer)
        return ChatResult(generations=[ChatGeneration(message=message)])


def make_model():
    provider = os.getenv("APP_PROVIDER", DEFAULT_PROVIDER)
    selected_default = DEFAULT_MODEL if provider == DEFAULT_PROVIDER else None
    if provider == "fake":
        return OfflineModel()
    if provider == "deepseek":
        from langchain_deepseek import ChatDeepSeek

        if not os.getenv("DEEPSEEK_API_KEY"):
            raise RuntimeError("Set DEEPSEEK_API_KEY in the process environment")
        model = os.getenv("APP_MODEL") or selected_default or "deepseek-flash"
        return ChatDeepSeek(model=model, timeout=30, max_retries=2)
    if provider == "openai":
        from langchain_openai import ChatOpenAI

        if not os.getenv("OPENAI_API_KEY"):
            raise RuntimeError("Set OPENAI_API_KEY in the process environment")
        model = os.getenv("APP_MODEL") or selected_default or "gpt-4.1-mini"
        return ChatOpenAI(model=model, timeout=30, max_retries=2)
    raise ValueError("APP_PROVIDER must be fake, deepseek or openai")
