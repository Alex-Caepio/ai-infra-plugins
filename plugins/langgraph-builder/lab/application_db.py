"""PostgreSQL job ledger, checkpoint schema and replayable application trace."""
import asyncio
import hashlib
import json
import os
import sys
import time
from contextlib import asynccontextmanager, contextmanager

from psycopg import Connection, AsyncConnection, sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

MAX_ATTEMPTS = 5
ACTIVE = ("queued", "running")


def schema_for(workspace):
    digest = hashlib.sha256(f"{os.getuid()}:{workspace}".encode()).hexdigest()
    return "lgb_native_" + digest[:32]


def lock_key(schema, run_id):
    return schema + ":" + run_id


@contextmanager
def connect(url, schema):
    with Connection.connect(url, autocommit=True, prepare_threshold=None,
                            row_factory=dict_row, connect_timeout=8) as db:
        db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        yield db


@asynccontextmanager
async def async_connect(url, schema):
    async with await AsyncConnection.connect(url, autocommit=True, prepare_threshold=None,
                                             row_factory=dict_row, connect_timeout=8) as db:
        await db.execute(sql.SQL("SET search_path TO {}").format(sql.Identifier(schema)))
        yield db


async def migrate(url, schema):
    async with async_connect(url, schema) as db:
        # A blocking advisory-lock query holds a transaction snapshot while
        # waiting. That can deadlock with the saver's CREATE INDEX CONCURRENTLY.
        # Poll in autocommit so competing initializers hold no waiting snapshot.
        async with asyncio.timeout(25):
            while True:
                lock=await (await db.execute("SELECT pg_try_advisory_lock(hashtextextended(%s, 0)) AS acquired",(schema,))).fetchone()
                if lock['acquired']:
                    break
                await asyncio.sleep(.2)
        ready=await (await db.execute("SELECT to_regclass('application_runs') IS NOT NULL AND to_regclass('application_trace') IS NOT NULL AS ready")).fetchone()
        if ready['ready']:
            return
        from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

        await db.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(schema)))
        await AsyncPostgresSaver(db).setup()
        await db.execute("""
            CREATE TABLE IF NOT EXISTS application_runs (
                run_id text PRIMARY KEY, project text NOT NULL, revision text NOT NULL,
                request jsonb NOT NULL, status text NOT NULL DEFAULT 'queued',
                attempt integer NOT NULL DEFAULT 0, claims integer NOT NULL DEFAULT 0,
                decision jsonb, pending jsonb NOT NULL DEFAULT '[]',
                error text, created_at timestamptz NOT NULL DEFAULT now(),
                updated_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS application_runnable ON application_runs (created_at)
                WHERE status IN ('queued','running');
            CREATE TABLE IF NOT EXISTS application_trace (
                cursor bigserial PRIMARY KEY, run_id text NOT NULL REFERENCES application_runs(run_id),
                attempt integer NOT NULL, event jsonb NOT NULL
            );
            CREATE INDEX IF NOT EXISTS application_trace_run ON application_trace(run_id,cursor);
        """)


def public_row(row):
    request = row['request']
    fork = request.get('fork', {})
    return dict(run_id=row['run_id'], revision=row['revision'], entry=request['entry'],
                mode=request['mode'], graph_id=request.get('graph_id'), status=row['status'],
                parent_id=fork.get('parent_id'), fork_checkpoint=fork.get('checkpoint_id'),
                attempt=row['attempt'], error=row['error'], pending=row['pending'],
                created_at=row['created_at'].isoformat(), updated_at=row['updated_at'].isoformat())


def owned(db, project, run_id, *, locked=False):
    query = "SELECT * FROM application_runs WHERE project=%s AND run_id=%s"
    row = db.execute(query + (" FOR UPDATE" if locked else ""), (project, run_id)).fetchone()
    if row is None:
        raise ValueError("Run not found")
    return row


def event_page(db, row, after):
    run_id = row['run_id']
    rows = db.execute("""SELECT cursor, attempt, event FROM application_trace
        WHERE run_id=%s AND cursor>%s ORDER BY cursor LIMIT 100""", (run_id, after)).fetchall()
    events = []
    size = 0
    for item in rows:
        length = len(json.dumps(item['event'], ensure_ascii=False).encode())
        if events and size + length > 1536 * 1024:
            break
        size += length
        events.append(item)
    return dict(run=public_row(row), events=events, cursor=events[-1]['cursor'] if events else after,
                more=len(events)<len(rows) or len(rows)==100)


def watch(db, project, run_id, after):
    # No long transaction or locks. The run's immutable request (including
    # potentially large inputs) only needs to be loaded on the first read.
    deadline = time.monotonic() + 30
    row = owned(db, project, run_id)
    previous = None
    delay = 0.016
    while time.monotonic() < deadline:
        page = event_page(db, row, after)
        current = (row['status'], row['attempt'])
        finished = row['status'] not in ACTIVE and not page['more']
        if page['events'] or previous != current or finished:
            print(json.dumps(page, ensure_ascii=False, separators=(',', ':')), flush=True)
            delay = 0.016
        else:
            delay = min(delay * 2, 0.1)
        if finished:
            return
        previous = current
        after = page['cursor']
        if not page['more']:
            time.sleep(delay)
        # Sample status before reading the next trace page so a terminal
        # status always includes the result committed in the same transaction.
        state = db.execute("""SELECT status, attempt, error, pending, updated_at
            FROM application_runs WHERE project=%s AND run_id=%s""", (project, run_id)).fetchone()
        if state is None:
            raise ValueError("Run not found")
        row.update(state)


def control(db, schema, req):
    action = req['action']
    if action == 'recoverable':
        rows=db.execute("""
            SELECT project,request FROM application_runs WHERE status IN ('queued','running')
              AND pg_try_advisory_xact_lock(hashtextextended(%s || ':' || run_id,1))
            ORDER BY created_at LIMIT 8""", (schema,)).fetchall()
        runs=[]
        size=0
        for row in rows:
            length=len(json.dumps(row,ensure_ascii=False).encode())
            if runs and size+length>2*1024*1024:
                break
            runs.append(row)
            size+=length
        return {'runs':runs}
    project = req['project']
    if action == 'list':
        return {'runs': [public_row(row) for row in db.execute("""SELECT * FROM application_runs
            WHERE project=%s ORDER BY created_at DESC LIMIT 100""", (project,)).fetchall()]}
    if action == 'submit':
        options = req['request']
        run_id = options['run_id']
        with db.transaction():
            db.execute("""INSERT INTO application_runs(run_id,project,revision,request) VALUES (%s,%s,%s,%s)
                ON CONFLICT DO NOTHING""", (run_id, project, options['revision'], Jsonb(options)))
            row = owned(db, project, run_id, locked=True)
            if row['request'] != options:
                raise ValueError("Run ID already used for a different request")
            return public_row(row)
    run_id = req['run_id']
    if action == 'events':
        return event_page(db, owned(db, project, run_id), req.get('after', 0))
    with db.transaction():
        row = owned(db, project, run_id, locked=True)
        status = row['status']
        if action == 'fork':
            options = row['request']
            if (status in ACTIVE or row['revision'] != req['revision'] or options['mode'] != req['mode']
                    or req['trusted'] is not True or (options['mode'] == 'deepseek' and req.get('confirmed') is not True)):
                raise ValueError("Invalid source or missing confirmation")
            # A checkpoint ID belongs to one project, run and namespace. Only
            # accept reduced states the worker actually recorded.
            point = req['checkpoint_id']
            scope = req.get("scope", [])
            if not db.execute("""SELECT 1 FROM checkpoints c WHERE c.thread_id=%s AND c.checkpoint_ns=%s
                    AND c.checkpoint_id=%s AND EXISTS (SELECT 1 FROM application_trace t WHERE t.run_id=c.thread_id
                        AND t.event->>'type'='checkpoint' AND t.event->'scope'=%s
                        AND t.event->>'checkpoint_id'=c.checkpoint_id AND t.event->>'step' IS DISTINCT FROM '-1')""",
                    (run_id,"|".join(scope),point,Jsonb(scope))).fetchone():
                raise ValueError("Checkpoint unavailable")
            child = req['child_id']
            branch = dict(options, run_id=child, fork=dict(parent_id=run_id, checkpoint_id=point, scope=scope, patch=req['patch']))
            db.execute("""INSERT INTO application_runs(run_id,project,revision,request) VALUES (%s,%s,%s,%s)
                ON CONFLICT DO NOTHING""", (child,project,row['revision'],Jsonb(branch)))
            created = owned(db,project,child,locked=True)
            if created['request'] != branch:
                raise ValueError("Branch ID already in use")
            return public_row(created)
        if action == 'pause':
            if status in ACTIVE:
                db.execute("UPDATE application_runs SET status='paused',updated_at=now() WHERE run_id=%s", (run_id,))
        elif action == 'resume':
            if status not in ('waiting','paused','failed','blocked'):
                raise ValueError("Run is not resumable")
            decision = row['decision']
            if status == 'waiting':
                ident = req.get('interrupt_id')
                pending = row['pending']
                if pending:
                    if ident not in pending or 'value' not in req:
                        raise ValueError("Choose a current interrupt and supply its value")
                    # LangGraph persists the resume value before re-entering the
                    # node. Reject invalid answers while the checkpoint is intact.
                    prompt = db.execute("""SELECT event->'value'->>'kind' AS kind FROM application_trace
                        WHERE run_id=%s AND attempt=%s AND event->>'type'='interrupt'
                            AND event->>'interrupt_id'=%s ORDER BY cursor DESC LIMIT 1""",
                        (run_id, row['attempt'], ident)).fetchone()
                    if prompt and prompt['kind'] == 'rag_clarification':
                        reply = req['value']
                        cancelled = isinstance(reply, dict) and set(reply) == {'cancel'} and reply['cancel'] is True
                        if not cancelled and (not isinstance(reply, str) or not reply.strip() or len(reply) > 10000):
                            raise ValueError("Invalid RAG clarification")
                    decision = {'id': ident, 'value': req['value']}
                elif ident is not None or 'value' in req:
                    raise ValueError("No pending human decision")
                else:
                    decision = None
            elif 'interrupt_id' in req or 'value' in req:
                raise ValueError("Only waiting runs accept a decision")
            db.execute("""UPDATE application_runs SET status='queued',decision=%s,claims=0,error=NULL,
                updated_at=now() WHERE run_id=%s""", (Jsonb(decision) if decision is not None else None, run_id))
        elif action == 'block':
            # Never change state while another worker still owns the saver session.
            acquired = db.execute("SELECT pg_try_advisory_xact_lock(hashtextextended(%s,1)) AS acquired",
                                  (lock_key(schema,run_id),)).fetchone()['acquired']
            if acquired and status in ACTIVE:
                db.execute("UPDATE application_runs SET status='blocked',error=%s,updated_at=now() WHERE run_id=%s",
                           (req['reason'],run_id))
        else:
            raise ValueError("Invalid action")
        return public_row(owned(db, project, run_id))


async def claim(db, schema, project, request):
    run_id = request['run_id']
    acquired = await (await db.execute("SELECT pg_try_advisory_lock(hashtextextended(%s,1)) AS acquired",
                                       (lock_key(schema,run_id),))).fetchone()
    if not acquired["acquired"]:
        return None
    row = await (await db.execute("SELECT * FROM application_runs WHERE run_id=%s AND project=%s", (run_id,project))).fetchone()
    if not row or row['request'] != request or row['status'] not in ACTIVE:
        return None
    if row['claims'] >= MAX_ATTEMPTS:
        await db.execute("UPDATE application_runs SET status='failed',error='RecoveryAttemptsExceeded',updated_at=now() WHERE run_id=%s", (run_id,))
        return None
    return await (await db.execute("""UPDATE application_runs SET status='running',attempt=attempt+1,
        claims=claims+1,updated_at=now() WHERE run_id=%s AND status IN ('queued','running') RETURNING *""", (run_id,))).fetchone()


class TraceStore:
    def __init__(self, db, run_id, attempt):
        self.db = db
        self.run_id = run_id
        self.attempt = attempt

    def append(self, event):
        # A previous worker cannot append after another worker has claimed the run.
        self.db.execute("""INSERT INTO application_trace(run_id,attempt,event)
            SELECT run_id,attempt,%s FROM application_runs WHERE run_id=%s AND attempt=%s AND status='running'""",
            (Jsonb(event),self.run_id,self.attempt))

    def active(self):
        row = self.db.execute("SELECT status,attempt FROM application_runs WHERE run_id=%s", (self.run_id,)).fetchone()
        return row and row['status']=='running' and row['attempt']==self.attempt

    def finish(self, status, event, pending, error=None):
        # Commit terminal trace and status together. State itself lives in the saver.
        with self.db.transaction():
            row = self.db.execute("SELECT status,attempt FROM application_runs WHERE run_id=%s FOR UPDATE",(self.run_id,)).fetchone()
            if row['status']!='running' or row['attempt']!=self.attempt:
                return False
            self.append(event)
            self.db.execute("""UPDATE application_runs SET status=%s,pending=%s,error=%s,
                decision=CASE WHEN %s IN ('waiting','completed') THEN NULL ELSE decision END,
                updated_at=now() WHERE run_id=%s""",(status,Jsonb(pending),error,status,self.run_id))
            return True


def main():
    req=json.load(sys.stdin)
    url=req.pop('database_url')
    schema=schema_for(req.pop('workspace'))
    with connect(url,schema) as db:
        if req['action'] == 'watch':
            return watch(db, req['project'], req['run_id'], req.get('after', 0))
        ready=db.execute("SELECT to_regclass('application_runs') IS NOT NULL AND to_regclass('application_trace') IS NOT NULL AS ready").fetchone()['ready']
    if not ready:
        asyncio.run(migrate(url,schema))
    with connect(url,schema) as db:
        print(json.dumps(control(db,schema,req),ensure_ascii=False))


if __name__=='__main__':
    try:
        main()
    except Exception as exc:
        # No connection configuration, inputs, SQL parameters or tracebacks.
        print(json.dumps({'error':type(exc).__name__}),file=sys.stderr,flush=True)
        sys.exit(1)
