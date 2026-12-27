import json
import sqlite3
import subprocess
import sys
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from demo import record, run


class ProcessTests(unittest.TestCase):
    def test_decision_survives_process_restart(self):
        with TemporaryDirectory() as tmp:
            def invoke(*args):
                command = [sys.executable, "-B", Path(__file__).with_name("demo.py"), tmp, *args]
                return json.loads(subprocess.check_output(command, timeout=15))

            paused = invoke("start")
            self.assertEqual(paused["revision"], 2)
            self.assertEqual(invoke("status"), paused)
            self.assertEqual(invoke("approve", paused["interrupt_id"]), {"status": "published"})
            self.assertEqual(invoke("status"), {"status": "published"})


class PersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_lost_acknowledgement_after_delivery(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            paused = await run(directory, "start")
            self.assertEqual(paused["status"], "waiting")
            self.assertEqual(await run(directory, "status"), paused)
            with self.assertRaises(ValueError):
                await run(directory, "approve", "stale")
            with self.assertRaises(ValueError):
                await run(directory, "recover")
            self.assertFalse((directory / "inbox.db").exists())

            def lost_ack(path, key, text):
                record(path, key, text)
                raise ConnectionError("Ответ записан, подтверждение потеряно")

            with self.assertRaises(ConnectionError):
                await run(directory, "approve", paused["interrupt_id"], receiver=lost_ack)
            self.assertEqual((await run(directory, "status"))["next"], ("deliver",))
            self.assertEqual(await run(directory, "recover"), {"status": "published"})
            with self.assertRaises(ValueError):
                await run(directory, "approve", paused["interrupt_id"])
            with closing(sqlite3.connect(directory / "inbox.db")) as db:
                self.assertEqual(db.execute("SELECT * FROM replies").fetchall(),
                                 [("reply:T1:2", paused["text"])])
