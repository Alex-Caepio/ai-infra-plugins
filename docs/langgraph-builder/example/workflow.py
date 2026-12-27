"""Исполняемый образец шаблона review-team. Все вызовы модели локальные."""

import json
from pathlib import Path
from typing import Annotated, TypedDict

from langgraph.errors import NodeTimeoutError
from langgraph.graph import END, START, StateGraph
from langgraph.types import RetryPolicy, TimeoutPolicy, interrupt

SPEC = json.loads((Path(__file__).parents[1] / "support-reply.json").read_text("utf-8"))
ROLES = ("facts", "policy")


def merge_reviews(left: dict[str, str], right: dict[str, str]) -> dict[str, str]:
    for key in left.keys() & right.keys():
        if left[key] != right[key]:
            raise ValueError(f"Противоречивые проверки для {key}")
    return left | right


class Ticket(TypedDict):
    ticket_id: str
    question: str


class Draft(TypedDict):
    revision: int
    text: str


class Feedback(TypedDict):
    reviews: Annotated[dict[str, str], merge_reviews]


class ReviewState(Draft, Feedback):
    note: str


class State(Ticket, Draft, Feedback):
    feedback: list[str]
    status: str


class DemoModel:
    async def draft(self, goal, question, feedback):
        if feedback:
            return "Уточните номер заказа, пожалуйста. Проверю срок возврата."
        return "Проверю срок возврата."

    async def review(self, role, text):
        if role == "facts" and "завтра" in text:
            return "Уберите неподтверждённый срок."
        if role == "policy" and "номер заказа" not in text:
            return "Сначала запросите номер заказа."
        return ""


def reviewer(role, model, limits):
    async def check(state: Draft):
        note = await model.review(role, state["text"])
        if not isinstance(note, str):
            raise ValueError(f"Некорректный результат проверки {role}")
        return {"note": note}

    def report(state: ReviewState):
        return {"reviews": {f"{state['revision']}:{role}": state["note"]}}

    child = StateGraph(ReviewState, input_schema=Draft, output_schema=Feedback)
    child.add_node("check", check, **limits)
    child.add_node("report", report)
    child.add_edge(START, "check")
    child.add_edge("check", "report")
    child.add_edge("report", END)
    return child.compile(name=role)


def build_graph(saver, model, publish, spec=SPEC):
    limits = dict(
        retry_policy=RetryPolicy(
            max_attempts=spec["max_attempts"],
            retry_on=(ConnectionError, NodeTimeoutError),
        ),
        timeout=TimeoutPolicy(run_timeout=spec["timeout_seconds"]),
    )

    async def draft(state: State):
        text = await model.draft(spec["goal"], state["question"], state.get("feedback", []))
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Нужен непустой текст черновика")
        return {"revision": state.get("revision", 0) + 1, "text": text, "status": "checking"}

    def judge(state: State):
        rev = state["revision"]
        notes = [state["reviews"][f"{rev}:{role}"] for role in ROLES]
        status = "ready"
        if any(notes):
            status = "revise" if rev < spec["max_rounds"] else "exhausted"
        return {"status": status, "feedback": [note for note in notes if note]}

    def approval(state: State):
        decision = interrupt({k: state[k] for k in ("ticket_id", "revision", "text")})
        if decision not in ("approve", "reject"):
            raise ValueError("Ожидается approve или reject")
        return {"status": "approved" if decision == "approve" else "rejected"}

    async def deliver(state: State):
        key = f"reply:{state['ticket_id']}:{state['revision']}"
        await publish(key, state["text"])
        return {"status": "published"}

    graph = StateGraph(State, input_schema=Ticket)
    graph.add_node("draft", draft, **limits)
    graph.add_node("judge", judge)
    graph.add_node("approval", approval)
    graph.add_node("deliver", deliver)
    graph.add_edge(START, "draft")
    for role in ROLES:
        graph.add_node(role, reviewer(role, model, limits))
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
