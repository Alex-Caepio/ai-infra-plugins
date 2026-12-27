import asyncio
import unittest
from collections import Counter
from unittest.mock import AsyncMock

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphDrained, NodeTimeoutError
from langgraph.runtime import RunControl
from langgraph.types import Command

from workflow import SPEC, DemoModel, build_graph, merge_reviews


class WorkflowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.config = {"configurable": {"thread_id": "test-T1"}}
        self.ticket = {"ticket_id": "T1", "question": "Когда придёт возврат?"}
        self.publish = AsyncMock()

    async def run_graph(self, graph, data):
        return await graph.ainvoke(data, self.config, durability="sync", version="v2")

    def test_merge_reviews_is_order_independent_and_rejects_conflicts(self):
        facts = {"1:facts": "Нужны данные о заказе"}
        policy = {"1:policy": ""}
        expected = {**facts, **policy}
        self.assertEqual(merge_reviews(facts, policy), expected)
        self.assertEqual(merge_reviews(policy, facts), expected)
        self.assertEqual(merge_reviews(expected, facts), expected)
        with self.assertRaises(ValueError):
            merge_reviews(expected, {"1:facts": ""})

    async def test_reject_after_revision(self):
        graph = build_graph(InMemorySaver(), DemoModel(), self.publish)
        paused = await self.run_graph(graph, self.ticket)
        self.assertEqual(len(paused.interrupts), 1)
        self.publish.assert_not_awaited()
        answer = Command(resume={paused.interrupts[0].id: "reject"})
        result = await self.run_graph(graph, answer)
        self.assertEqual(result.value["status"], "rejected")
        self.assertEqual(result.value["revision"], 2)
        self.assertFalse(result.interrupts)
        self.publish.assert_not_awaited()

    async def test_repeated_objections_exhaust_round_budget(self):
        model = DemoModel()
        model.review = AsyncMock(return_value="Уточните срок")
        graph = build_graph(InMemorySaver(), model, self.publish)
        result = await self.run_graph(graph, self.ticket)
        self.assertEqual(result.value["status"], "exhausted")
        self.assertEqual(result.value["revision"], SPEC["max_rounds"])
        self.assertEqual(model.review.await_count, 2 * SPEC["max_rounds"])
        self.assertFalse(result.interrupts)
        self.publish.assert_not_awaited()

    async def test_transient_error_retries_without_spending_another_round(self):
        model = DemoModel()
        model.draft = AsyncMock(side_effect=[ConnectionError(), "Уточните номер заказа"])
        model.review = AsyncMock(return_value="")
        graph = build_graph(InMemorySaver(), model, self.publish)
        paused = await self.run_graph(graph, self.ticket)
        self.assertEqual(model.draft.await_count, 2)
        self.assertEqual(len(paused.interrupts), 1)
        self.assertEqual(paused.value["revision"], 1)
        self.publish.assert_not_awaited()

    async def test_recovery_reuses_successful_parallel_review(self):
        calls = Counter()
        facts_saved = asyncio.Event()

        class ObservedSaver(InMemorySaver):
            async def aput_writes(self, config, writes, task_id, task_path=""):
                await super().aput_writes(config, writes, task_id, task_path)
                if not config["configurable"].get("checkpoint_ns") and any(
                    key == "reviews" and "1:facts" in value for key, value in writes
                ):
                    facts_saved.set()

        async def review(role, text):
            calls[role] += 1
            if role == "policy" and calls[role] == 1:
                await asyncio.wait_for(facts_saved.wait(), timeout=5)
                return None  # Не считать пропавший отчёт успешной проверкой.
            return ""

        model = DemoModel()
        model.review = review
        graph = build_graph(ObservedSaver(), model, self.publish)
        with self.assertRaisesRegex(ValueError, "policy"):
            await self.run_graph(graph, self.ticket)
        self.assertEqual(calls, {"facts": 1, "policy": 1})
        paused = await self.run_graph(graph, None)
        self.assertEqual(calls, {"facts": 1, "policy": 2})
        self.assertEqual(len(paused.interrupts), 1)
        self.publish.assert_not_awaited()

    async def test_drain_finishes_active_step_then_recovers(self):
        control = RunControl()

        async def last_draft(goal, question, feedback):
            control.request_drain("shutdown")
            return "Уточните номер заказа"

        model = DemoModel()
        model.draft = AsyncMock(side_effect=last_draft)
        graph = build_graph(InMemorySaver(), model, self.publish)
        with self.assertRaises(GraphDrained):
            await graph.ainvoke(self.ticket, self.config, control=control, durability="sync")
        saved = await graph.aget_state(self.config)
        self.assertEqual(set(saved.next), {"facts", "policy"})
        paused = await self.run_graph(graph, None)
        self.assertEqual(len(paused.interrupts), 1)
        model.draft.assert_awaited_once()
        self.publish.assert_not_awaited()

    async def test_draft_timeout_stops_before_publication(self):
        async def slow_draft(goal, question, feedback):
            await asyncio.sleep(5)
            return "Поздний ответ"

        model = DemoModel()
        model.draft = AsyncMock(side_effect=slow_draft)
        spec = {**SPEC, "timeout_seconds": 1, "max_attempts": 1}
        graph = build_graph(InMemorySaver(), model, self.publish, spec=spec)
        with self.assertRaises(NodeTimeoutError):
            await self.run_graph(graph, self.ticket)
        model.draft.assert_awaited_once()
        self.publish.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
