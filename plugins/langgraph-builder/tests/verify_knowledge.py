"""Cross-layer check of the released CLI, private PostgreSQL, E5 and Lab.

Run with the Lab interpreter and the path to the built langgraph-builder.
Uses the installed local model. No credentials, uploads or remote database.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


QUESTION = "Сколько времени есть на возврат товара?"
MISSING = "Какова температура на Луне?"
PASSAGE = "Покупку можно вернуть в магазин в течение четырнадцати суток после получения."
UPDATED = PASSAGE.replace("четырнадцати", "семи")
COLLECTION = "Регламент магазина"


def verify(root, binary):
    workspace = root / "workspace"
    workspace.mkdir()
    env = dict(os.environ, XDG_STATE_HOME=str(root / "state"), AI_INFRA_LAB_PYTHON=sys.executable,
               AI_INFRA_KB_WORKSPACE=str(workspace))
    for key in ("AI_INFRA_ROOT", "ROOT_DIR", "AI_INFRA_RESTRICT_ROOT", "AI_INFRA_APPLICATION_SESSION",
                "AI_INFRA_APPLICATION_DATABASE_URL", "AGENT_DATABASE_URL", "OPENAI_API_KEY", "DEEPSEEK_API_KEY"):
        env.pop(key, None)

    def cli(directory, command, *args, data=None):
        proc = subprocess.run([binary, command, "--project", directory, *args], env=env, text=True,
                              input=json.dumps(data, ensure_ascii=False) if data is not None else None,
                              capture_output=True, timeout=100)
        if proc.returncode:
            raise RuntimeError(f"{command} failed ({proc.returncode}) {proc.stderr[:500]}")
        if command.endswith("-live"):
            events = [json.loads(line) for line in proc.stdout.splitlines()]
            assert events and events[-1]["type"] == "result", events[-1:]
            return events
        return json.loads(proc.stdout)

    def knowledge(action, **options):
        return cli(workspace, "application-knowledge", data=dict(action=action, **options))

    def publish(text):
        version = knowledge("stage", collection=COLLECTION, documents=[{"name": "Покупки.md", "text": text}])
        assert version["dimensions"] == 384 and "multilingual-e5" in version["model_id"]
        assert version["documents"] == [{"name": "Покупки.md", "bytes": len(text.encode())}]
        assert version["total_chunks"] == 1
        built = knowledge("build", index_version=version["index_version"])
        assert built["current"] and built["ready"] and built["indexed_chunks"] == 1
        return built

    def stop():
        assert cli(workspace, "application-postgres", "--stop")["stopped"]

    def inspect():
        info = cli(app, "project-inspect", "--backend", "ast", "--json")
        graph = next(g for g in info["graphs"] if g["kind"] == "StateGraph")
        return info["revision"], graph

    def request(question, run_id):
        revision, graph = inspect()
        assert graph["rag"]["index_version"] == pinned
        entry = graph["runtime_entry"]
        return dict(revision=revision, entry=entry["entry"], factory=entry["factory"],
                    factory_args=[], factory_kwargs={}, input=question, input_kind="text",
                    environment="lab", run_id=run_id, trusted=True)

    def db(action, **options):
        return cli(workspace, "application-db", data=dict(action=action, project=str(app), **options))

    def check_answer(state):
        assert state["index_version"] == pinned and state["status"] == "found"
        assert state["context_ids"] == state["citations"] == ["c1"]
        assert state["text"] == PASSAGE + " [1]"
        assert state["hits"][0]["doc_id"] == "Покупки.md" and "text" not in state["hits"][0]

    try:
        # None of the tokens present in this natural question occur in its source.
        def words(text):
            return set(re.findall(r"\w+", text.lower()))

        assert words(QUESTION).isdisjoint(words(PASSAGE))
        assert not knowledge("list")["collections"]
        version = publish(PASSAGE)
        pinned = version["index_version"]
        search = dict(index_version=pinned, top_k=1, threshold=.8)
        hit = knowledge("search", question=QUESTION, **search)
        miss = knowledge("search", question=MISSING, **search)
        assert hit["status"] == "found" and hit["hits"][0]["text"] == PASSAGE
        assert miss["status"] == "empty" and miss["excluded"][0]["reason"] == "threshold"
        print(f"E5 cosine similarity, disjoint words {hit['hits'][0]['score']:.3f}, "
              f"unrelated question {miss['excluded'][0]['score']:.3f}", flush=True)

        spec = dict(name="knowledge-store", kind="workflow", provider="fake", goal="Answer with sources")
        plan = cli(workspace, "project-plan", "--spec", "-", "--json", data=spec)
        created = cli(workspace, "project-create", "--spec", "-", "--plan-id", plan["plan_id"], "--json", data=spec)
        app = Path(created["target"])
        revision, graph = inspect()
        action = dict(kind="insert_rag", graph=graph["id"], backend="pgvector", edge=1,
                      model_id=version["model_id"], dimensions=version["dimensions"],
                      collection=version["collection"], documents=version["documents"],
                      question_field="question", answer_field="text", **search)
        preview = cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=[], action=action))
        changes = [{key: value[key] for key in ("path", "revision", "content")} for value in preview["changes"]]
        cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=changes, plan_id=preview["plan_id"]))
        source = "\n".join(path.read_text() for path in app.rglob("*.py"))
        assert PASSAGE not in source and "postgresql://" not in source and pinned in source

        for question, branch in ((QUESTION, "answer"), (MISSING, "clarify")):
            events = cli(app, "application-lab-live", data=request(question, "live-" + branch))
            assert events[-1]["data"]["status"] == "completed"
            starts = [event["node"] for event in events if event["type"] == "node_start"]
            assert starts == ["prepare", "retrieve", branch] + (["finish"] if branch == "answer" else []), starts
            calls = [e for e in events if e["type"] == "call_start" and e["call_kind"] == "model"]
            state = events[-1]["data"]["state"]
            if branch == "answer":
                check_answer(state)
                assert len(calls) == 1
            else:
                assert not calls and not state["citations"] and not state["context_ids"]
                assert state["status"] == "empty" and "Уточните" in state["text"]
        print("Generated Lab graph, cited answer and zero-call clarification passed", flush=True)

        # Pause inside the answer after retrieval committed. A second version
        # can become current while approval is pending, then PostgreSQL restarts.
        nodes = app / "src" / created["package"] / "nodes.py"
        signature = "def model_answer(state: State):"
        source = nodes.read_text()
        assert signature in source
        nodes.write_text(source.replace(signature, signature + """
    from langgraph.types import interrupt
    interrupt({"selected": state["context_ids"]})"""))
        run_id = "kb-durable"
        options = dict(request(QUESTION, run_id), mode="lab", graph_id=inspect()[1]["id"])
        assert db("submit", request=options)["status"] == "queued"
        job = dict(options, workspace=str(workspace))
        paused = cli(app, "application-durable-live", data=job)[-1]["data"]
        assert paused["status"] == "waiting" and paused["state"]["index_version"] == pinned
        updated = publish(UPDATED)
        assert updated["index_version"] != pinned
        stop()
        versions = knowledge("list")["collections"]
        assert [row["index_version"] for row in versions if row["current"]] == [updated["index_version"]]
        assert knowledge("contents", index_version=pinned)["chunks"][0]["text"] == PASSAGE
        assert knowledge("contents", index_version=updated["index_version"])["chunks"][0]["text"] == UPDATED
        interrupt_id, = db("events", run_id=run_id)["run"]["pending"]
        assert db("resume", run_id=run_id, interrupt_id=interrupt_id, value=True)["status"] == "queued"
        resumed = cli(app, "application-durable-live", data=job)[-1]["data"]
        assert resumed["status"] == "completed"
        check_answer(resumed["state"])
        history = db("events", run_id=run_id)
        starts = [row["event"]["node"] for row in history["events"] if row["event"]["type"] == "node_start"]
        assert starts.count("retrieve") == 1 and starts[-1] == "finish"
        # A fresh execution must still use the version bound in the source.
        nodes.write_text(source)
        again = cli(app, "application-lab-live", data=request(QUESTION, "pinned"))
        check_answer(again[-1]["data"]["state"])
        print("PostgreSQL restart, original passages, checkpoint and single retrieval passed")

        # Migrate the real saved graph. No knowledge reader should be started
        # on the direct route, even with a published PostgreSQL binding.
        revision, graph = inspect()
        action = dict(kind="configure_rag", graph=graph["id"], strategy="agentic")
        preview = cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=[], action=action))
        changes = [{key: value[key] for key in ("path", "revision", "content")} for value in preview["changes"]]
        cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=changes, plan_id=preview["plan_id"]))
        assert inspect()[1]["rag"]["strategy"] == "agentic"
        pid, = (root / "state").rglob("postmaster.pid")
        stop()
        direct = cli(app, "application-lab-live", data=request("Привет!", "direct"))
        assert not pid.exists()
        assert direct[-1]["data"]["state"]["status"] == "answered_direct"
        assert all(e.get("call_kind") != "tool" and e.get("node") != "retrieve" for e in direct)
        search_events = cli(app, "application-lab-live", data=request(QUESTION, "search"))
        assert pid.exists()
        check_answer(search_events[-1]["data"]["state"])
        assert [e["name"] for e in search_events if e["type"] == "call_start"
                and e["call_kind"] == "tool"] == ["search_knowledge"]
        print("Agentic direct without PostgreSQL and on-demand semantic tool invocation passed")

        # Turn an existing Agentic graph into an interactive one and restart
        # the database between the empty search and the human's new query.
        revision, graph = inspect()
        action = dict(kind="configure_rag", graph=graph["id"], interactive=True)
        preview = cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=[], action=action))
        changes = [{key: value[key] for key in ("path", "revision", "content")} for value in preview["changes"]]
        cli(app, "project-edit", "--json", data=dict(base_revision=revision, changes=changes, plan_id=preview["plan_id"]))
        run_id = "kb-clarification"
        options = dict(request(MISSING, run_id), mode="lab", graph_id=inspect()[1]["id"])
        job = dict(options, workspace=str(workspace))
        assert db("submit", request=options)["status"] == "queued"
        waiting = cli(app, "application-durable-live", data=job)[-1]["data"]
        assert waiting["status"] == "waiting" and waiting["state"]["rag_decision"] == "clarify"
        stop()
        page = db("events", run_id=run_id)
        interrupt_id, = page["run"]["pending"]
        question, = [e["event"] for e in page["events"] if e["event"]["type"] == "interrupt"]
        assert question["node"] == "clarify" and question["interrupt_id"] == interrupt_id
        assert question["value"]["original_question"] == MISSING
        for invalid in ("   ", "a" * 10001, True, {"cancel": 1}):
            try:
                db("resume", run_id=run_id, interrupt_id=interrupt_id, value=invalid)
            except RuntimeError:
                assert db("events", run_id=run_id)["run"]["status"] == "waiting"
            else:
                raise AssertionError("Invalid input accepted")
        assert db("resume", run_id=run_id, interrupt_id=interrupt_id, value=QUESTION)["status"] == "queued"
        resumed = cli(app, "application-durable-live", data=job)[-1]["data"]
        assert resumed["status"] == "completed"
        state = resumed["state"]
        check_answer(state)
        assert state["rag_original_question"] == MISSING
        assert state["rag_clarification"] == state["question"] == state["rag_query"] == QUESTION
        assert state["rag_attempts"] == 1
        starts = [row["event"]["node"] for row in db("events", run_id=run_id, after=page["cursor"])["events"]
                  if row["event"]["type"] == "node_start"]
        assert starts == ["clarify", "retrieve", "answer", "finish"], starts
        print("Interactive RAG: one interrupt, restart, invalid reply rejection, pinned search and answer passed")
    finally:
        cli(workspace, "application-postgres", "--stop")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="lgb-kb-") as workdir:
        verify(Path(workdir), Path(sys.argv[1]).resolve())
