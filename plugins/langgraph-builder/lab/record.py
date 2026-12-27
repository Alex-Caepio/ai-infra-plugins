"""Rebuild the offline Lab examples from the same Python runner used for live steps."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

LAB = Path(__file__).resolve().parent
RECORDINGS = LAB / "recordings.json"


def normalize(frames):
    ids = {frame["id"]: f"step-{i}" for i, frame in enumerate(frames)}
    for i, frame in enumerate(frames):
        frame["id"] = ids[frame["id"]]
        if frame["parent"] is not None:
            frame["parent"] = ids[frame["parent"]]
        if frame.get("interrupt"):
            frame["interrupt"]["id"] = f"decision-{i}"
    return frames


def capture(template, scenarios):
    question = "hours" if template == "tool-loop" else "Как уточнить срок возврата?"
    with TemporaryDirectory() as tmp:
        root = Path(tmp)
        shutil.copyfile(LAB / "runner.py", root / "runner.py")
        (root / "agent").mkdir()
        for group in ("common", template):
            source = LAB.parent / "templates" / group / "agent"
            for path in source.glob("*.py"):
                shutil.copyfile(path, root / "agent" / path.name)

        def invoke(directory, action, **inputs):
            request = dict(template=template, thread="demo", action=action, **inputs)
            output = subprocess.check_output(
                [sys.executable, "-I", "-B", root / "runner.py", directory],
                cwd=root, env={}, input=json.dumps(request).encode(), timeout=45,
            )
            result = json.loads(output)
            if "error" in result:
                raise RuntimeError(f"{template} {action}: {result['error']}")
            return result

        records = {}
        for scenario in scenarios:
            directory = root / scenario
            directory.mkdir()
            fault = scenario if scenario in ("transient", "timeout", "failure") else "none"
            first = invoke(directory, "start", question=question,
                           rounds=1 if scenario == "short" else 3, fault=fault)
            result = invoke(directory, "run", head=first["head"])
            records[scenario] = normalize(result["frames"])
            if scenario == "failure":
                assert result["status"] == "failed"
                followups = {"recover": {}}
            elif scenario == "normal" and template == "review-team":
                assert result["status"] == "waiting"
                followups = {"approve": {}, "reject": {}}
            elif scenario == "normal":
                assert result["status"] == "finished"
                followups = {"fork": {"checkpoint": first["head"], "value": "returns"}}
            else:
                assert result["status"] == "finished"
                continue
            # Each continuation starts from the same closed SQLite checkpoint.
            for action, options in followups.items():
                branch = shutil.copytree(directory, root / action)
                final = invoke(branch, action, head=result["head"], **options)
                if final["status"] == "ready":
                    final = invoke(branch, "run", head=final["head"])
                assert final["status"] == "finished"
                records["recovery" if action == "recover" else action] = normalize(final["frames"])
        return records


def render(recordings):
    # Keep one frame per line to make changes to example states easy to review.
    templates = []
    for template, scenarios in recordings.items():
        blocks = []
        for name, frames in scenarios.items():
            lines = [json.dumps(frame, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                     for frame in frames]
            blocks.append(f'    "{name}": [\n      ' + ",\n      ".join(lines) + "\n    ]")
        templates.append(f'  "{template}": {{\n' + ",\n".join(blocks) + "\n  }")
    return "{\n" + ",\n".join(templates) + "\n}\n"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Fail if recordings.json is stale")
    args = parser.parse_args()
    content = render({
        "tool-loop": capture("tool-loop", ("normal", "short", "transient", "timeout", "failure")),
        "review-team": capture("review-team", ("normal", "short")),
    })
    if args.check:
        if not RECORDINGS.exists() or RECORDINGS.read_text("utf-8") != content:
            sys.exit("Stale Lab recordings. Run python -B lab/record.py from the plugin directory.")
        print("Verified Lab recordings")
    else:
        RECORDINGS.write_text(content, encoding="utf-8")
