import tempfile
import unittest
from unittest.mock import AsyncMock, Mock

from langchain_core.messages import AIMessage, ToolMessage
from langgraph.errors import NodeTimeoutError

from agent.adapters import ChatModel, FakeModel
from agent.runtime import SPEC, run


def request(name="lookup", query="hours"):
    return AIMessage(content="", tool_calls=[
        {"id": "test-call", "name": name, "args": {"query": query}},
    ])


class ToolTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        self.spec = {**SPEC, "model": "fake", "max_rounds": 2, "max_attempts": 2}
        self.model = FakeModel()

    async def start(self):
        return await run("start", "t", question="hours", data_dir=self.root,
                         spec=self.spec, model=self.model)

    async def test_final_answer_without_tools(self):
        self.model.answer = AsyncMock(return_value=AIMessage(content="Hello"))
        self.assertEqual(await self.start(), {"status": "completed", "text": "Hello"})
        self.model.answer.assert_awaited_once()

    async def test_chat_uses_the_registered_tool_then_unbound_model(self):
        client = Mock()
        bound = client.bind_tools.return_value
        bound.ainvoke = AsyncMock(return_value=request())
        client.ainvoke = AsyncMock(return_value=AIMessage(content="Done"))
        self.model = ChatModel(client)
        self.assertEqual((await self.start())["text"], "Done")
        bound.ainvoke.assert_awaited_once()
        last = client.ainvoke.await_args.args[0][-1]
        self.assertIsInstance(last, ToolMessage)
        self.assertEqual(last.tool_call_id, "test-call")
        self.assertIn("09:00", last.content)

    async def test_limit_discards_last_tool_request(self):
        self.model.answer = AsyncMock(side_effect=[request(), request()])
        self.assertEqual(await self.start(), {"status": "exhausted"})
        self.assertEqual(self.model.answer.await_count, 2)

    async def test_unknown_tool_fails_before_execution(self):
        self.model.answer = AsyncMock(return_value=request("write"))
        with self.assertRaisesRegex(ValueError, "Unregistered"):
            await self.start()
        self.model.answer.assert_awaited_once()

    async def test_invalid_args_fail_before_execution(self):
        self.model.answer = AsyncMock(return_value=request(query=12))
        with self.assertRaises(ValueError):
            await self.start()
        self.model.answer.assert_awaited_once()

    async def test_failed_attempt_does_not_consume_a_round(self):
        self.model.answer = AsyncMock(side_effect=[ConnectionError(), request(), AIMessage(content="Ok")])
        self.assertEqual((await self.start())["text"], "Ok")
        self.assertEqual(self.model.answer.await_count, 3)

    async def test_recover_after_timeout(self):
        import asyncio

        async def slow(*args):
            await asyncio.sleep(10)

        self.spec.update(max_attempts=1, timeout_seconds=1)
        self.model.answer = slow
        with self.assertRaises(NodeTimeoutError):
            await self.start()
        result = await run("recover", "t", data_dir=self.root, spec=self.spec)
        self.assertEqual(result["status"], "completed")
