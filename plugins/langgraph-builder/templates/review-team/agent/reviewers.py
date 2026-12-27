from langgraph.graph import END, START, StateGraph

from .model import limits
from .state import Draft, Feedback, ReviewState


def reviewer(role, spec, get_model):
    async def check(state: Draft):
        note = await get_model().review(role, state["text"])
        if not isinstance(note, str):
            raise ValueError(f"Missing review from {role}")
        return {"note": note}

    def report(state: ReviewState):
        return {"reviews": {f"{state['revision']}:{role}": state["note"]}}

    child = StateGraph(ReviewState, input_schema=Draft, output_schema=Feedback)
    child.add_node("check", check, **limits(spec))
    child.add_node("report", report)
    child.add_edge(START, "check")
    child.add_edge("check", "report")
    child.add_edge("report", END)
    return child.compile(name=role)
