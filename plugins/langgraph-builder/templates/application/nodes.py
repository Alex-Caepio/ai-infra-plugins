"""State updates are returned explicitly; each handler can be edited in Python."""
from .chains import answer_question
from .state import State
from .tools import lookup_reference


def current_text(state: State) -> str:
    return state.get("text", state["question"])


def normalize(state: State):
    return {"text": current_text(state).strip()}


def model_answer(state: State):
    return {"text": answer_question(current_text(state))}


def lookup(state: State):
    reference = lookup_reference.invoke({"query": current_text(state)})
    return {"reference": reference, "text": reference}


def format_output(state: State):
    return {"text": current_text(state).strip()}


def passthrough(state: State):
    return {"text": current_text(state)}
