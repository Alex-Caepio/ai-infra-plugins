# Interactive Agentic RAG. LangGraph re-enters the clarification node on resume.
from langgraph.runtime import get_runtime
from langgraph.types import interrupt


_AGENT_FIELDS.update({"rag_original_question", "rag_clarification"})


def interactive_decide(state):
    return {**decide(state), "rag_original_question": state[QUESTION_FIELD], "rag_clarification": ""}


def interactive_clarify(state):
    if (state["status"] != "empty" or state["rag_decision"] != "clarify"
            or state["rag_attempts"] not in (1, _SEARCH_LIMIT)):
        raise ValueError("Уточнить вопрос можно только после безрезультатного поиска.")
    if state["rag_clarification"]:
        return clarify_update(state, ANSWER_FIELD)

    reply = interrupt({
        "kind": "rag_clarification",
        "question": "В документах нет совпадений. Можете сформулировать вопрос заново, указав больше деталей?",
        "original_question": state["rag_original_question"],
        "query": state["rag_query"],
        "attempts": state["rag_attempts"],
    })
    if isinstance(reply, dict) and set(reply) == {"cancel"} and reply["cancel"] is True:
        return {ANSWER_FIELD: "Поиск отменён.", "status": "cancelled",
                "rag_decision": "cancelled", "citations": []}
    if not isinstance(reply, str) or not reply.strip() or len(reply) > 10000:
        raise ValueError("Введите уточнённый вопрос до 10000 символов или отмените поиск.")

    question = reply.strip()
    # A task ID survives replay and differs across turns, even for an identical reply.
    return {QUESTION_FIELD: question, "rag_clarification": question, "rag_query": question,
            "rag_call_id": "human-" + get_runtime().execution_info.task_id,
            "rag_attempts": 0, "rag_decision": "search", "status": "pending",
            ANSWER_FIELD: "", "index_version": "", "hits": [], "context_ids": [], "citations": []}


def clarify_route(state):
    return "search" if state["rag_decision"] == "search" else "end"
