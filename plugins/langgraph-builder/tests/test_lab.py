"""Exercise the isolated Python runner with a new process for every click."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


PLUGIN = Path(__file__).resolve().parents[1]


class LabTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "state"
        self.entry = self.root / "runner.py"
        shutil.copyfile(PLUGIN / "lab/runner.py", self.entry)

    def stage(self, template):
        self.template = template
        self.head = None
        for folder in ("common", template):
            shutil.copytree(PLUGIN / "templates" / folder / "agent",
                            self.root / "agent", dirs_exist_ok=True)

    def request(self, action, *, error=False, **kwargs):
        req = {"template": self.template, "thread": "lesson-1", "action": action,
               "head": self.head, **kwargs}
        output = subprocess.check_output(
            [sys.executable, "-I", "-B", self.entry, self.data], cwd=self.root,
            input=json.dumps(req).encode(), timeout=20, env={"HOME": str(self.root)},
        )
        data = json.loads(output)
        if error:
            self.assertEqual(set(data), {"error"})
            return data["error"]
        self.assertNotIn("error", data)
        self.assertEqual(data["template"], self.template)
        self.head = data["head"]
        self.assertEqual(data["frames"][0]["nodes"], ["START"])
        self.assertIsNone(data["frames"][0]["parent"])
        for parent, child in zip(data["frames"], data["frames"][1:]):
            self.assertEqual(child["parent"], parent["id"])
        return data

    def test_tool_steps_and_fork(self):
        self.stage("tool-loop")
        initial = self.request("start", question="hours")
        self.assertEqual(initial["frames"][0]["next"], ["model"])
        call = self.request("step")["frames"][-1]
        self.assertEqual(call["nodes"], ["model"])
        self.assertEqual(call["next"], ["tools"])
        self.assertEqual(call["state"]["messages"][-1]["tool_calls"][0]["name"], "lookup")
        self.request("step", head=initial["head"], error=True)
        self.assertEqual(self.request("status")["frames"][-1], call)
        done = self.request("run")
        self.assertEqual(done["status"], "finished")
        self.assertEqual([frame["nodes"] for frame in done["frames"]],
                         [["START"], ["model"], ["tools"], ["model"]])
        messages = done["frames"][-1]["state"]["messages"]
        self.assertEqual([msg["type"] for msg in messages], ["human", "ai", "tool", "ai"])
        self.assertIn("09:00", messages[-1]["content"])
        self.request("fork", checkpoint=call["id"], value="returns", error=True)
        fork = self.request("fork", checkpoint=initial["head"], value="returns")
        self.assertEqual(fork["frames"][-1]["nodes"], ["update_state"])
        self.assertEqual(fork["frames"][-1]["next"], ["model"])
        alternate = self.request("run")
        self.assertIn("order number", alternate["frames"][-1]["state"]["text"])
        self.assertEqual([b["id"] for b in alternate["branches"]], [self.head, done["head"]])
        prior = self.request("status", checkpoint=done["head"])
        self.assertEqual(prior["frames"], done["frames"])
        self.assertEqual(self.request("status"), alternate)

    def test_parallel_reviews_interrupt_and_change_routing(self):
        self.stage("review-team")
        self.request("start", question="Как оформить возврат?")
        draft = self.request("step")["frames"][-1]
        self.assertEqual(draft["edit"], "text")
        parallel = self.request("step")["frames"][-1]
        self.assertEqual(set(parallel["nodes"]), {"facts", "policy"})
        self.assertEqual(set(parallel["state"]["reviews"]), {"1:facts", "1:policy"})
        self.assertEqual(parallel["next"], ["judge"])
        waiting = self.request("run")
        self.assertEqual(waiting["status"], "waiting")
        self.assertEqual(waiting["interrupt"]["value"]["revision"], 2)
        self.assertEqual(self.request("status"), waiting)
        self.request("recover", error=True)
        self.request("step", error=True)
        approved = self.request("approve")
        self.assertEqual(approved["frames"][-1]["next"], ["deliver"])
        self.request("reject", head=waiting["head"], error=True)
        done = self.request("step")
        self.assertEqual(done["frames"][-1]["state"]["status"], "published")
        self.assertFalse(list(self.data.rglob("inbox.db")))
        self.request("fork", checkpoint=draft["id"], value="Edited text")
        alternate = self.request("run")
        self.assertEqual(alternate["interrupt"]["value"]["revision"], 1)
        self.assertEqual(alternate["interrupt"]["value"]["text"], "Edited text")
        rejected = self.request("reject")
        self.assertEqual(rejected["frames"][-1]["state"]["status"], "rejected")
        self.assertEqual(rejected["status"], "finished")

    def test_persistent_failure_and_recovery(self):
        self.stage("tool-loop")
        initial = self.request("start", question="hours", fault="failure")
        failure = self.request("step")
        self.assertEqual(failure["head"], initial["head"])
        self.assertEqual(failure["status"], "failed")
        self.assertEqual(failure["frames"][-1]["attempts"], 2)
        self.assertIn("ConnectionError", failure["frames"][-1]["failure"])
        self.assertEqual(self.request("status"), failure)
        self.request("run", error=True)
        resumed = self.request("recover")
        self.assertEqual(resumed["frames"][0], failure["frames"][0])
        self.assertEqual(resumed["frames"][-1]["attempts"], 1)
        self.assertEqual(resumed["frames"][-1]["next"], ["tools"])
        self.assertEqual(self.request("run")["status"], "finished")

    def test_automatic_retries_and_round_limit(self):
        self.stage("review-team")
        for fault in ("timeout", "transient"):
            with self.subTest(fault=fault):
                self.request("start", thread=fault, question="Hi", fault=fault, rounds=1)
                result = self.request("run", thread=fault)
                self.assertEqual(result["status"], "finished")
                self.assertEqual(result["frames"][-1]["state"]["status"], "exhausted")
                self.assertEqual(result["frames"][1]["attempts"], 2)

    def test_invalid_requests_and_busy_thread(self):
        self.stage("tool-loop")
        self.request("start", question="Hi", thread="../escape", error=True)
        self.assertFalse((self.root / "escape").exists())
        self.request("status", error=True)
        self.request("start", question="Hi", rounds=0, error=True)
        self.request("start", question="Hi", fault="unknown", error=True)
        self.assertFalse(self.data.exists())
        first = self.request("start", question="hours")
        self.request("start", question="another", error=True)
        self.request("step", head=None, error=True)
        self.request("approve", error=True)
        fd = os.open(self.data / "lesson-1", os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            self.request("step", error=True)
        finally:
            os.close(fd)
        self.assertEqual(self.request("status"), first)


if __name__ == "__main__":
    unittest.main()
