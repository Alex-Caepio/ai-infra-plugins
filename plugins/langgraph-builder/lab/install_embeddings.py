"""Install immutable public ONNX and tokenizer data for offline retrieval."""
import argparse
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen

from knowledge_embeddings import FILES, MODEL, REVISION, verify


def install(source=None):
    base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    target = Path(os.environ.get("AI_INFRA_KB_MODEL_DIR") or base / "ai-infra-langgraph/multilingual-e5-small")
    if not target.is_absolute() or target.is_symlink():
        raise SystemExit("Use an absolute, non-symlink model directory.")
    if target.exists():
        verify(target)
        return target
    target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        stage = Path(temp)
        for filename, (remote, _) in FILES.items():
            dest = stage / filename
            if source:
                shutil.copyfile(source / filename, dest)
            else:
                url = f"https://huggingface.co/{MODEL}/resolve/{REVISION}/{remote}"
                with urlopen(url, timeout=180) as stream, dest.open("wb") as out:
                    shutil.copyfileobj(stream, out)
        verify(stage)
        stage.rename(target)
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="Local directory with model.onnx and tokenizer.json")
    print(install(parser.parse_args().source))
