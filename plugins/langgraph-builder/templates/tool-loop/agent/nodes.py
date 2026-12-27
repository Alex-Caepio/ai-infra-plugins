from langchain_core.messages import AIMessage, HumanMessage

from .state import State
from .tools import validate_calls


async def answer(state: State, *, spec, get_model):
    turn = state.get("rounds", 0) + 1
    allow_tools = turn < spec["max_rounds"]
    previous = state.get("messages", [])
    new = [] if previous else [HumanMessage(content=state["question"])]
    reply = await get_model().answer(spec["goal"], previous + new, allow_tools)
    if not isinstance(reply, AIMessage) or reply.invalid_tool_calls:
        raise ValueError("Expected a valid assistant message")
    if reply.tool_calls:
        if not allow_tools:
            return {"status": "exhausted", "rounds": turn}
        validate_calls(reply.tool_calls)
        status = "tools"
    elif reply.text.strip():
        status = "completed"
    else:
        raise ValueError("Empty assistant message")
    return {"messages": [*new, reply], "rounds": turn, "status": status, "text": reply.text}
