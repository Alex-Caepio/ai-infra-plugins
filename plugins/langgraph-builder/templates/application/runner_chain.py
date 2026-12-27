from .chains import answer_question


def run(question: str) -> dict:
    if not isinstance(question, str) or not question.strip() or len(question) > 10000:
        raise ValueError("Expected a non-empty question up to 10000 characters")
    return {"question": question, "answer": answer_question(question)}
