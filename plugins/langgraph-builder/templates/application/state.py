from operator import add
from typing import Annotated, TypedDict


class State(TypedDict, total=False):
    question: str
    text: str
    reference: str
    reviews: Annotated[list[str], add]
