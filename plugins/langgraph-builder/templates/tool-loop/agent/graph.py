from functools import partial

from langgraph.graph import END, START, StateGraph
from langgraph.prebuilt import ToolNode

from .model import limits
from .nodes import answer
from .state import Request, State
from .tools import TOOLS

TEMPLATE = "tool-loop"


def build_graph(saver, spec, directory, get_model, *, receiver=None):
    tools = ToolNode(list(TOOLS.values()), handle_tool_errors=False)

    async def call_tools(state: State):
        return await tools.ainvoke(state)

    graph = StateGraph(State, input_schema=Request)
    graph.add_node("model", partial(answer, spec=spec, get_model=get_model), **limits(spec))
    graph.add_node("tools", call_tools, **limits(spec))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", lambda s: s["status"], {
        "completed": END, "exhausted": END, "tools": "tools",
    })
    graph.add_edge("tools", "model")
    return graph.compile(checkpointer=saver)
