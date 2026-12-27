"""Run a new Rust process and isolated Python interpreter on each editor action."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from flow_fixture import reviewed_flow

BINARY = Path(os.getenv("BUILDER_BIN", Path(__file__).resolve().parents[1] / "bin/langgraph-builder")).resolve()


class FlowLabTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name)
        self.project = home / "project"
        self.project.mkdir()
        self.env = {"HOME": str(home), "AI_INFRA_LAB_PYTHON": sys.executable}
        self.spec = reviewed_flow()

    def call(self, action, error=False, **params):
        payload = {"template": "flow", "spec": self.spec, "thread_id": "alpha",
                   "action": action, **params}
        result = subprocess.run([BINARY, "lab", "--project", self.project], env=self.env,
                                input=json.dumps(payload, ensure_ascii=False), text=True,
                                capture_output=True, timeout=40)
        self.assertEqual(result.returncode, 1 if error else 0, result.stderr or result.stdout)
        return json.loads(result.stderr if error else result.stdout)

    def test_state_schema_in_builtin_lab_and_restarted_debugger(self):
        self.spec["state_access"] = {
            "agent": {"reads": ["question", "ready"], "writes": ["attempts", "history", "labels"]},
        }
        self.spec["state_fields"] = [
            {"name": "attempts", "type": "int", "reducer": "add"},
            {"name": "history", "type": "list[AnyMessage]", "reducer": "add_messages"},
            {"name": "ready", "type": "bool", "reducer": "replace"},
            {"name": "labels", "type": "dict[str, int]", "reducer": "merge"},
        ]

        def debug(action, **params):
            payload = {"template": "flow", "spec": self.spec, "thread_id": "test-schema",
                       "action": action, "debug": params}
            if action == "start":
                payload["question"] = "Example"
            result = subprocess.run([BINARY, "flow-lab-live", "--project", self.project], env=self.env,
                                    input=json.dumps(payload), text=True, capture_output=True, timeout=40)
            self.assertEqual(result.returncode, 0, result.stderr)
            event = json.loads(result.stdout.splitlines()[-1])
            self.assertEqual(event["type"], "result", event)
            return event["data"]

        paused = debug("start", mode="pause", breakpoints=[])["debug"]
        row = paused["scopes"][0]
        self.assertIn("ready", row["editable"])
        self.assertNotIn("attempts", row["editable"])
        self.assertEqual(row["values"]["attempts"], 0)
        self.assertEqual(row["values"]["labels"], {})
        self.assertEqual(row["values"]["history"], [])
        edited = debug("edit", checkpoint_id=paused["checkpoint_id"], patch={"ready": True})
        self.assertTrue(edited["debug"]["scopes"][0]["values"]["ready"])
        self.assertEqual(debug("status"), edited)
        stepped = debug("recover", mode="step", breakpoints=[], checkpoint_id=edited["debug"]["checkpoint_id"])
        row = stepped["debug"]["scopes"][0]["values"]
        delta = stepped["trace"][0]["state_delta"]
        self.assertEqual(delta["reads"]["values"]["ready"], {"value": True})
        self.assertEqual(delta["writes"]["values"]["attempts"]["before"], {"value": 0})
        for field in ("attempts", "history", "labels", "text"):
            self.assertEqual(delta["writes"]["values"][field]["after"], {"value": row[field]})
        self.assertEqual(row["attempts"], 1)
        self.assertEqual(row["labels"], {"agent": 1})
        self.assertTrue(row["history"][0]["id"])
        self.assertEqual(debug("status"), stepped)
        self.assertEqual(debug("threads")["threads"], ["test-schema"])
        self.spec["state_access"]["agent"]["reads"].pop()
        self.assertEqual(debug("threads")["threads"], [])
        self.spec["state_fields"][0]["reducer"] = "replace"
        self.assertEqual(debug("threads")["threads"], [])
        self.assertEqual(self.call("start", question="Hi")["status"], "waiting")

    def test_isolated_model_and_resume(self):
        self.assertEqual(self.call("threads"), {"live": True, "threads": []})
        first = self.call("start", question="Какие часы работы?")
        self.assertEqual(first["status"], "waiting")
        self.assertEqual(first["node_id"], "review")
        self.assertIn("09:00", first["text"])
        self.assertEqual([item["kind"] for item in first["trace"][0]["calls"]], ["model", "tool", "model"])
        self.assertEqual(list(self.project.iterdir()), [])
        self.spec["layout"]["agent"]["x"] += 8
        self.spec["nodes"].reverse()
        self.spec["edges"].reverse()
        self.assertEqual(self.call("threads")["threads"], ["alpha"])
        self.assertEqual(self.call("status"), first)
        vote = dict(decision="approve", revision=first["revision"], interrupt_id=first["interrupt_id"])
        second = self.call("resume", **vote)
        self.assertEqual(second["node_id"], "confirm")
        self.assertNotEqual(second["interrupt_id"], first["interrupt_id"])
        self.assertEqual(self.call("resume", error=True, **vote)["code"], "LAB_ACTION")
        done = self.call("resume", decision="reject", revision=second["revision"],
                         interrupt_id=second["interrupt_id"])
        self.assertEqual(done["status"], "rejected")
        self.assertEqual([step["out"] for step in done["trace"]], ["next", "approve", "reject"])
        self.assertEqual(self.call("status"), done)
        branch = self.call("fork", parent_id="alpha", thread_id="beta", question="Как сделать возврат?")
        self.assertIn("номер заказа", branch["text"])
        self.assertEqual(branch["node_id"], "review")
        self.assertEqual(self.call("status"), done)
        self.call("fork", parent_id="alpha", thread_id="beta", question="Duplicate", error=True)
        agent = next(n for n in self.spec["nodes"] if n["kind"] == "agent")
        agent["config"]["instructions"] = "Измени ход работы."
        self.assertEqual(self.call("threads")["threads"], [])
        self.call("status", error=True)

    def test_disallow_untrusted_fields_and_bad_routes(self):
        self.call("lesson", error=True)
        self.call("threads", python="/tmp/custom", error=True)
        self.call("start", question="x", thread_id="../elsewhere", error=True)
        self.spec["edges"].pop()
        self.assertEqual(self.call("threads", error=True)["code"], "SPEC_INVALID")

    def test_project_code_and_config_follow_the_same_checkpoint_revision(self):
        def invoke(op, *flags, payload=None):
            result = subprocess.run([BINARY, op, "--project", self.project, *flags], env=self.env,
                                    input=json.dumps(payload or self.spec), text=True,
                                    capture_output=True, timeout=40)
            self.assertEqual(result.returncode, 0, result.stderr)
            if op == "flow-lab-live":
                terminal = json.loads(result.stdout.splitlines()[-1])
                self.assertEqual(terminal["type"], "result", terminal)
                return terminal["data"]
            return json.loads(result.stdout)

        plan = invoke("plan", "--spec", "-", "--json")
        invoke("create", "--spec", "-", "--plan-id", plan["plan_id"], "--json")
        project = self.project / "agents" / self.spec["name"]
        tools = project / "agent/tools.py"
        changed = tools.read_text().replace("09:00", "11:30")
        tools.write_text(changed)
        settings = project / "agent.json"
        doc = json.loads(settings.read_text())
        next(n for n in doc["nodes"] if n["id"] == "review")["config"]["prompt"] = "Новый вопрос"
        settings.write_text(json.dumps(doc))

        def lab(action, **options):
            info = invoke("flow-project", "--json")
            return invoke("flow-lab-live", payload={
                "action": action, "template": "flow", "spec": self.spec,
                "project_revision": info["revision"], **options,
            })

        draft = lab("start", thread_id="one", question="hours")
        self.assertIn("11:30", draft["text"])
        self.assertEqual(draft["prompt"], "Новый вопрос")
        self.assertEqual(lab("threads")["threads"], ["one"])
        self.assertEqual(self.call("threads")["threads"], [])
        tools.write_text(changed.replace("11:30", "12:45"))
        self.assertEqual(lab("threads")["threads"], [])
        tools.write_text(changed)
        self.assertEqual(lab("status", thread_id="one"), draft)

    def test_expansion_error_is_distinct_from_an_existing_thread(self):
        self.spec["nodes"].append({"id": "expand", "kind": "prompt", "label": "Repeat",
                                   "config": {"template": "{question}" * 150}})
        self.spec["layout"]["expand"] = {"x": 1, "y": 2}
        next(e for e in self.spec["edges"] if e["from"] == "start")["to"] = "expand"
        self.spec["edges"].append({"from": "expand", "out": "next", "to": "agent", "in": "flow"})
        response = self.call("start", error=True, question="z" * 512)
        self.assertIn("65 536", response["message"])


if __name__ == "__main__":
    unittest.main()
