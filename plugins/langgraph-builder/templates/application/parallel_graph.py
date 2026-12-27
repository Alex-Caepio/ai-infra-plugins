from langgraph.graph import END, START, StateGraph

from .nodes import model_answer, normalize
from .reviewers import facts, policy, summarize
from .state import State


def build_graph():
    builder = StateGraph(State)
    builder.add_node("prepare", normalize)
    builder.add_node("draft", model_answer)
    builder.add_node("facts", facts)
    builder.add_node("policy", policy)
    builder.add_node("summarize", summarize)
    builder.add_edge(START, "prepare")
    builder.add_edge("prepare", "draft")
    builder.add_edge("draft", "facts")
    builder.add_edge("draft", "policy")
    builder.add_edge(["facts", "policy"], "summarize")
    builder.add_edge("summarize", END)
    return builder.compile()


graph = build_graph()
