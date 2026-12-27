"""Private entrypoint for Workbench commands and the read-only run channel."""
import ast
import json
from pathlib import Path
import sys

# -I excludes both the working directory and the application. This directory
# contains only the three helper modules extracted from the native binary.
sys.path.insert(0, str(Path(__file__).parent))
from knowledge_base import KnowledgeBase, KnowledgeError
from knowledge_embeddings import DIMENSIONS, MODEL_ID, Embeddings
from rag_runtime import chunk_metadata


def bindings(root):
    """Only allow runs to read the immutable versions in the reviewed snapshot."""
    allowed = set()
    for path in root.rglob("builder_rag.py"):
        try:
            for stmt in ast.parse(path.read_bytes()).body:
                if isinstance(stmt, ast.Assign) and any(isinstance(n, ast.Name) and n.id == "DOCUMENTS"
                                                       for n in stmt.targets):
                    ref = ast.literal_eval(stmt.value)
                    if isinstance(ref, dict) and ref.get("backend") == "pgvector":
                        allowed.add(ref["index_version"])
        except (ValueError, KeyError, TypeError, RecursionError, SyntaxError):
            continue
    return allowed


def handle(db, request, allowed=None):
    action = request.get("action")
    version = request.get("index_version")
    if allowed is not None:
        if action not in ("search", "passages") or version not in allowed:
            raise KnowledgeError("Эта версия базы знаний не подключена к проекту.")
    if action == "list":
        return dict(model_id=MODEL_ID, dimensions=DIMENSIONS, collections=db.list_collections())
    if action == "stage":
        return db.stage(request.get("collection"), request.get("documents"))
    if action == "build":
        return db.build(version)
    if action == "search":
        result = db.search(version, request.get("question"), request.get("top_k"), request.get("threshold"))
        if allowed is not None:
            for hit in result["hits"]:
                hit.pop("text", None)
        return result
    if action == "contents":
        return db.contents(version)
    if action == "passages":
        return db.passages(version, request.get("ids"))
    raise KnowledgeError("Неизвестная операция базы знаний.")


def validated_split(documents):
    try:
        return chunk_metadata(documents)
    except ValueError as exc:
        raise KnowledgeError(str(exc)) from exc


def response(db, req, allowed=None):
    try:
        return {"data": handle(db, req, allowed)}
    except KnowledgeError as exc:
        return {"error": str(exc)}
    except Exception:
        pass
    return {"error": "Проверьте PostgreSQL, pgvector и установку локальной модели E5."}


def main():
    config = json.loads(sys.stdin.buffer.readline())
    db = KnowledgeBase(config["url"], config["workspace"], MODEL_ID, DIMENSIONS,
                       Embeddings(config["model_dir"]), validated_split)
    if "request" in config:
        print(json.dumps(response(db, config["request"]), ensure_ascii=False))
        return
    allowed = bindings(Path(config["source"]))
    # In a run fd 1 is the full-duplex Unix socket. The private configuration
    # on stdin is never mixed with requests from the reviewed application.
    with open(1, "rb", closefd=False) as requests:
        while line := requests.readline(128 * 1024):
            if not line.endswith(b"\n"):
                return
            result = response(db, json.loads(line), allowed)
            print(json.dumps(result, ensure_ascii=False, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
