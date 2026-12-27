"""Pure State projection and edit validation. No graph runtime or API key needed."""
import json
from operator import add
from pathlib import Path
import sys
from typing import Annotated, Literal, TypedDict
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lab"))
from flow_debug_state import StateTrace, inspect_state, prepare_update


class State(TypedDict, total=False):
    question: str
    text: str
    counter: int
    score: float
    mode: Literal["simple", "full"]
    enabled: bool
    payload: dict[str, list[int]]
    notes: Annotated[list[str], add]
    apiKey: str
    user_token: str
    private: dict
    preview: str


FLOW = {
    "nodes": [{"id": name, "kind": kind} for name, kind in (
        ("start", "start"), ("split", "fork"), ("nested", "fork"),
        ("x", "agent"), ("y", "python"), ("b", "approval"),
        ("inner", "join"), ("outer", "join"), ("done", "python"), ("end", "end"))],
    "edges": [{"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in (
        ("start", "next", "split"), ("split", "a", "nested"), ("split", "b", "b"),
        ("nested", "x", "x"), ("nested", "y", "y"), ("x", "next", "inner"),
        ("y", "next", "inner"), ("inner", "next", "outer"), ("b", "approve", "outer"),
        ("outer", "next", "done"), ("done", "next", "end"))],
}


def inspect(state, pending=("done",)):
    return inspect_state(state, FLOW, pending, State, lambda s: s.replace("sensitive", "[masked]"))


def update(state, patch, scope="", pending=("done",)):
    return prepare_update(state, FLOW, pending, State, patch, scope)


class DebugStateTest(unittest.TestCase):
    def test_trace_only_shows_public_values_and_actual_writes(self):
        names = ["notes", "info", "preview", "absent"]
        spec = {"state_fields": [{"name": k, "reducer": "add" if k == "notes" else "replace"}
                                 for k in names]}
        trace = StateTrace(spec, lambda text: text.replace("marker", "[hidden]"))
        access = {"reads": names, "writes": ["notes", "absent"]}
        state = {"notes": ["first"], "info": {"api_key": "do not show"}, "preview": "marker" + "x" * 800}
        update = {"notes": ["second"], "_updates": {}, "other": "unknown", "trace": []}
        result = trace.delta(state, update, {"notes": add}, access)
        reads = result["reads"]["values"]
        self.assertEqual(reads["absent"], {"unset": True})
        self.assertEqual(reads["info"], {"hidden": True})
        self.assertTrue(reads["preview"]["preview"].startswith("[hidden]"))
        self.assertEqual(result["writes"]["values"], {"notes": {
            "before": {"value": ["first"]}, "after": {"value": ["first", "second"]}}})
        self.assertEqual(state["notes"], ["first"])
        self.assertNotIn("marker", json.dumps(result))

    def test_initial_state_and_text_revision(self):
        state = {"question": "Когда?", "ticket_id": "internal", "trace": []}
        row, = inspect(state, ["split"])
        self.assertEqual(row["values"], {"question": "Когда?"})
        self.assertEqual(set(row["editable"]), {"question", "text"})
        self.assertEqual(update(state, {"question": "Где?"}), {"question": "Где?"})
        self.assertEqual(update(state, {"text": "Январь"}), {"text": "Январь", "revision": 1, "review": None})
        self.assertEqual(inspect(state, [])[0]["editable"], [])
        with self.assertRaises(ValueError):
            update(state, {"text": "changed"}, pending=[])

    def test_initialize_optional_fields_before_their_first_update(self):
        spec = {**FLOW, "state_fields": [
            {"name": "score", "type": "float", "reducer": "replace"},
            {"name": "enabled", "type": "bool", "reducer": "replace"},
            {"name": "notes", "type": "list[str]", "reducer": "add"},
        ]}
        row, = inspect_state({}, spec, ["done"], State, lambda s: s)
        self.assertEqual(set(row["editable"]), {"text", "score", "enabled"})
        patch = prepare_update({}, spec, ["done"], State, {"score": 2, "enabled": False})
        self.assertIs(type(patch["score"]), float)
        self.assertIs(patch["enabled"], False)
        for invalid in [{"score": True}, {"enabled": 3}, {"notes": []}]:
            with self.assertRaises(ValueError):
                prepare_update({}, spec, ["done"], State, invalid)

    def test_branch_edit_replaces_a_typed_reducer_snapshot_without_reapplying_the_reducer(self):
        spec = {**FLOW, "state_fields": [{"name": "notes", "type": "list[str]", "reducer": "add"}]}
        state = {"notes": ["old"]}
        row, = inspect_state(state, spec, [], State, lambda s: s, branching=True)
        self.assertIn("notes", row["editable"])
        change = prepare_update(state, spec, [], State, {"notes": ["new"]}, branching=True)
        self.assertEqual(change, {"notes": ["new"]})
        with self.assertRaises(ValueError):
            prepare_update(state, spec, [], State, {"notes": [42]}, branching=True)

    def test_only_declared_json_values_are_editable(self):
        state = {"question": "q", "text": "a", "counter": 3, "score": 1.5, "enabled": False,
                 "mode": "simple", "payload": {"numbers": [3]}, "revision": 3, "notes": ["old"],
                 "status": "running", "visits": {"a": 2}, "review": None, "route": "next"}
        changes = {"counter": 4, "score": 2.5, "enabled": True, "mode": "full", "payload": {"numbers": [1, 2]}}
        self.assertEqual(update(state, changes), changes)
        row, = inspect(state)
        self.assertEqual(set(row["editable"]), {"question", "text", *changes})
        self.assertEqual(row["values"]["notes"], ["old"])
        for invalid in (
            {}, {"visits": {}}, {"unknown": "x"}, {"revision": 8}, {"notes": ["new"]}, {"counter": True},
            {"counter": 2**53}, {"score": float("nan")}, {"score": float("inf")}, {"payload": {"a": [False]}},
            {"payload": {"api_key": [1]}}, {"enabled": 1}, {"mode": "other"}, {"question": "Q" * 513},
            {"text": " "}, {"text": "x" * 65537}, {"text": "\0"}, {"text": "\udc00"}, {"text": "a"},
            {"text": "unchanged?", "route": "other"}, {"review": None},
        ):
            with self.subTest(field=next(iter(invalid), None)), self.assertRaises(ValueError):
                update(state, invalid)

    def test_nested_edits_only_affect_the_target_slot(self):
        def part(data, visits=None):
            return {"values": data, "visits": visits or {}, "exhausted": False}

        pending = ["x", "y", "b"]
        state = {"question": "orig", "text": "initial", "visits": {"split": 1}, "revision": 1,
                 "_updates": {
                     "a": part({"text": "first", "revision": 2}, {"nested": 1}),
                     "nested:x": part({"text": "second", "revision": 3}, {"x": 1}),
                     "b": {**part({"text": "sibling"}), "pause": {"draft": "sibling"}},
                 }}
        root, x, y, b = inspect(state, pending)
        self.assertEqual([x["path"], y["path"], b["path"]], [["a", "x"], ["a", "y"], ["b"]])
        self.assertEqual(x["values"]["visits"], {"split": 1, "nested": 1, "x": 1})
        self.assertEqual(y["values"]["text"], "first")
        self.assertEqual(x["values"]["text"], "second")
        self.assertEqual(root["editable"], [])
        self.assertEqual(b["editable"], [])
        for scope in ("", "b", "inactive"):
            with self.assertRaises(ValueError):
                update(state, {"text": "new"}, scope, pending)
        delta = update(state, {"text": "new"}, "x", pending)
        self.assertEqual(delta, {"_updates": {"nested:x": part({"text": "new", "revision": 4, "review": None},
                                                               {"x": 1})}})
        self.assertEqual(state["_updates"]["nested:x"]["values"]["text"], "second")
        initial = update(state, {"text": "other"}, "y", pending)
        self.assertEqual(initial["_updates"]["nested:y"], part({"text": "other", "revision": 3, "review": None}))

    def test_projection_hides_secrets_and_omits_unsupported_values(self):
        state = {"question": "hello", "apiKey": "hidden", "user_token": "hidden", "ticket_id": "hidden",
                 "last_resume_id": "hidden", "extra": "hidden", "metadata": {"source": "hidden"},
                 "private": {"nested": {"password": "hidden"}}, "trace": [{"text": "hidden"}],
                 "preview": "sensitive", "score": float("nan"), "notes": [object()]}
        row, = inspect(state)
        self.assertEqual(row["values"], {"question": "hello", "preview": "[masked]"})
        self.assertNotIn("preview", row["editable"])
        for key in ("apiKey", "extra", "user_token", "private", "last_resume_id", "trace"):
            with self.assertRaises(ValueError):
                update(state, {key: "x"})

    def test_large_values_are_bounded_and_not_editable_as_previews(self):
        state = {"question": "hello", "text": "🌳" * 65536, "preview": "🌴" * 65536}
        rows = inspect(state, ["x", "y", "b"])
        self.assertLessEqual(len(json.dumps(rows, ensure_ascii=False).encode()), 1024 * 1024)
        self.assertIn("preview", rows[1]["truncated"])
        self.assertNotIn("preview", rows[1]["editable"])
        with self.assertRaises(ValueError):
            update(state, {"preview": "a"}, "x", pending=["x", "y", "b"])


if __name__ == "__main__":
    unittest.main()
