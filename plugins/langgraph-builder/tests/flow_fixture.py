"""One diagram shared by the isolated Lab and PostgreSQL restart checks."""
import json
from pathlib import Path


def reviewed_flow(offline=False):
    spec = json.loads((Path(__file__).resolve().parents[1] / "support.flow.json").read_bytes())
    # Two approval nodes share the same draft revision. Only the interrupt ID
    # distinguishes a fresh vote from a replay on another step.
    if offline:
        model = next(n for n in spec["nodes"] if n["kind"] == "model")
        model["config"] = {"provider": "fake", "model": "fake"}
    next(e for e in spec["edges"] if e["from"] == "agent")["to"] = "review"
    for index, (node, target) in enumerate([("review", "confirm"), ("confirm", "end")]):
        spec["layout"][node] = {"x": 600 + index * 350, "y": 170}
        spec["nodes"].append({"id": node, "kind": "approval", "label": node,
                              "config": {"prompt": "Проверка " + node}})
        for out, to in (("approve", target), ("reject", "end")):
            spec["edges"].append({"from": node, "out": out, "to": to, "in": "flow"})
    spec["layout"]["end"]["x"] = 1300
    return spec
