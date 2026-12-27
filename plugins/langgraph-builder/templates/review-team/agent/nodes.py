import asyncio

from langgraph.types import interrupt

from .adapters import publish
from .state import ROLES, State


async def draft(state: State, *, spec, get_model):
    text = await get_model().draft(spec["goal"], state["question"], state.get("feedback", []))
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Empty draft")
    return {"revision": state.get("revision", 0) + 1, "text": text, "status": "checking"}


def judge(state: State, *, spec):
    rev = state["revision"]
    notes = [state["reviews"][f"{rev}:{role}"] for role in ROLES]
    status = "ready"
    if any(notes):
        status = "revise" if rev < spec["max_rounds"] else "exhausted"
    return {"status": status, "feedback": [note for note in notes if note]}


def approval(state: State):
    decision = interrupt({k: state[k] for k in ("ticket_id", "revision", "text")})
    if decision not in ("approve", "reject"):
        raise ValueError("Expected approve or reject")
    return {"status": "approved" if decision == "approve" else "rejected"}


async def deliver(state: State, *, directory, receiver=None):
    if state["status"] != "approved":
        raise ValueError("Missing approval")
    key = f"reply:{state['ticket_id']}:{state['revision']}"
    if receiver is None:
        await asyncio.to_thread(publish, directory, key, state["text"])
    else:
        await receiver(key, state["text"])
    return {"status": "published"}
