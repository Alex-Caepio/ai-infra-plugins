"""Example of a local LangChain tool. Replace its body with your own logic."""
from langchain_core.tools import tool


@tool
def lookup_reference(query: str) -> str:
    """Return a short deterministic local reference for the supplied question."""
    return "Local reference: " + query.strip()[:120]
