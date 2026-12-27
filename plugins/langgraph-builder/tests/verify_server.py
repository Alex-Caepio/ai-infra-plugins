"""Exercise generated APIs and real workers against a disposable AGENT_DATABASE_URL."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch

from verify_generated import BINARY, EXAMPLE, invoke
from flow_fixture import reviewed_flow

WORKER = [sys.executable, "-B", "-m", "agent", "worker", "--once"]


def parallel_reviews():
    spec = reviewed_flow(offline=True)
    spec["nodes"].extend([
        {"id": "split", "kind": "fork", "label": "Split", "config": {"branches": ["input", "reply"]}},
        {"id": "merge", "kind": "join", "label": "Merge", "config": {"merge": "join"}},
    ])
    spec["layout"].update(split={"x": 152, "y": 170}, merge={"x": 1100, "y": 170})
    spec["edges"] = [e for e in spec["edges"] if e["in"] != "flow"] + [
        {"from": src, "out": out, "to": dst, "in": "flow"} for src, out, dst in [
            ("start", "next", "split"), ("split", "input", "review"), ("split", "reply", "agent"),
            ("agent", "next", "confirm"), ("review", "approve", "merge"), ("review", "reject", "merge"),
            ("confirm", "approve", "merge"), ("confirm", "reject", "confirm"),
            ("confirm", "revise", "agent"), ("merge", "next", "end"),
        ]
    ]
    return spec


def verify(binary, root, template):
    name = f"{template}-{secrets.token_hex(6)}"
    spec_file = root / "input.json"
    if template == "flow-branches":
        spec = parallel_reviews()
    elif template == "flow":
        spec = reviewed_flow(offline=True)
    else:
        spec = {**EXAMPLE, "template": template}
    spec_file.write_text(json.dumps({**spec, "name": name}))
    options = ["--project", root, "--spec", spec_file, "--json"]
    plan = invoke(binary, "plan", *options, cwd=root)
    invoke(binary, "create", *options, "--plan-id", plan["plan_id"], cwd=root)
    # Each project has its own agent package.
    subprocess.run([sys.executable, "-B", Path(__file__).resolve(), "--exercise", template],
                   cwd=root / "agents" / name, check=True, timeout=180)


def worker(*, crash=False):
    result = subprocess.run(WORKER, timeout=45)
    assert result.returncode == (47 if crash else 0), result.returncode


def inject(relative, before, extra):
    # Faults only affect the generated test copy. os._exit skips all cleanup.
    path = Path("agent", relative)
    source = path.read_text()
    assert source.count(before) == 1, (path, before)
    path.write_text("import os\n" + source.replace(before, extra + before))


async def replies():
    from agent.queue import connect
    async with connect() as db:
        cursor = await db.execute("SELECT id, body FROM replies ORDER BY id")
        return await cursor.fetchall()


async def restart_after_vote(request):
    # Lose the worker after it reaches the next interrupt and before
    # queue acknowledgement. Replaying the original vote must not pass it.
    inject("worker.py", "    await finish(db, thread_id, result, delay=delay, drained=drained)",
           '    if not os.path.exists("crashed"):\n'
           '        open("crashed", "x").close()\n'
           '        os._exit(47)\n')
    worker(crash=True)
    assert (await request())["status"] == "running"
    worker()
    return await request()


async def contend_and_kill(request):
    # Hold T1 after the receiver commits, before checkpointing. A second worker
    # must skip it and finish T2 while T1's session is still alive.
    inject("nodes.py", '    return {"status": "published"}\n',
           '    if not os.path.exists("delivered"):\n'
           '        import time\n'
           '        open("delivered", "x").close()\n'
           '        time.sleep(90)\n')
    with subprocess.Popen(WORKER) as first:
        try:
            deadline = time.monotonic() + 30
            while not Path("delivered").exists():
                assert first.poll() is None and time.monotonic() < deadline, "No receipt"
                await asyncio.sleep(0.05)
            task = {"event_id": "start-2", "question": "Second request"}
            await request("start", task, thread="T2")
            worker()
            assert (await request(thread="T2"))["status"] == "waiting"
            assert (await request())["status"] == "running"
            assert first.poll() is None
        finally:
            first.kill()


async def check_limits(request):
    """Exhaust two pending events' budgets without wall-clock sleeps."""
    from agent.queue import MAX_CLAIMS, connect

    await request("start", {"event_id": "begin", "question": "Hours?"}, thread="T3")
    async with connect() as db:
        await db.execute("UPDATE threads SET deadline = now() WHERE thread_id = 'T3'")
    worker()
    failed = await request(thread="T3")
    assert failed["status"] == "failed" and failed["error"] == "DeadlineExceeded", failed
    await request("recover", {"event_id": "retry-start"}, thread="T3")
    worker()
    waiting = await request(thread="T3")
    assert waiting["status"] == "waiting", waiting
    await request("resume", {"event_id": "vote", "decision": "reject",
                             "revision": waiting["revision"], "interrupt_id": waiting["interrupt_id"]},
                  thread="T3")
    async with connect() as db:
        await db.execute("UPDATE threads SET status = 'running', attempts = %s WHERE thread_id = 'T3'",
                         (MAX_CLAIMS,))
    worker()
    failed = await request(thread="T3")
    assert failed["status"] == "failed" and failed["error"] == "AttemptsExceeded", failed
    await request("recover", {"event_id": "retry-vote"}, thread="T3")
    worker()
    assert (await request(thread="T3"))["status"] == "rejected"


async def check_retry_and_drain(request):
    from langgraph.runtime import RunControl
    from agent.queue import claim, connect
    from agent.worker import process

    await request("start", {"event_id": "begin", "question": "Hours?"}, thread="T4")
    async with connect() as db:
        job = await claim(db)
        with patch("agent.runtime.load_model", side_effect=ConnectionError("private")):
            await process(db, job, RunControl())
    retry = await request(thread="T4")
    assert retry == {"thread_id": "T4", "status": "queued", "attempts": 1,
                     "error": "ConnectionError"}, retry
    async with connect() as db:
        # Move the backoff into the past without sleeping.
        await db.execute("UPDATE threads SET available_at = now() WHERE thread_id = 'T4'")
        control = RunControl()
        control.request_drain("shutdown")
        await process(db, await claim(db), control)
    drained = await request(thread="T4")
    assert drained["status"] == "queued" and drained["attempts"] == 1, drained
    worker()
    waiting = await request(thread="T4")
    assert waiting["status"] == "waiting" and waiting["attempts"] == 2, waiting


async def exercise(template):
    import httpx
    sys.path.insert(0, str(Path.cwd()))
    from agent.api import create_app

    subprocess.run([sys.executable, "-B", "-m", "unittest", "tests.test_api"],
                   check=True, timeout=30)
    for _ in range(2):
        subprocess.run([sys.executable, "-B", "-m", "agent", "migrate"], check=True, timeout=45)
    keys = {owner: secrets.token_hex(32) for owner in ("alice", "bob")}
    os.environ["AGENT_API_KEYS"] = json.dumps(keys)

    async def request(action=None, payload=None, *, owner="alice", thread="T1", expect=None):
        # A fresh app per request cannot rely on process-local state.
        headers = {"Authorization": f"Bearer {keys[owner]}"}
        transport = httpx.ASGITransport(app=create_app())
        url = f"/threads/{thread}"
        async with httpx.AsyncClient(transport=transport, headers=headers,
                                    base_url="http://test") as client:
            if action:
                response = await client.post(f"{url}/{action}", json=payload)
            else:
                response = await client.get(url)
        assert response.status_code == (expect or (202 if action else 200)), response
        return response.json()

    async def submit_twice(action, event):
        receipts = await asyncio.gather(request(action, event), request(action, event))
        assert sorted(receipt["duplicate"] for receipt in receipts) == [False, True]

    start = {"event_id": "start-1", "question": "What are the store hours?"}
    await submit_twice("start", start)
    await request("start", {**start, "question": "Another question"}, expect=409)
    await request(owner="bob", expect=404)
    assert (await request())["status"] == "queued"

    if template == "flow-branches":
        # A replay must not start another agent invocation after a crash.
        inject("nodes.py", "    agent = create_agent(\n",
               '    import json\n'
               '    with open("calls.jsonl", "a") as log:\n'
               '        print(json.dumps(text), file=log)\n')
        worker()
        pending = await request()
        assert pending["status"] == "waiting", pending
        initial, reply = pending["approvals"]
        assert initial["revision"] == 0 and initial["draft"] == start["question"]
        assert reply["revision"] == 1 and "09:00" in reply["draft"]
        assert [p["branch_path"] for p in (initial, reply)] == [["input"], ["reply"]]

        def vote(pause, event_id, decision="approve"):
            return {"event_id": event_id, "decision": decision, "revision": pause["revision"],
                    "interrupt_id": pause["interrupt_id"]}

        assert not initial["can_revise"] and initial["can_edit"] and reply["can_revise"]
        await request("resume", {**vote(initial, "no-route", "revise"), "comment": "Try again"}, expect=409)
        revision = {**vote(reply, "revise-reply", "revise"), "edited_text": "Edited draft",
                    "comment": "Укажите часовой пояс."}
        await request("resume", revision, owner="bob", expect=404)
        await request("resume", {**revision, "revision": initial["revision"]}, expect=409)
        await submit_twice("resume", revision)
        await request("resume", {**revision, "comment": "Another comment"}, expect=409)
        second = await restart_after_vote(request)
        assert second["status"] == "waiting", second
        unchanged, repeated = second["approvals"]
        assert initial == unchanged and repeated["iteration"] == 2
        assert repeated["interrupt_id"] != reply["interrupt_id"]
        assert repeated["revision"] == reply["revision"] + 2
        assert revision["comment"] in repeated["draft"] and revision["edited_text"] in repeated["draft"]
        assert (await request("resume", revision))["duplicate"] is True
        await request("resume", {**revision, "event_id": "stale"}, expect=409)
        await submit_twice("resume", {**vote(initial, "approve-input"), "edited_text": "New input"})
        worker()
        remaining = await request()
        assert remaining["approvals"] == [repeated], remaining
        await request("resume", vote(repeated, "reject-reply", "reject"))
        worker()
        rejected, = (await request())["approvals"]
        assert rejected["iteration"] == 3 and rejected["draft"] == "Ответ отклонён."
        edit = {**vote(rejected, "approve-reply"), "edited_text": "  Итоговый ответ.\n"}
        await submit_twice("resume", edit)
        await request("resume", {**edit, "edited_text": "Another draft"}, expect=409)
        worker()
        done = await request()
        assert done["status"] == "completed" and "approvals" not in done, done
        assert done["text"] == "New input\n\n" + edit["edited_text"]
        original, revised = map(json.loads, Path("calls.jsonl").read_text().splitlines())
        assert original == start["question"]
        for expected in (original, revision["comment"], revision["edited_text"]):
            assert expected in revised
        assert await replies() == []
    elif template == "flow":
        worker()
        first = await request()
        assert first["status"] == "waiting" and first["node_id"] == "review", first
        assert "09:00" in first["text"] and "trace" not in first
        vote = {"event_id": "approve-1", "decision": "approve", "revision": first["revision"],
                "interrupt_id": first["interrupt_id"]}
        await submit_twice("resume", vote)
        second = await restart_after_vote(request)
        assert second["status"] == "waiting" and second["node_id"] == "confirm", second
        assert second["revision"] == first["revision"]
        assert second["interrupt_id"] != first["interrupt_id"]
        await request("resume", {**vote, "event_id": "stale"}, expect=409)
        await request("resume", {**vote, "event_id": "approve-2",
                                 "interrupt_id": second["interrupt_id"]})
        worker()
        done = await request()
        assert done["status"] == "completed" and done["text"] == first["text"], done
        assert await replies() == []
    elif template == "tool-loop":
        # Stop on the second turn. Replaying turn one would fail the exclusive create.
        inject("adapters.py", "        if isinstance(last, ToolMessage):\n",
               '        if not isinstance(last, ToolMessage):\n'
               '            open("turn-one", "x").close()\n'
               '        elif not os.path.exists("crashed"):\n'
               '            open("crashed", "x").close()\n'
               '            os._exit(47)\n')
        worker(crash=True)
        worker()
        result = await request()
        assert result["status"] == "completed" and "09:00" in result["text"], result
    else:
        worker()
        waiting = await request()
        assert waiting["status"] == "waiting" and waiting["revision"] == 2, waiting
        await request("recover", {"event_id": "recover"}, expect=409)
        decision = {"event_id": "vote", "interrupt_id": waiting["interrupt_id"],
                    "revision": 2, "decision": "approve"}
        await request("resume", decision, owner="bob", expect=404)
        await request("resume", {**decision, "revision": 1}, expect=409)
        await submit_twice("resume", decision)
        await request("resume", {**decision, "decision": "reject"}, expect=409)
        await contend_and_kill(request)
        expected = [{"id": "reply:T1:2", "body": waiting["text"]}]
        assert await replies() == expected
        worker()
        result = await request()
        assert result["status"] == "published" and result["text"] == waiting["text"], result
        assert (await request("resume", decision))["duplicate"] is True
        assert (await request())["status"] == "published"
        await check_limits(request)
        await check_retry_and_drain(request)
        assert await replies() == expected
    assert not Path(".agent-data").exists()
    print(f"Verified server restart for {template}")


if __name__ == "__main__":
    if not os.getenv("AGENT_DATABASE_URL"):
        raise SystemExit("Set AGENT_DATABASE_URL to a disposable PostgreSQL database")
    if sys.argv[1:2] == ["--exercise"]:
        asyncio.run(exercise(sys.argv[2]))
    else:
        with tempfile.TemporaryDirectory() as tmp:
            for template in ("flow", "flow-branches", "review-team", "tool-loop"):
                verify(Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else BINARY, Path(tmp), template)
