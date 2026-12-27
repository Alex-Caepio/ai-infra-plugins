"""Offline routing example for the Workbench history and branch comparison."""
import operator
from typing import Annotated, TypedDict

from langgraph.graph import END, START, StateGraph


class State(TypedDict, total=False):
    question: str
    priority: str
    history: Annotated[list[str], operator.add]
    answer: str


def classify(state: State):
    priority = "high" if "срочно" in state["question"].lower() else "normal"
    return {"priority": priority, "history": ["classify"]}


def route(state: State):
    return state["priority"]


def standard(state: State):
    return {"answer": "Заявка в общей очереди", "history": ["standard"]}


def escalate(state: State):
    return {"answer": "Заявка для дежурного специалиста", "history": ["escalate"]}


builder = StateGraph(State)
builder.add_node("classify", classify)
builder.add_node("standard", standard)
builder.add_node("escalate", escalate)
builder.add_edge(START, "classify")
builder.add_conditional_edges("classify", route, {"normal": "standard", "high": "escalate"})
builder.add_edge("standard", END)
builder.add_edge("escalate", END)
graph = builder.compile()
