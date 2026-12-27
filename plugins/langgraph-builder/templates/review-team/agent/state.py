from typing import Annotated, TypedDict

ROLES = ("facts", "policy")


def merge_reviews(left: dict[str, str], right: dict[str, str]) -> dict[str, str]:
    for key in left.keys() & right.keys():
        if left[key] != right[key]:
            raise ValueError(f"Conflicting reviews for {key}")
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
