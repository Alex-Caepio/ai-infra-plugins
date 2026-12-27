"""Only register server-approved read-only tools in this module."""
from langchain_core.tools import tool
from pydantic import BaseModel, ConfigDict, Field

REFERENCE = {
    "hours": "The example store opens at 09:00.",
    "returns": "Provide the order number to check the return status.",
}


class Lookup(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    query: str = Field(min_length=1, max_length=256)


@tool(args_schema=Lookup)
def lookup(query: str) -> str:
    """Search the local example store guide by topic (hours or returns)."""
    return next((answer for key, answer in REFERENCE.items() if key in query.casefold()),
                "No entry in the local guide.")


TOOLS = {lookup.name: lookup}


def validate_calls(calls):
    seen = set()
    for call in calls:
        name, ident = call["name"], call["id"]
        if name not in TOOLS or not ident or ident in seen:
            raise ValueError("Unregistered tool or invalid tool call ID")
        TOOLS[name].get_input_schema().model_validate(call["args"])
        seen.add(ident)
