from typing import Annotated, TypedDict

from langchain_core.messages import AnyMessage
from langgraph.graph.message import add_messages


class Request(TypedDict):
    ticket_id: str
    question: str


class State(Request):
    messages: Annotated[list[AnyMessage], add_messages]
    rounds: int
    status: str
    text: str
