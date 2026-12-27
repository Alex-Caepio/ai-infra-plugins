"""An ordinary LCEL sequence. The model dependency is supplied at runtime."""
from langchain_core.output_parsers import StrOutputParser
from langchain_core.prompts import ChatPromptTemplate

from .config import INSTRUCTION
from .models import make_model


def build_chain(model=None):
    if model is None:
        model = make_model()
    prompt = ChatPromptTemplate.from_messages([
        ("system", "{instruction}"),
        ("human", "{question}"),
    ])
    parser = StrOutputParser()
    chain = prompt | model | parser
    return chain


def answer_question(question: str, model=None) -> str:
    chain = build_chain(model)
    return chain.invoke({"instruction": INSTRUCTION, "question": question})
