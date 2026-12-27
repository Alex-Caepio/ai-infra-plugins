"""One graph at a time per worker. Scale by starting more worker processes."""
import asyncio
import json
import signal
import sys

from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from langgraph.runtime import RunControl
from psycopg import OperationalError

from .model import transient
from .queue import MAX_CLAIMS, claim, connect, finish, publish
from .runtime import run_queued


async def process(db, job, control):
    thread_id = job["thread_id"]
    attempt = job["attempts"] + 1
    delay = 0
    drained = False
    if attempt > MAX_CLAIMS or job["remaining"] <= 0:
        reason = "AttemptsExceeded" if attempt > MAX_CLAIMS else "DeadlineExceeded"
        result = {"status": "failed", "error": reason}
        attempt = job["attempts"]
    else:
        saver = AsyncPostgresSaver(db)

        async def receive(key, body):
            # LangGraph can still be flushing pending writes in a pipeline.
            # Serialize all use of this session with the checkpointer.
            async with saver.lock:
                await publish(db, key, body)

        timeout = asyncio.timeout(job["remaining"])
        try:
            async with timeout:
                result = await run_queued(
                    saver, thread_id, job["action"], job["payload"],
                    control=control, receiver=receive,
                )
        except Exception as exc:
            if db.closed:
                # The lock was lost. Never reconnect to write an old worker's result.
                raise
            error = "DeadlineExceeded" if timeout.expired() else type(exc).__name__
            result = {"status": "failed", "error": error}
            if (not timeout.expired() and attempt < MAX_CLAIMS
                    and (transient(exc) or isinstance(exc, OperationalError))):
                result["status"] = "queued"
                delay = 2 ** (attempt - 1)
        if result["status"] == "unfinished":
            drained = control.drain_requested
            result["status"] = "queued"
    await finish(db, thread_id, result, delay=delay, drained=drained)
    # Do not log questions, generated text, decisions, connection strings or keys.
    print(json.dumps({"thread_id": thread_id, "attempt": attempt, "status": result["status"],
                      "error": result.get("error"), "delay": delay}), flush=True)


async def worker(once=False):
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    control = RunControl()

    def shutdown():
        stop.set()
        control.request_drain("shutdown")

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, shutdown)
    try:
        while not stop.is_set():
            try:
                async with connect() as db:
                    job = await claim(db)
                    if job:
                        await process(db, job, control)
                if once:
                    return
                if job:
                    continue
            except OperationalError:
                if once:
                    raise
                print("Database unavailable, retrying", file=sys.stderr, flush=True)
            try:
                await asyncio.wait_for(stop.wait(), timeout=1)
            except TimeoutError:
                pass
    finally:
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.remove_signal_handler(sig)
