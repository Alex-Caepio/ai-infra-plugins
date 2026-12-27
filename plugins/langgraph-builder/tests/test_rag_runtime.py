"""Classic RAG runtime tests. No LangGraph installation or network needed."""
import asyncio
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "templates/application"))
import rag_runtime as rag


FILES = [
    {"name": "Возврат.md", "text": "Срок возврата товара — 14 дней.\r\n\r\nДля возврата товара нужен номер заказа."},
    {"name": "Доставка.txt", "text": "Срок доставки — от двух до пяти дней."},
]
INDEX = "Магазин"
QUESTION = "Какой срок возврата товара?"


def retrieved_state():
    state = {"question": QUESTION, "text": "previous", "citations": ["old"]}
    state.update(rag.retrieve_update(state, "question", "text", FILES, INDEX, 2, 0.5))
    return state


class RetrievalTest(unittest.TestCase):
    def test_preview_scores_locations_and_threshold(self):
        result = rag.preview(QUESTION, FILES, INDEX, 2, 0.5)
        self.assertEqual(result["terms"], ["возврата", "срок", "товара"])
        self.assertEqual(result["total_chunks"], 3)
        self.assertEqual([hit["line"] for hit in result["hits"]], [1, 3])
        self.assertEqual([hit["score"] for hit in result["hits"]], [1.0, 2/3])
        self.assertEqual(result["context_ids"], ["c1", "c2"])
        self.assertEqual(result["excluded"][0]["reason"], "threshold")
        self.assertEqual(rag.preview(QUESTION, FILES, INDEX, 2, 0.75)["context_ids"], ["c1"])
        self.assertEqual(rag.preview(QUESTION, FILES, INDEX, 1, 0.5)["excluded"][0]["reason"], "limit")

    def test_ties_keep_source_order_and_no_substring_matches(self):
        docs = [{"name": "A.TXT", "text": "A Refund policy\n\nRefund\n\nRefundable"}]
        result = rag.preview("What is the REFUND?", docs, INDEX, 2, 1)
        self.assertEqual(result["context_ids"], ["c1", "c2"])
        self.assertEqual(result["excluded"][0]["score"], 0)

    def test_character_budget_and_chunk_boundaries(self):
        docs = [{"name": "x.md", "text": "\n\n".join(["term " + "x" * 895] * 5)}]
        result = rag.preview("term", docs, INDEX, 8, 1)
        self.assertEqual(len(result["hits"]), 4)
        self.assertEqual(result["excluded"][0]["reason"], "budget")
        docs[0]["text"] = "x" * 890 + " meaningful\n\n\nnext"
        parts = rag.chunk_metadata(docs)
        self.assertEqual([p["line"] for p in parts], [1, 1, 4])
        self.assertEqual(parts[1]["text"], "meaningful")

    def test_validation(self):
        for bad in [[], FILES * 2, [{"name": "a.md", "text": ""}],
                    [{"name": "a.txt", "text": "A\0B"}],
                    [{"name": "a.md", "text": "я" * 32769}],
                    [{"name": "a.md", "text": "a\n\n" * 1025}],
                    [{"name": "../x.txt", "text": "x"}],
                    [{"name": "x.py", "text": "x"}]]:
            with self.assertRaises(ValueError):
                rag.validate_collection(bad, INDEX, 1, 0)
        for top_k, threshold in [(False, 1), (0, 1), (9, 1), (1, -0.01), (1, float("nan")), (1, 1.1)]:
            with self.assertRaises(ValueError):
                rag.preview(QUESTION, FILES, INDEX, top_k, threshold)
        with self.assertRaises(ValueError):
            rag.preview("  ", FILES, INDEX, 1, 0)

    def test_version_covers_file_order_and_contents_not_search_settings(self):
        version = rag.validate_collection(FILES, INDEX, 2, 0.5)
        self.assertEqual(rag.preview(QUESTION, FILES, INDEX, 1, 0.8)["index_version"], version)
        self.assertNotEqual(rag.validate_collection(FILES[::-1], INDEX, 2, 0.5), version)
        changed = [{**FILES[0], "text": "Изменено"}, FILES[1]]
        self.assertNotEqual(rag.validate_collection(changed, INDEX, 2, 0.5), version)

    def test_empty_search_clears_previous_context_even_with_zero_threshold(self):
        for query in ("Есть ли скидка студентам?", "Что и как?", "!!!"):
            state = {**retrieved_state(), "question": query, "citations": ["c1"], "text": "previous"}
            update = rag.retrieve_update(state, "question", "text", FILES, INDEX, 2, 0)
            self.assertEqual(update["status"], "empty")
            self.assertEqual(update["hits"], [])
            self.assertEqual(update["context_ids"], [])
            self.assertEqual(update["text"], "")
            self.assertEqual(update["citations"], [])
            self.assertIn("Уточните", rag.clarify_update(update, "text")["text"])


class AnswerTest(unittest.TestCase):
    def test_offline_echo_is_replaced_with_one_extract(self):
        state = retrieved_state()
        self.assertNotIn("14 дней", json.dumps(state, ensure_ascii=False))

        def offline(request):
            self.assertEqual(request["text"], request["question"])
            self.assertIn("14 дней", request["text"])
            self.assertIn("номер заказа", request["text"])
            self.assertNotIn("доставки", request["text"])
            return {"text": "Offline: " + request["text"]}

        update = rag.answer_update(state, offline, "question", "text", FILES, INDEX)
        self.assertEqual(update, {"text": "Срок возврата товара — 14 дней. [1]", "citations": ["c1"]})
        self.assertEqual(state["question"], QUESTION)
        self.assertEqual(state["text"], "")

    def test_source_numbers_follow_selected_order_and_extra_fields_survive(self):
        state = {**retrieved_state(), "context_ids": ["c2", "c1"]}
        original = Mock(return_value={
            "text": "Номер заказа [1], срок [2]. См. [1]", "review": "ok",
            "citations": ["forged"], "question": "overwrite", "status": "overwrite",
        })
        update = rag.answer_update(state, original, "question", "text", FILES, INDEX)
        original.assert_called_once()
        self.assertEqual(update["citations"], ["c2", "c1"])
        self.assertEqual(update["review"], "ok")
        self.assertNotIn("question", update)
        self.assertNotIn("status", update)

    def test_unavailable_context_rejected_before_model_call(self):
        original = Mock()
        for changes in [{"index_version": "other"}, {"context_ids": ["c3"]},
                        {"context_ids": ["c2", "c2"]}, {"context_ids": []}]:
            with self.assertRaises(ValueError):
                rag.answer_update({**retrieved_state(), **changes}, original, "question", "text", FILES, INDEX)
        original.assert_not_called()

    def test_invalid_or_missing_citations_and_prompt_echo_fail_closed(self):
        for output in ["none", "[0]", "[1] and [3]", "[02]", None]:
            with self.assertRaises(ValueError):
                rag.answer_update(retrieved_state(), lambda s: {"text": output}, "question", "text", FILES, INDEX)
        with self.assertRaises(ValueError):
            rag.answer_update(retrieved_state(), lambda s: s, "question", "text", FILES, INDEX)
        with self.assertRaises(ValueError):
            rag.answer_update(retrieved_state(), lambda s: {"text": "OK [1]", "log": s["question"]},
                              "question", "text", FILES, INDEX)

    def test_callback_cannot_mutate_retrieval_references(self):
        state = retrieved_state()

        def original(request):
            request["context_ids"][0] = "c3"
            request["hits"].clear()
            return {"text": "14 дней [1]"}

        update = rag.answer_update(state, original, "question", "text", FILES, INDEX)
        self.assertEqual(update["citations"], ["c1"])
        self.assertEqual(state["context_ids"], ["c1", "c2"])
        self.assertEqual(len(state["hits"]), 2)

    def test_async_callback_and_custom_state_mapping(self):
        state = {"query": QUESTION}
        state.update(rag.retrieve_update(state, "query", "response", FILES, INDEX, 2, 0.5))

        async def original(request):
            self.assertIn("14 дней", request["query"])
            return {"response": "14 дней [1]"}

        update = asyncio.run(rag.async_answer_update(state, original, "query", "response", FILES, INDEX))
        self.assertEqual(update, {"response": "14 дней [1]", "citations": ["c1"]})


if __name__ == "__main__":
    unittest.main()
