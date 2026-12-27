"""Generate both apps with the actual CLI and exercise them in separate processes."""

from importlib.util import find_spec
import json
from pathlib import Path
import subprocess
import sys
import tempfile

PLUGIN = Path(__file__).resolve().parents[1]
BINARY = (PLUGIN / "bin/langgraph-builder").resolve()
EXAMPLE = json.loads((PLUGIN / "support-reply.json").read_bytes())


def invoke(*args, cwd):
    return json.loads(subprocess.check_output(args, cwd=cwd, timeout=60))


def verify(root, template, rebuilt):
    spec = {**EXAMPLE, "name": template, "template": template}
    spec_file = root / "input.json"
    spec_file.write_text(json.dumps(spec))
    options = ["--project", root, "--spec", spec_file, "--json"]
    plan = invoke(BINARY, "plan", *options, cwd=root)
    if rebuilt and invoke(rebuilt, "plan", *options, cwd=root) != plan:
        raise RuntimeError(f"Stale packaged generator for {template}")
    result = invoke(BINARY, "create", *options, "--plan-id", plan["plan_id"], cwd=root)
    directory = root / "agents" / template
    assert Path(result["target"]) == directory and result["outcome"] == "created"
    assert list((directory / "tests").glob("test_*.py")), "No generated tests"
    subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests", "-v"],
                   cwd=directory, check=True, timeout=120)

    if find_spec("langchain_ollama"):
        subprocess.run([sys.executable, "-B", PLUGIN / "tests/verify_chat.py"],
                       cwd=directory, check=True, timeout=60)
    for provider in ("openai", "deepseek"):
        if find_spec("langchain_" + provider):
            subprocess.run([sys.executable, "-B", PLUGIN / "tests/verify_provider.py", provider],
                           cwd=directory, check=True, timeout=60)

    def app(action, *args):
        return invoke(sys.executable, "-B", "-m", "agent", action, "--thread-id", "T1",
                      *args, cwd=directory)

    first = app("start", "--question", "What are the store hours?")
    assert first == app("status")
    if template == "review-team":
        assert first["status"] == "waiting" and first["revision"] == 2
        reply = app("resume", "--interrupt-id", first["interrupt_id"],
                    "--revision", str(first["revision"]), "--decision", "approve")
        assert reply["status"] == "published" and reply["text"] == first["text"]
    else:
        assert first["status"] == "completed" and "09:00" in first["text"]
    checked = invoke(BINARY, "check", "--project", root, "--name", template, cwd=root)
    assert checked["issues"] == [] and checked["changed_files"] == []
    print(f"Verified {template} across processes")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        for template in ("review-team", "tool-loop"):
            verify(Path(tmp), template, Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else None)
