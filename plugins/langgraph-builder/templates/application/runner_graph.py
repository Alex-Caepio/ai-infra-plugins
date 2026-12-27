"""The application contract is shared by the CLI and the optional HTTP API."""
from .graph import graph


def run(question: str) -> dict:
    if not isinstance(question, str) or not question.strip() or len(question) > 10000:
        raise ValueError("Expected a non-empty question up to 10000 characters")
    state = graph.invoke({"question": question}, config={"recursion_limit": 40})
    return {"question": question, "answer": state.get("text", question), "state": state}
