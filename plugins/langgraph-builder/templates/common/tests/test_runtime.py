import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from langgraph.checkpoint.memory import InMemorySaver
from langgraph.runtime import RunControl

from agent.runtime import SPEC, locked_thread, run, run_queued


class RuntimeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    async def test_thread_lock_and_isolation(self):
        with locked_thread(self.root, "first"):
            with self.assertRaises(BlockingIOError):
                await run("start", "first", data_dir=self.root, question="Hi")
            with locked_thread(self.root, "second"):
                pass
        with self.assertRaises(ValueError):
            await run("status", "../invalid", data_dir=self.root)

    async def test_status_without_provider_and_no_duplicate_start(self):
        spec = {**SPEC, "model": "fake", "max_rounds": 2}
        first = await run("start", "one", question="hours", spec=spec, data_dir=self.root)
        with patch("agent.runtime.load_model", side_effect=AssertionError):
            self.assertEqual(await run("status", "one", data_dir=self.root), first)
            self.assertEqual(await run("status", "two", data_dir=self.root), {"status": "new"})
            with self.assertRaises(ValueError):
                await run("start", "one", question="another", data_dir=self.root)

    async def test_chat_configuration_required_before_first_checkpoint(self):
        with patch.dict("os.environ", {}, clear=True):
            with self.assertRaisesRegex(ValueError, "AGENT_"):
                await run("start", "t", question="Hi", data_dir=self.root,
                          spec={**SPEC, "model": "chat"})
        self.assertEqual(await run("status", "t", data_dir=self.root), {"status": "new"})

    async def test_worker_redelivery_after_checkpoint_failure(self):
        class InterruptedSaver(InMemorySaver):
            stopped = False

            async def aput(self, config, checkpoint, metadata, new_versions):
                # The node's writes can survive a failed step checkpoint.
                if not self.stopped and metadata["step"] == 1:
                    self.stopped = True
                    raise ConnectionError("checkpoint failed")
                return await super().aput(config, checkpoint, metadata, new_versions)

        saver = InterruptedSaver()
        receiver = AsyncMock()
        spec = {**SPEC, "model": "fake", "max_rounds": 2}

        async def event(action, *, control=None, **payload):
            return await run_queued(saver, "job", action, payload, control=control,
                                    receiver=receiver, spec=spec)

        with self.assertRaisesRegex(ConnectionError, "checkpoint failed"):
            await event("start", question="hours")
        result = await event("start", question="hours")
        with patch("agent.runtime.load_model", side_effect=AssertionError):
            self.assertEqual(await event("start", question="hours"), result)
            self.assertEqual(await event("recover"), result)
        receiver.assert_not_awaited()
        if spec["template"] == "tool-loop":
            self.assertEqual(result["status"], "completed")
            return

        self.assertEqual(result["status"], "waiting")
        approval = dict(interrupt_id=result["interrupt_id"], revision=2, decision="approve")
        with self.assertRaisesRegex(ValueError, "Stale"):
            await event("resume", **{**approval, "revision": 1})
        control = RunControl()
        control.request_drain("shutdown")
        stopped = await event("resume", control=control, **approval)
        self.assertEqual(stopped["status"], "unfinished")
        receiver.assert_not_awaited()
        receiver.side_effect = [ConnectionError("lost ack"), None]
        with self.assertRaisesRegex(ConnectionError, "lost ack"):
            await event("resume", **approval)
        done = await event("resume", **approval)
        self.assertEqual(done, {"status": "published", "text": result["text"]})
        self.assertEqual(await event("resume", **approval), done)
        self.assertEqual(receiver.await_count, 2)
        self.assertEqual(receiver.await_args_list[0], receiver.await_args_list[1])
        receiver.assert_awaited_with("reply:job:2", result["text"])
