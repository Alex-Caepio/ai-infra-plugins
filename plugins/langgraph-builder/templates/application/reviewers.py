"""Two independent read-only reviewers update a shared reducer-backed field."""
from .state import State


def facts(state: State):
    return {"reviews": ["facts: checked " + state["text"]]}


def policy(state: State):
    return {"reviews": ["policy: reviewed " + state["text"]]}


def summarize(state: State):
    notes = sorted(state.get("reviews", []))
    return {"text": state["text"] + " | " + " | ".join(notes)}
