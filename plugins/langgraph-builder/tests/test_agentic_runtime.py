"""Exercise the generated Agentic RAG callbacks with real local LangChain tools."""
import json
import unittest
from pathlib import Path
from types import ModuleType
from typing import TypedDict
from unittest.mock import Mock, call

from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command


QUESTION = "Сколько времени есть на возврат товара?"
MISS = "Скидки студентам"
HIT = "Срок возврата"
TEMPLATES = Path(__file__).resolve().parents[1] / "templates/application"


def adapter(interactive=False):
    # Builder concatenates only these bundled templates into a single module.
    # Use non-default fields so hard-coded question or answer keys fail here.
    module = ModuleType("builder_rag")
    module.QUESTION_FIELD, module.ANSWER_FIELD = "query", "response"
    module.COLLECTION = "Магазин"
    module.DOCUMENTS = [{"name": "Условия.md", "text": "Срок возврата — 14 дней."}]
    module.TOP_K, module.THRESHOLD = 1, 0.5
    templates = ["rag_runtime.py", "agentic_runtime.py"]
    if interactive:
        templates.append("interactive_runtime.py")
    for template in templates:
        path = TEMPLATES / template
        exec(compile(path.read_bytes(), str(path), "exec"), vars(module))
    return module


def search(query, ident="first", **options):
    return {"name": "search_knowledge", "args": {"query": query, **options},
            "id": ident, "type": "tool_call"}


def request(*calls):
    return AIMessage(content="", tool_calls=list(calls))


class AgenticRuntimeTest(unittest.TestCase):
    def setUp(self):
        self.rag = adapter()
        self.choice = Mock()
        self.rag._request_choice = self.choice
        self.lookup = Mock(wraps=self.rag.retrieve_update)
        self.rag.retrieve_update = self.lookup
        self.state = {"query": QUESTION}

    def begin_search(self, query):
        self.choice.return_value = request(search(query))
        self.state.update(self.rag.decide(self.state))
        self.assertEqual(self.rag.decision_route(self.state), "search")
        self.assertEqual(self.state["rag_attempts"], 0)
        self.lookup.assert_not_called()
        self.state.update(self.rag.agentic_retrieve(self.state))
        self.assertEqual(self.state["rag_attempts"], 1)

    def answer(self, original):
        self.state.update(self.rag.agentic_answer_update(
            self.state, original, "query", "response", self.rag.DOCUMENTS, self.rag.COLLECTION))

    def test_invalid_or_multiple_calls_never_reach_search(self):
        for reply in (
            AIMessage(content="guess"),
            AIMessage(content="DIRECT", invalid_tool_calls=[{
                "name": "search_knowledge", "args": "{", "id": "bad", "error": "parse"}]),
            request(search(HIT), search(MISS, "second")),
            request({**search(HIT), "name": "unknown"}),
            request(search(" ")),
            request(search(HIT, "")),
        ):
            with self.subTest(reply=reply), self.assertRaises(ValueError):
                self.choice.return_value = reply
                self.rag.decide(self.state)
        self.lookup.assert_not_called()

    def test_model_cannot_override_collection_or_search_settings(self):
        for key in ("collection", "documents", "index_version", "top_k", "threshold"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.choice.return_value = request(search(HIT, **{key: "override"}))
                self.rag.decide(self.state)
        self.lookup.assert_not_called()

    def test_direct_on_next_turn_clears_evidence_and_skips_lookup(self):
        self.begin_search(HIT)
        self.answer(lambda _: {"response": "14 дней [1]"})
        self.assertEqual(self.state["citations"], ["c1"])
        self.lookup.reset_mock()
        self.state.update(query="Привет!", response="Привет!")
        self.choice.return_value = AIMessage(content="DIRECT")
        self.state.update(self.rag.decide(self.state))
        self.assertEqual(self.rag.decision_route(self.state), "direct")
        original = Mock(return_value={"response": "Здравствуйте!", "rag_attempts": 9,
                                      "citations": ["c1"], "hits": ["c1"], "query": "overwrite"})
        self.answer(original)
        self.assertEqual(original.call_args.args[0]["query"], "Привет!")
        self.assertEqual(self.state["response"], "Здравствуйте!")
        self.assertEqual(self.state["status"], "answered_direct")
        self.assertEqual(self.state["query"], "Привет!")
        self.assertEqual(self.state["rag_attempts"], 0)
        for key in ("hits", "context_ids", "citations"):
            self.assertEqual(self.state[key], [])
        for key in ("index_version", "rag_call_id", "rag_query"):
            self.assertEqual(self.state[key], "")
        with self.assertRaises(ValueError):
            self.rag.agentic_retrieve(self.state)
        self.lookup.assert_not_called()

    def test_second_query_supplies_sources_for_original_question(self):
        self.begin_search(MISS)
        self.assertEqual(self.rag.agentic_route(self.state), "retry")
        self.choice.return_value = request(search(HIT, "retry"))
        self.state.update(self.rag.refine(self.state))
        self.assertEqual(self.choice.call_args_list, [call(QUESTION, ""), call(QUESTION, MISS)])
        self.assertEqual(self.rag.refine_route(self.state), "search")
        self.assertEqual(self.state["rag_call_id"], "retry")
        self.state.update(self.rag.agentic_retrieve(self.state))
        self.assertEqual(self.rag.agentic_route(self.state), "found")
        self.assertEqual(self.state["rag_attempts"], 2)
        self.assertEqual([c.args[0]["query"] for c in self.lookup.call_args_list], [MISS, HIT])
        self.assertNotIn("14 дней", json.dumps(self.state, ensure_ascii=False))
        original = Mock(return_value={"response": "14 дней [1]", "rag_attempts": 0})
        self.answer(original)
        prompt = original.call_args.args[0]["query"]
        self.assertIn(QUESTION, prompt)
        self.assertIn("14 дней", prompt)
        self.assertEqual(self.state["query"], QUESTION)
        self.assertEqual(self.state["citations"], ["c1"])
        self.assertEqual(self.state["rag_attempts"], 2)

    def test_second_miss_reaches_clarification_and_prevents_third_search(self):
        self.begin_search(MISS)
        self.choice.return_value = request(search("Бонусы", "retry"))
        self.state.update(self.rag.refine(self.state))
        self.state.update(self.rag.agentic_retrieve(self.state))
        self.assertEqual(self.rag.agentic_route(self.state), "empty")
        self.assertEqual(self.state["rag_decision"], "clarify")
        self.assertEqual(self.state["rag_attempts"], 2)
        with self.assertRaises(ValueError):
            self.rag.refine(self.state)
        with self.assertRaises(ValueError):
            self.rag.agentic_retrieve({**self.state, "rag_decision": "search"})
        self.assertEqual(self.lookup.call_count, 2)
        self.assertEqual(self.choice.call_count, 2)

    def test_equivalent_query_or_abstention_does_not_repeat_search(self):
        self.begin_search(MISS)
        for reply in (request(search(" СКИДКИ  студентам ", "retry")), AIMessage(content="CLARIFY")):
            with self.subTest(reply=reply):
                self.choice.return_value = reply
                state = {**self.state, **self.rag.refine(self.state)}
                self.assertEqual(self.rag.refine_route(state), "empty")
                self.assertEqual(state["rag_decision"], "clarify")
                self.assertEqual(state["rag_attempts"], 1)
                self.assertEqual(state["citations"], [])
        self.lookup.assert_called_once()


class InteractiveState(TypedDict, total=False):
    query: str
    response: str
    index_version: str
    hits: list
    context_ids: list
    citations: list
    status: str
    rag_decision: str
    rag_query: str
    rag_call_id: str
    rag_attempts: int
    rag_original_question: str
    rag_clarification: str


class InteractiveRuntimeTest(unittest.TestCase):
    def setUp(self):
        rag = self.rag = adapter(interactive=True)
        rag._request_choice = self.choice = Mock()
        rag.retrieve_update = self.lookup = Mock(wraps=rag.retrieve_update)
        self.original = Mock(return_value={
            "response": "14 дней [1]", "rag_original_question": "overwrite", "rag_clarification": "overwrite",
        })

        def answer(state):
            return rag.agentic_answer_update(
                state, self.original, "query", "response", rag.DOCUMENTS, rag.COLLECTION)

        builder = StateGraph(InteractiveState)
        builder.add_node("decide", rag.interactive_decide)
        builder.add_node("retrieve", rag.agentic_retrieve)
        builder.add_node("refine", rag.refine)
        builder.add_node("clarify", rag.interactive_clarify)
        builder.add_node("answer", answer)
        builder.add_edge(START, "decide")
        builder.add_conditional_edges("decide", rag.decision_route, {"search": "retrieve", "direct": "answer"})
        builder.add_conditional_edges("retrieve", rag.agentic_route,
                                      {"found": "answer", "empty": "clarify", "retry": "refine"})
        builder.add_conditional_edges("refine", rag.refine_route, {"search": "retrieve", "empty": "clarify"})
        builder.add_conditional_edges("clarify", rag.clarify_route, {"search": "retrieve", "end": END})
        builder.add_edge("answer", END)
        self.graph = builder.compile(checkpointer=InMemorySaver())
        self.config = {"configurable": {"thread_id": "test"}}

    def pause(self, retry=None):
        self.choice.side_effect = [request(search(MISS)),
                                   request(search(retry, "retry")) if retry else AIMessage(content="CLARIFY")]
        self.graph.invoke({"query": QUESTION}, self.config)
        snapshot = self.graph.get_state(self.config)
        self.assertEqual(snapshot.next, ("clarify",))
        pause, = snapshot.interrupts
        payload = dict(pause.value)
        self.assertTrue(payload.pop("question").endswith("?"))
        self.assertEqual(payload, {"kind": "rag_clarification", "original_question": QUESTION,
                                   "query": retry or MISS, "attempts": 2 if retry else 1})
        self.assertEqual(snapshot.values["rag_clarification"], "")
        self.assertEqual(snapshot.values["response"], "")
        self.assertEqual(snapshot.values["citations"], [])
        return pause.id

    def resume(self, pause_id, value):
        result = self.graph.invoke(Command(resume={pause_id: value}), self.config)
        snapshot = self.graph.get_state(self.config)
        self.assertFalse(snapshot.next)
        self.assertFalse(snapshot.interrupts)
        return result

    def test_resume_uses_human_query_without_replaying_provider_or_search(self):
        pause_id = self.pause("Бонусы")
        self.original.assert_not_called()
        state = self.resume(pause_id, f"  {HIT}  ")
        self.assertEqual(self.choice.call_args_list, [call(QUESTION, ""), call(QUESTION, MISS)])
        self.assertEqual([c.args[0]["query"] for c in self.lookup.call_args_list], [MISS, "Бонусы", HIT])
        self.assertEqual(state["rag_original_question"], QUESTION)
        self.assertEqual(state["rag_attempts"], 1)
        for field in ("query", "rag_clarification", "rag_query"):
            self.assertEqual(state[field], HIT)
        self.assertEqual(state["citations"], ["c1"])
        self.original.assert_called_once()
        self.assertIn(HIT, self.original.call_args.args[0]["query"])
        self.assertTrue(state["rag_call_id"].startswith("human-"))
        pending = next(s.values for s in self.graph.get_state_history(self.config) if s.next == ("retrieve",))
        self.assertEqual(pending["rag_call_id"], state["rag_call_id"])
        self.assertEqual((pending["status"], pending["rag_decision"], pending["rag_attempts"]),
                         ("pending", "search", 0))
        for key in ("response", "index_version", "hits", "context_ids", "citations"):
            self.assertFalse(pending[key])

    def test_cancel_after_abstention_ends_without_another_lookup_or_model_call(self):
        state = self.resume(self.pause(), {"cancel": True})
        self.assertEqual(state["status"], "cancelled")
        self.assertEqual(state["response"], "Поиск отменён.")
        self.assertEqual(state["query"], QUESTION)
        self.assertEqual(state["citations"], [])
        self.assertEqual(self.choice.call_count, 2)
        self.lookup.assert_called_once()
        self.original.assert_not_called()

    def test_two_more_misses_fall_back_instead_of_interrupting_again(self):
        pause_id = self.pause("Бонусы")
        self.choice.side_effect = [request(search("Перевозка", "second-retry"))]
        state = self.resume(pause_id, "Доставка")
        self.assertEqual(state["response"], self.rag.clarify_update(state, "response")["response"])
        self.assertEqual(state["rag_attempts"], 2)
        self.assertEqual(state["status"], "empty")
        self.assertEqual(self.choice.call_args_list, [call(QUESTION, ""), call(QUESTION, MISS),
                                                     call("Доставка", "Доставка")])
        self.assertEqual([c.args[0]["query"] for c in self.lookup.call_args_list],
                         [MISS, "Бонусы", "Доставка", "Перевозка"])
        self.original.assert_not_called()

    def test_new_turn_resets_clarification_and_protects_fields(self):
        first = self.resume(self.pause(), HIT)
        second = self.resume(self.pause(), HIT)
        self.assertNotEqual(first["rag_call_id"], second["rag_call_id"])
        self.choice.side_effect = [AIMessage(content="DIRECT")]
        self.original.return_value["response"] = "Здравствуйте!"
        state = self.graph.invoke({"query": "Привет"}, self.config)
        self.assertEqual(state["status"], "answered_direct")
        self.assertEqual(state["rag_original_question"], "Привет")
        self.assertEqual(state["rag_clarification"], "")
        self.assertEqual(state["citations"], [])

    def test_invalid_replies_never_reach_provider_or_lookup(self):
        invalid = ("  ", "я" * 10001, None, 42, ["text"], {"cancel": 1}, {"cancel": True, "query": HIT})
        for i, reply in enumerate(invalid):
            with self.subTest(case=i):
                self.config = {"configurable": {"thread_id": str(i)}}
                pause_id = self.pause()
                self.choice.reset_mock()
                self.lookup.reset_mock()
                with self.assertRaisesRegex(ValueError, "уточнённый вопрос"):
                    self.resume(pause_id, reply)
                self.choice.assert_not_called()
                self.lookup.assert_not_called()
                self.original.assert_not_called()


if __name__ == "__main__":
    unittest.main()
