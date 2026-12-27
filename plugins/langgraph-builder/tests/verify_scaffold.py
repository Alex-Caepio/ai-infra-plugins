"""Generate and run all four standalone package styles with the installed libraries."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    binary = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        for kind in ("workflow", "parallel", "chain", "agent"):
            name = "scaffold-" + kind
            spec = {
                "name": name,
                "kind": kind,
                "provider": "deepseek" if kind in ("workflow", "agent") else "fake",
                "goal": "Answer the question. Use the reference where appropriate.",
                "http": kind == "parallel" and importlib.util.find_spec("fastapi") is not None,
            }
            if kind == "workflow":
                spec["steps"] = [
                    {"id": "prepare", "kind": "normalize"},
                    {"id": "reference_data", "kind": "lookup"},
                    {"id": "answer", "kind": "model"},
                    {"id": "finish", "kind": "passthrough"},
                ]

            def call(op, *args):
                command = [str(binary), op, "--project", str(root), "--spec", "-", "--json", *args]
                env = {k: v for k, v in os.environ.items() if k not in (
                    "AI_INFRA_ROOT", "ROOT_DIR", "AI_INFRA_RESTRICT_ROOT"
                )}
                return json.loads(subprocess.check_output(
                    command, input=json.dumps(spec), text=True, env=env, timeout=30
                ))

            plan = call("project-plan")
            assert plan["analysis"]["graphs"], kind
            assert not (root / name).exists()
            created = call("project-create", "--plan-id", plan["plan_id"])
            app = Path(created["target"])
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": temporary,
                "PYTHONPATH": str(app / "src"),
                "PYTHONDONTWRITEBYTECODE": "1",
                "APP_PROVIDER": "fake",
            }
            subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"],
                cwd=app, env=env, check=True, timeout=45,
            )
            result = json.loads(subprocess.check_output(
                [sys.executable, "-m", created["package"], "shipping", "--json"],
                cwd=app, env=env, text=True, timeout=30,
            ))
            assert result["answer"].startswith("Offline: "), kind
            if kind == "agent":
                assert result["tools"] == ["lookup_reference"]
            if kind == "parallel":
                assert len(result["state"]["reviews"]) == 2
            assert call("project-create", "--plan-id", plan["plan_id"])["outcome"] == "already_created"
            print(f"{kind}: generated package, CLI, offline tests and idempotent creation passed", flush=True)


if __name__ == "__main__":
    main()
