# PostgreSQL server for __AGENT_NAME__

Use this mode to continue processing after the client disconnects or a worker
restarts. The HTTP API accepts events. Workers run the graph. PostgreSQL holds
the queue, checkpoints, review decisions and sample reply inbox. The local
SQLite commands use separate storage.

## Start the services

Use Python 3.11+ and a persistent PostgreSQL database. The example uses a
local database named `agent_db` with peer authentication. Substitute your
connection string through your deployment's secret manager. The migration
role needs permission to create a schema and its objects.

```bash
python -m pip install -r server.lock
export AGENT_DATABASE_URL="dbname=agent_db"
python -m agent migrate
```

Run `migrate` before the first deployment and on upgrades. It serializes
schema creation and runs [LangGraph's PostgreSQL setup](https://docs.langchain.com/oss/python/langgraph/add-memory).
Repeating the command preserves existing jobs. In production, grant runtime roles
access only to their own schema. Use a direct PostgreSQL connection or session
pooling. Transaction pooling breaks the worker's session lock and search path.

Start a worker in the same environment. For Ollama, install the chat extra.
For a visual project, install the extras for **all** model blocks. Each block
sets its own model ID in `agent.json`, which takes precedence over `AGENT_MODEL`.
For the two built-in templates, set the model environment on the worker as
described in [README.md](README.md).
For `model=deepseek`, install `python -m pip install -e '.[deepseek]'` on the worker.
For `model=openai`, install `python -m pip install -e '.[openai]'`.
On a server inject `DEEPSEEK_API_KEY` or `OPENAI_API_KEY` on the worker. Environment
keys take priority. A local worker under the same OS user and config location
can also use the key saved for its exact agent directory. DeepSeek falls back
to **Общий ключ DeepSeek** only when the agent has no saved override. Clear
the shared key in that same form. **DeepSeek API key** manages the override.
Restart workers after key rotation. Only the HTTP service needs
`AGENT_API_KEYS` for authenticating callers.

After an interruption the worker resumes from an outer graph checkpoint.
In visual projects an unfinished loop, parallel pair or sequential subgraph
can rerun its entire block, including model calls. Keep tools safe to repeat.
An approval applies to a single interrupt. Read the new interrupt ID before
answering another approval, even when the text revision is unchanged.

```bash
python -m agent worker
```

In another shell with the same environment and working directory, start the API.
These commands generate a temporary key for a local trial. Keep the owner name
stable across restarts. Store the key securely to reuse it, or rotate it by
supplying a new key for the same owner.

```bash
export AGENT_DATABASE_URL="dbname=agent_db"
export TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
export AGENT_API_KEYS="$(python -c 'import json, os; print(json.dumps({"operator": os.environ["TOKEN"]}))')"
python -m agent serve --host 127.0.0.1 --port 8000 &
```

Only the API needs `AGENT_API_KEYS`. Each owner has one unique token of at least
32 visible ASCII characters. Use random tokens. Restrict access to trusted
callers, use TLS for remote traffic and limit request size at the proxy.
Keep the database and model credentials out of `agent.json`, prompts and logs.

## Send an event

Open [interactive API docs](http://127.0.0.1:8000/docs) and use **Authorize**
with the token, or use the same shell once the API reports it is ready.

```bash
url=http://127.0.0.1:8000/threads/t1
auth="Authorization: Bearer $TOKEN"
curl -fsS -H "$auth" --json '{"event_id":"start-1","question":"What are the store hours?"}' "$url/start"
curl -fsS -H "$auth" "$url"
```

A successful POST returns HTTP 202 with `thread_id`, `event_id` and `duplicate`.
Poll GET for the result. IDs start with an ASCII letter or digit and may contain
letters, digits, dot, underscore and hyphen. The limit is 128 characters for
threads and events, 64 for owners. Use a unique thread ID per task across the
agent. GET and POST check the authenticated owner. Other owners receive HTTP 404.

Retry a lost acknowledgement with the same event ID and body. Concurrent
identical requests create one event. Reusing the ID with different data,
starting an existing thread again or voting on a stale draft returns HTTP 409.
A fresh action requires a new event ID within the thread.

| GET status | Next step |
| --- | --- |
| `queued`, `running` | Poll again. Start a worker if none is running. |
| `waiting` | Inspect the text and revision. Only a matching human decision can continue the graph. |
| `failed` | Check the error type and fix the cause. Submit a recovery event after checking any external effects. |
| `completed`, `published`, `rejected`, `exhausted` | Terminal. Use a new thread ID for another task. |

If a flow returns `approvals`, each entry is a separate pending decision.
Use `branch_path`, `node_id` and `iteration` to identify the step. Read its
`prompt` and `draft`, then use that entry's `interrupt_id` and `revision`
(possibly zero). Submit one decision at a time with a fresh `event_id`.
Poll until the worker finishes or returns to `waiting`. Other pending entries
keep their IDs. Revisiting a step in a loop creates a new request.

For a waiting review, substitute the actual interrupt ID and revision. Use the
decision made by the reviewer. The example shows a rejection.

```bash
curl -fsS -H "$auth" --json '{"event_id":"vote-1","interrupt_id":"REPLACE_ID","revision":2,"decision":"reject"}' "$url/resume"
```

In a visual flow with `can_edit`, the reviewer can approve a replacement
answer by including the complete `edited_text` (up to 65,536 characters).
This follows the `approve` edge. A rejection takes the `reject` edge and
accepts neither edits nor a comment.

If the selected request has `can_revise`, the reviewer can send the draft
back along the `revise` edge. Include a nonblank `comment` (up to 2,000
characters) and optionally `edited_text` as the starting point. The agent
receives the draft and feedback in its next invocation, which can incur a
model charge. Choose one decision per request. A returned draft requires
another review with its current ID and revision.

```bash
curl -fsS -H "$auth" --json '{"event_id":"edit-1","interrupt_id":"REPLACE_ID","revision":2,"decision":"approve","edited_text":"We open at 9 AM."}' "$url/resume"
```

```bash
curl -fsS -H "$auth" --json '{"event_id":"revise-1","interrupt_id":"REPLACE_ID","revision":2,"decision":"revise","comment":"Please include the time zone."}' "$url/resume"
```

The local SQLite `python -m agent resume` command for a visual flow accepts
`--edited-text` and `--comment` with the same rules. The event ledger and
checkpoints can contain review text. Keep credentials out of drafts and
comments.

For a failed task, the following event resets the job budget. It reuses the
original input or vote and continues from the latest durable step.

```bash
curl -fsS -H "$auth" --json '{"event_id":"recovery-1"}' "$url/recover"
```

## Restart and scale

Run multiple copies of `python -m agent worker` under a process supervisor.
Each worker processes one job at a time. Use `--once` to poll once for at most
one runnable job. SIGTERM requests a stop between steps and requeues unfinished
work. A worker that dies abruptly can leave a row marked `running`. The next
worker can take it as soon as PostgreSQL detects the disconnected session.
Waiting for a human consumes no worker or job timeout.

- Claims use a short transaction with [SKIP LOCKED](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE).
  A [session advisory lock](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)
  protects the thread across checkpoints. The saver and receiver use that session.
- The API sets a deadline per accepted start, vote or recovery. The default
  `AGENT_JOB_TIMEOUT_SECONDS=86400` includes queue delay and downtime. Set it
  before starting the API for longer jobs. The worker allows up to five claims
  per event, including crashes. Retryable errors back off for 1, 2, 4 and 8
  seconds in addition to the per-node policy in `agent.json`. Permanent errors
  and exhausted budgets lead to `failed`. A graceful drain preserves the budget.
- Execution is **at least once**. A partially completed node can run again.
  The sample `replies` table accepts one body per `reply:<thread_id>:<revision>`.
  No message leaves the database. Keep that idempotency contract for real
  delivery, or stop for reconciliation after an uncertain external result.
- Each agent name selects a schema given by `agent.queue.SCHEMA`. Workers
  claim only threads matching the full specification and `GRAPH_VERSION`.
  Keep compatible deployments for old jobs or migrate them before changing the
  spec or graph. All replicas need identical code and model configuration.
- Persist and back up the entire schema, including the event ledger and inbox.
  The database contains questions, answers and checkpoints. Define retention
  and cleanup together with your replay window. Preserve event IDs and delivery
  keys while duplicates can arrive. Existing SQLite histories stay local.
