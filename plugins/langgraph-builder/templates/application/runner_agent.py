from langchain_core.messages import ToolMessage

from .agent import build_agent


def run(question: str) -> dict:
    if not isinstance(question, str) or not question.strip() or len(question) > 10000:
        raise ValueError("Expected a non-empty question up to 10000 characters")
    agent = build_agent()
    result = agent.invoke(
        {"messages": [{"role": "user", "content": question}]},
        config={"recursion_limit": 16},
    )
    messages = result["messages"]
    return {
        "question": question,
        "answer": str(messages[-1].content),
        "tools": [message.name for message in messages if isinstance(message, ToolMessage)],
    }
