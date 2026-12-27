from functools import partial

from langgraph.graph import END, START, StateGraph

from . import nodes
from .model import limits
from .reviewers import reviewer
from .state import ROLES, State, Ticket

TEMPLATE = "review-team"


def build_graph(saver, spec, directory, get_model, *, receiver=None):
    graph = StateGraph(State, input_schema=Ticket)
    graph.add_node("draft", partial(nodes.draft, spec=spec, get_model=get_model), **limits(spec))
    graph.add_node("judge", partial(nodes.judge, spec=spec))
    graph.add_node("approval", nodes.approval)
    graph.add_node("deliver", partial(nodes.deliver, directory=directory, receiver=receiver))
    graph.add_edge(START, "draft")
    for role in ROLES:
        graph.add_node(role, reviewer(role, spec, get_model))
        graph.add_edge("draft", role)
    graph.add_edge(list(ROLES), "judge")
    graph.add_conditional_edges("judge", lambda s: s["status"], {
        "revise": "draft", "ready": "approval", "exhausted": END,
    })
    graph.add_conditional_edges("approval", lambda s: s["status"], {
        "approved": "deliver", "rejected": END,
    })
    graph.add_edge("deliver", END)
    return graph.compile(checkpointer=saver)
