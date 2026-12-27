from langchain.agents import create_agent

from .config import INSTRUCTION
from .models import make_model
from .tools import lookup_reference


def build_agent():
    agent = create_agent(
        model=make_model(),
        tools=[lookup_reference],
        system_prompt=INSTRUCTION,
    )
    return agent
