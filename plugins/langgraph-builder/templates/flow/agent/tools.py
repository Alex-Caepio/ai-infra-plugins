"""The document can select these read-only tools, never executable code."""
import math
import re

from langchain.tools import tool
from pydantic import BaseModel, ConfigDict, Field

HOURS = re.compile(r"час|работ|hours", re.I)
RETURNS = re.compile(r"возврат|returns", re.I)


class Lookup(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    query: str = Field(min_length=1, max_length=256)


@tool(args_schema=Lookup)
def lookup(query: str) -> str:
    """Search the example store guide by topic (hours or returns)."""
    if HOURS.search(query):
        return "Магазин открывается в 09:00."
    if RETURNS.search(query):
        return "Для проверки возврата нужен номер заказа."
    return "В справочнике нет сведений по этому вопросу."


class Addition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    a: float
    b: float


@tool(args_schema=Addition)
def calculator(a: float, b: float) -> str:
    """Add two finite numbers."""
    result = a + b
    if not math.isfinite(result):
        raise ValueError("Sum outside the supported range")
    return str(int(result) if result.is_integer() else result)


TOOLS = {t.name: t for t in (lookup, calculator)}
