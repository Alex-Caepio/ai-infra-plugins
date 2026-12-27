import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from langchain_core.messages import AIMessage
from langgraph.runtime import RunControl

from agent.adapters import ChatModel, FakeModel, Verdict, publish
from agent.runtime import SPEC, run
from agent.state import merge_reviews


class TeamTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.spec = {**SPEC, "model": "fake", "max_rounds": 3, "max_attempts": 2}

    async def step(self, action, **kwargs):
        return await run(action, "t", data_dir=self.root, spec=self.spec, **kwargs)

    def test_merge_reviews(self):
        a, b = {"1:facts": ""}, {"1:policy": "fix"}
        self.assertEqual(merge_reviews(a, b), merge_reviews(b, a))
        self.assertEqual(merge_reviews(a, a), a)
        with self.assertRaises(ValueError):
            merge_reviews(a, {"1:facts": "different"})

    async def test_review_and_reject(self):
        wait = await self.step("start", question="Help")
        self.assertEqual((wait["status"], wait["revision"]), ("waiting", 2))
        with self.assertRaises(ValueError):
            await self.step("recover")
        for ident, rev in (("stale", 2), (wait["interrupt_id"], 1)):
            with self.assertRaises(ValueError):
                await self.step("resume", interrupt_id=ident, revision=rev, decision="approve")
        rejected = await self.step("resume", interrupt_id=wait["interrupt_id"],
                                   revision=2, decision="reject")
        self.assertEqual(rejected["status"], "rejected")
        self.assertFalse((self.root / "t/inbox.db").exists())

    async def test_lost_acknowledgement_and_duplicate_decision(self):
        wait = await self.step("start", question="Help")
        decision = dict(interrupt_id=wait["interrupt_id"], revision=2, decision="approve")

        def lost_ack(directory, key, text):
            publish(directory, key, text)
            raise ConnectionError("Lost acknowledgement")

        with patch("agent.nodes.publish", lost_ack), self.assertRaises(ConnectionError):
            await self.step("resume", **decision)
        self.assertEqual((await self.step("recover"))["status"], "published")
        with self.assertRaises(ValueError):
            await self.step("resume", **decision)
        with closing(sqlite3.connect(self.root / "t/inbox.db")) as db:
            self.assertEqual(db.execute("SELECT id, body FROM replies").fetchall(),
                             [("reply:t:2", wait["text"])])

    async def test_exhausted(self):
        self.spec["max_rounds"] = 1
        self.assertEqual((await self.step("start", question="Help"))["status"], "exhausted")
        self.assertFalse((self.root / "t/inbox.db").exists())

    async def test_recover_after_drain(self):
        control = RunControl()
        model = FakeModel()

        async def draft(*args):
            control.request_drain("test")
            return "Reviewed: Help"

        model.draft = AsyncMock(side_effect=draft)
        stopped = await self.step("start", question="Help", model=model, control=control)
        self.assertEqual(set(stopped["next"]), {"facts", "policy"})
        self.assertEqual((await self.step("recover", model=model))["status"], "waiting")
        model.draft.assert_awaited_once()

    async def test_chat_contract(self):
        client = Mock()
        client.ainvoke = AsyncMock(return_value=AIMessage(content="A reply"))
        judge = client.with_structured_output.return_value
        judge.ainvoke = AsyncMock(side_effect=[
            Verdict(decision="pass", reason="Supported"),
            Verdict(decision="revise", reason="Need evidence"),
            None,
        ])
        model = ChatModel(client, {"facts": "Reference A", "policy": "Reference B"})
        self.assertEqual(await model.draft("goal", "question", []), "A reply")
        self.assertEqual(await model.review("facts", "reply"), "")
        self.assertEqual(await model.review("policy", "reply"), "Need evidence")
        with self.assertRaises(ValueError):
            await model.review("facts", "reply")
        client.with_structured_output.assert_called_once_with(Verdict)
