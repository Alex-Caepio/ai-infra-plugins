"""Prepare an independent toolkit source tree for an explicitly requested run."""
import argparse
import ast
import json
from pathlib import Path
import shutil


QUESTIONS = {
    "chatbot": "What is 4 plus 5? Answer in one sentence.",
    "research-assistant": (
        "Use Calculator exactly once for 173 * 29 + 7. Do not search the web. "
        "Return the numerical result from the tool."
    ),
    "rag-assistant": (
        "Use Database_Search once to check the AcmeTech handbook. "
        "How many paid volunteer days are available? Answer in one sentence."
    ),
    "command-agent": "Demonstrate the command route.",
    "bg-task-agent": "Reply with a short greeting.",
    "langgraph-supervisor-agent": (
        "Please delegate 67 times 19 to the math expert. The expert must use "
        "multiply once. Report its result in one sentence without further delegation."
    ),
    "langgraph-supervisor-hierarchy-agent": (
        "Delegate 47 times 23 to your research expert, who should delegate to "
        "the math expert. The math expert must call multiply once. "
        "Pass the result back to the user without repeating any delegation."
    ),
    "interrupt-agent": "What is my zodiac sign?",
    "knowledge-base-agent": (
        "According to the retrieved documents, how many volunteer days do "
        "AcmeTech employees receive? Cite the document in one sentence."
    ),
    "github-mcp-agent": (
        "Call get_repository once for the example repository glacier/demo. "
        "Report the default branch. This is a read-only local test."
    ),
}


def stage(source: Path, dest: Path):
    source, dest = source.resolve(strict=True), dest.resolve()
    if source == dest or source in dest.parents:
        raise ValueError("Choose a fresh location outside the toolkit checkout")
    root = source / "src"
    registry = root / "agents/agents.py"
    tree = ast.parse(registry.read_bytes())
    names = next({ast.literal_eval(k) for k in stmt.value.keys}
                 for stmt in tree.body if isinstance(stmt, ast.AnnAssign)
                 and isinstance(stmt.target, ast.Name) and stmt.target.id == "agents")
    if names != QUESTIONS.keys():
        raise ValueError(f"Check registry changes before running: {names ^ QUESTIONS.keys()}")
    cases = {}
    for name in sorted(names):
        cases[name] = dict(entry="toolkit_fixture:load", factory=True, factory_args=[name],
                           factory_kwargs={}, environment="venv", input_kind="json",
                           input={"messages": [{"role": "user", "content": QUESTIONS[name]}]})
    cases["interrupt-agent"]["resume"] = "2000-05-04"
    manifest = dest.with_name(dest.name + "-cases.json")
    if manifest.exists():
        raise FileExistsError(manifest)
    dest.mkdir(mode=0o700, parents=True, exist_ok=False)
    for directory in ("agents", "core", "schema"):
        for path in (root / directory).rglob("*.py"):
            if path.is_symlink() or not path.resolve().is_relative_to(source):
                raise ValueError(f"External module: {path.name}")
            target = dest / path.relative_to(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
    shutil.copyfile(Path(__file__).with_name("toolkit_fixture.py"), dest / "toolkit_fixture.py")
    with manifest.open("x", encoding="utf-8") as out:
        json.dump(cases, out, indent=2)
        out.write("\n")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    print(stage(args.checkout, args.target))
