"""Bounded internal StateGraphs. The outer node owns the checkpoint and timeout."""
import asyncio
from contextvars import Context
from typing import Annotated, TypedDict

from langgraph.graph import END, START, StateGraph


def merge_branches(left, right):
    """The reducer merges branch IDs. Completion order never selects the answer."""
    if left.keys() & right.keys():
        raise ValueError("Duplicate parallel branch")
    return left | right


class Work(TypedDict, total=False):
    text: str
    rounds: int
    branches: Annotated[dict[str, str], merge_branches]


async def run_group(kind, config, text, invoke):
    graph = StateGraph(Work)
    first = config["instructions"]
    if kind == "loop":
        async def iteration(state):
            number = state.get("rounds", 0) + 1
            reply = await invoke(state["text"], first, f"Итерация {number}")
            return {"text": reply, "rounds": number}

        def again(state):
            done = (state["rounds"] >= config["iterations"]
                    or config["until"].casefold() in state["text"].casefold())
            return "stop" if done else "continue"

        graph.add_node("iterate", iteration)
        graph.add_edge(START, "iterate")
        graph.add_conditional_edges("iterate", again, {"stop": END, "continue": "iterate"})
    elif kind == "subgraph":
        async def author(state):
            return {"text": await invoke(state["text"], first, "Шаг 1")}

        async def editor(state):
            return {"text": await invoke(state["text"], config["second_instructions"], "Шаг 2")}

        graph.add_sequence([("author", author), ("editor", editor)])
        graph.add_edge(START, "author")
        graph.add_edge("editor", END)
    elif kind == "parallel":
        async def branch_one(state):
            result = await invoke(state["text"], first, "Ветка 1")
            return {"branches": {"first": result}}

        async def branch_two(state):
            result = await invoke(state["text"], config["second_instructions"], "Ветка 2")
            return {"branches": {"last": result}}

        def combine(state):
            answers = state["branches"]
            mode = config["merge"]
            if mode == "join":
                return {"text": answers["first"] + "\n\n" + answers["last"]}
            return {"text": answers[mode]}

        graph.add_node("one", branch_one)
        graph.add_node("two", branch_two)
        graph.add_node("combine", combine)
        graph.add_edge(START, "one")
        graph.add_edge(START, "two")
        graph.add_edge(["one", "two"], "combine")
        graph.add_edge("combine", END)
    else:
        raise ValueError("Unknown group kind")

    invocation = graph.compile(checkpointer=False).ainvoke({"text": text})
    return (await asyncio.create_task(invocation, context=Context()))["text"]
