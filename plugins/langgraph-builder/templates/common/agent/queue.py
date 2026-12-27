"""One durable work item per thread, plus an immutable ledger of accepted events."""
from contextlib import asynccontextmanager
import hashlib
import json
import os

from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg import AsyncConnection, sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from .runtime import GRAPH_VERSION, SPEC, valid_decision

# The saver uses unqualified table names. Keep its tables and ours in a
# dedicated schema, even when two generated agents share a database.
SCHEMA = "lgb_" + hashlib.sha256(SPEC["name"].encode()).hexdigest()[:32]
VERSION = hashlib.sha256(json.dumps([GRAPH_VERSION, SPEC], sort_keys=True).encode()).hexdigest()
MAX_CLAIMS = 5


class NotFound(Exception):
    pass


class Conflict(Exception):
    pass


def database_url():
    url = os.getenv("AGENT_DATABASE_URL")
    if not url:
        raise ValueError("Set AGENT_DATABASE_URL to a PostgreSQL connection string")
    return url


def job_timeout():
    timeout = int(os.getenv("AGENT_JOB_TIMEOUT_SECONDS", "86400"))
    if not 1 <= timeout <= 2**31 - 1:
        raise ValueError("AGENT_JOB_TIMEOUT_SECONDS must be a positive 32-bit integer")
    return timeout


@asynccontextmanager
async def connect():
    async with await AsyncConnection.connect(
        database_url(), autocommit=True, prepare_threshold=None, row_factory=dict_row,
        connect_timeout=10,
    ) as db:
        await db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(SCHEMA)))
        yield db


async def migrate():
    async with connect() as db:
        # The saver's migrations include CREATE INDEX CONCURRENTLY. Keep the
        # session lock across setup, outside any application transaction.
        await db.execute("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (SCHEMA,))
        await db.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(SCHEMA)))
        await AsyncPostgresSaver(db).setup()
        async with db.transaction():
            await db.execute("""
                CREATE TABLE IF NOT EXISTS threads (
                    thread_id text PRIMARY KEY,
                    owner_id text NOT NULL,
                    version text NOT NULL,
                    job_id text NOT NULL,
                    status text NOT NULL DEFAULT 'queued',
                    result jsonb NOT NULL DEFAULT '{}',
                    attempts integer NOT NULL DEFAULT 0,
                    available_at timestamptz NOT NULL DEFAULT now(),
                    deadline timestamptz NOT NULL
                );
                CREATE INDEX IF NOT EXISTS runnable_threads ON threads (version, available_at)
                    WHERE status IN ('queued', 'running');
                CREATE TABLE IF NOT EXISTS events (
                    thread_id text REFERENCES threads,
                    event_id text,
                    action text NOT NULL,
                    payload jsonb NOT NULL,
                    PRIMARY KEY (thread_id, event_id)
                );
                CREATE TABLE IF NOT EXISTS replies (id text PRIMARY KEY, body text NOT NULL);
            """)


async def status(db, owner, thread_id):
    row = await (await db.execute(
        "SELECT status, result, attempts FROM threads WHERE thread_id = %s AND owner_id = %s",
        (thread_id, owner),
    )).fetchone()
    if not row:
        raise NotFound
    return {"thread_id": thread_id, "status": row["status"], "attempts": row["attempts"],
            **row["result"]}


async def submit(db, owner, thread_id, event_id, action, payload):
    """Serialize submissions, including concurrent starts and conflicting votes."""
    timeout = job_timeout()
    receipt = {"thread_id": thread_id, "event_id": event_id}
    async with db.transaction():
        created = False
        if action == "start":
            cursor = await db.execute("""
                INSERT INTO threads (thread_id, owner_id, version, job_id, deadline)
                VALUES (%s, %s, %s, %s, now() + make_interval(secs => %s))
                ON CONFLICT DO NOTHING
            """, (thread_id, owner, VERSION, event_id, timeout))
            created = cursor.rowcount == 1
        thread = await (await db.execute(
            "SELECT * FROM threads WHERE thread_id = %s AND owner_id = %s FOR UPDATE",
            (thread_id, owner),
        )).fetchone()
        if not thread:
            raise NotFound
        previous = await (await db.execute(
            "SELECT action, payload FROM events WHERE thread_id = %s AND event_id = %s",
            (thread_id, event_id),
        )).fetchone()
        if previous:
            if previous != {"action": action, "payload": payload}:
                raise Conflict
            return {**receipt, "duplicate": True}
        if thread["version"] != VERSION:
            raise Conflict
        if not created:
            result = thread["result"]
            if (action == "resume" and thread["status"] == "waiting"
                    and any(valid_decision(request, payload)
                            for request in result.get("approvals", [result]))):
                job_id = event_id
            elif action == "recover" and thread["status"] == "failed":
                # Preserve the input or the exact approved decision, even if a
                # worker died before it could create the first checkpoint.
                job_id = thread["job_id"]
            else:
                raise Conflict
            await db.execute("""
                UPDATE threads SET job_id = %s, status = 'queued', result = '{}',
                    attempts = 0, available_at = now(), deadline = now() + make_interval(secs => %s)
                WHERE thread_id = %s
            """, (job_id, timeout, thread_id))
        await db.execute("INSERT INTO events VALUES (%s, %s, %s, %s)",
                         (thread_id, event_id, action, Jsonb(payload)))
        return {**receipt, "duplicate": False}


async def claim(db):
    """Close this session after one job. Its advisory lock also guards saver writes."""
    busy = []
    async with db.transaction():
        while True:
            job = await (await db.execute("""
                SELECT t.thread_id, t.attempts, e.action, e.payload,
                       extract(epoch FROM t.deadline - clock_timestamp())::float8 AS remaining
                FROM threads t JOIN events e
                  ON (t.thread_id, t.job_id) = (e.thread_id, e.event_id)
                WHERE t.version = %s AND t.status IN ('queued', 'running')
                  AND t.available_at <= now() AND NOT (t.thread_id = ANY(%s::text[]))
                ORDER BY t.available_at, t.thread_id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
            """, (VERSION, busy))).fetchone()
            if not job:
                return None
            thread_id = job["thread_id"]
            lock = await (await db.execute(
                "SELECT pg_try_advisory_lock(hashtextextended(%s, 1)) AS acquired",
                (SCHEMA + ":" + thread_id,),
            )).fetchone()
            if lock["acquired"]:
                break
            busy.append(thread_id)
        if job["attempts"] < MAX_CLAIMS and job["remaining"] > 0:
            await db.execute("""
                UPDATE threads SET status = 'running', attempts = attempts + 1
                WHERE thread_id = %s
            """, (thread_id,))
        return job


async def finish(db, thread_id, result, *, delay=0, drained=False):
    data = dict(result)
    state = data.pop("status")
    await db.execute("""
        UPDATE threads SET status = %s, result = %s, attempts = attempts - %s,
               available_at = now() + make_interval(secs => %s)
        WHERE thread_id = %s
    """, (state, Jsonb(data), int(drained), delay, thread_id))


async def publish(db, key, body):
    """Reject conflicting bodies. A replay after a lost acknowledgement is safe."""
    await db.execute("INSERT INTO replies VALUES (%s, %s) ON CONFLICT DO NOTHING", (key, body))
    saved = await (await db.execute("SELECT body FROM replies WHERE id = %s", (key,))).fetchone()
    if saved != {"body": body}:
        raise ValueError("Delivery key already used for a different body")
