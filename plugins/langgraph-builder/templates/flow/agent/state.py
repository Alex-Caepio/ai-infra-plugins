"""The visit budget survives checkpoints even when tracing is disabled."""
from operator import add, or_
from typing import Annotated, TypedDict

from langchain_core.messages import AnyMessage
from langgraph.graph.message import add_messages


class Request(TypedDict):
    ticket_id: str
    question: str


class State(Request, total=False):
    text: str
    revision: int
    visits: dict[str, int]
    iteration: int  # Current visit, supplied to the callback for this step.
    fork: str  # Supplied only to a parallel branch callback.
    branch: str
    branch_path: list[str]  # Outermost branch first, current branch last.
    branches: dict[str, str]  # Ordered results from the last join.
    branch_states: dict[str, dict]
    review: dict | None
    last_resume_id: str
    route: str
    status: str
    reason: str
    trace: Annotated[list[dict], add]
