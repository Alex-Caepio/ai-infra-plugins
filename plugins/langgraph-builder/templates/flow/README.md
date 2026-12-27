# __AGENT_NAME__

Open `source.flow.json` in **LangGraph Builder → Конструктор агентов** to
link the canvas to this project. Valid canvas edits save after a short
pause. Incomplete diagrams stay in the editor as drafts.

## Edit State

In **State → Добавить поле**, enter `history`, choose `list[str]` and
**Сложение · add**, then apply. The linked project saves
`history: Annotated[list[str], add]` in `agent/state.py`. Return a partial
update such as `{"history": [state["question"]]}` from a Python node.
Returning the whole history would append old entries again.

Edit annotations in `class State` to sync back to the canvas. A plain type
uses replacement. Use `operator.add` for numbers, strings or lists,
`operator.or_` for dictionaries, or LangGraph's `add_messages` for
`list[AnyMessage]`. At a join, updates are combined in port order.
Only one branch may write a replacement field per join. Apply
`RemoveMessage` before the fork or after the join.
Keep custom reducers in Python. Check all node references after renaming
or removing a field. Start a new thread after a schema change.

## Choose the fields a node reads and writes

For Python nodes and routers the canvas discovers fields directly from
`agent/graph.py`. For example, `return {"text": state["question"].strip()}`
reads `question` and writes `text`. In **Свойства → Поля State**, look
for **Из Python**. Switch one checkbox to another in the same column to
change a literal key in the function. An extra input creates a `.get()`
line. An extra output in a simple return dictionary starts with a typed
placeholder. Use the code editor to fill in the expressions and save.

The `inferred` flag in the JSON files records possible reads and writes
across paths. Dynamic lookups, helpers and imported callbacks may give
partial results. Check the actual updates in Lab. Return a dictionary
of changes to persist them. Inference never restricts callback inputs
or outputs. An existing explicit rule takes priority. Choose **Из Python**
to remove that rule and follow the function again.

### Built-in nodes and explicit rules

Click a node's **State** badge or **Свойства → Поля State**. With the
`history` field above, let `agent` read `question` and write `history`.
Apply and open `agent/graph.py`. The module-level dictionary is editable.

```python
STATE_ACCESS = {
    "agent": {"reads": ["question"], "writes": ["history"]},
}
```

Use literal IDs and lists. The canvas syncs this declaration to
`state_access` in both JSON files. Removing a node's entry restores its
usual behavior. For Python callbacks, access limits the data passed in
and the updates that may be returned. Routers return a route only.
Built-in agents use the selected fields as input and still publish
`text`. A string output copies the result, a numeric field receives one
per visit, a boolean records success, and lists receive one new item.
Dictionary outputs use the node ID as key. With `add_messages` each
result becomes an AI message. Only select data you intend to send to a
hosted model. Review the live changes in Lab before running with a key.

## Edit the graph

Open **Код проекта → На диске → agent/graph.py → Редактировать**.
Edit the direct LangGraph calls in `configure(graph, step)`. Keep built-in
blocks registered with `step` and define your own functions outside
`configure`. Use `graph.add_node("clean", clean)` to register a function,
`graph.add_edge(START, "clean")` to connect it and
`graph.add_conditional_edges("clean", choose, {"ask": "agent", "done": END})`
to select a route in a graph with an existing `agent` node.

A node takes the state and returns an update such as
`{"text": state["question"].strip()}`. A router returns one of the
1–8 literal branch keys. Use names matching `[a-z][a-z0-9_-]{0,63}`
except `model` and `tool`. Each branch appears as a separate port on
the router card. For new Python nodes or routers added from the canvas,
fill in the generated function stubs. A router selects one outgoing route at a time.

Check the diagram preview and press **Ctrl+S** to update the canvas
and linked files. Builder uses the system `python3 -I -S` and the standard
`ast` module to parse declarations without executing project code. Resolve
conflicts before running. Edit `agent.json` for node settings and connections,
or `source.flow.json` for the full drawing including labels and positions.
Keep the Python modules with these files when copying the project.

## Parallel branches

Use **Разветвление** to start 2–8 named paths from the same input. Give
each path its own sequence of prompts, Python functions or agents and
connect all tails to one **Объединение**. Each agent can issue billable
model requests.

In `configure`, register nodes `a`, `b` and `combine`, then connect them with

```python
graph.add_edge(START, "a")
graph.add_edge(START, "b")
graph.add_edge(["a", "b"], "combine")
graph.add_edge("combine", END)
```

The canvas adds the split and the join before `combine`. Within each
branch, `state["branch"]` names the path. Updates stay local until all
paths finish. The next node can read each path’s final text from
`state["branches"]` and its updates from `state["branch_states"]`, keyed by
branch name. The join returns all texts separated by blank lines or keeps
the first or last text in the declared order. All three options wait for
every path. Watch the branches in **Запуск в Lab**.

### Nested branches and decisions

Try **Пример вложения → Запуск в Lab**. Branch `a / x` adds a mark twice
while `a / y` and `b` run independently. Use **+ → Разветвление** on a
branch arrow to add another group. Give each split its own join.
Conditions, routers and approvals may send execution back to an earlier
step in the same branch. Keep a way out to its join.
Inside `a / x`, `state["branch_path"]` is `["a", "x"]` and `state["branch"]`
is `"x"`.

If a router exits directly to the join, register the join explicitly.
For registered nodes `mark` and `facts` on separate branches, use

```python
graph.add_node("joined", step("joined", merge="join"))
graph.add_conditional_edges("mark", choose, {"again": "mark", "done": "joined"})
graph.add_edge("facts", "joined")
```

Define `choose(state)` to return `"again"` or `"done"`. Builder waits for
one completion per branch, so unselected alternatives cannot block the
join. A nested join can feed a list-valued edge of the outer group.

### Independent approvals

Run **Пример согласования → Запуск в Lab**. In `review-demo`, branch
`a / x` asks you to review the request and `b` asks you to review the reply.
Wait until all active steps finish or pause. Click **Решить** on a card,
read its draft and choose **Одобрить** or **Отклонить**. Repeat for the
other card. Try approving the request and rejecting the reply. The inner
join includes the request and the outer join adds the rejection message.
The example does not send anything to a customer.

To add your own review, choose **+ → Согласование** on a branch arrow.
Connect **Да** and **Нет** to the same group's join, directly or through
other steps. A return to the approval asks for a new decision.

### Edit or request a new version

On the review card, **Изменить ответ → Одобрить правки** sends the edited
text down the existing `approve` path. To ask the author for a new answer,
choose **На доработку** and enter a comment. You can edit the draft first.
The `revise` path is optional. Connect **Доработка** to an earlier agent or
Python node in the same branch, or edit the corresponding routes in
`configure`. For example, the sample uses these transitions.

```python
graph.add_conditional_edges("approval_b", _builtin_route, {
    "approve": "join", "reject": "reject_b", "revise": "agent_b",
})
```

The agent receives the original question, draft and comment as user input.
Lab demonstrates the handoff with a bounded echo of the draft and feedback.
A Python handler reads the draft from `state["text"]` and the comment from
`(state.get("review") or {}).get("comment")`. This feedback applies to
one visit. The next review requires a new decision. Submitted edits belong
to that run and are stored in checkpoints. Keep sensitive data out of them.

For older projects open **Код проекта → На диске**. Review and save the
updates for `agent/graph.py` and `agent/runtime.py`. Also upgrade
`agent/__main__.py` for CLI support, and `agent/queue.py` and `agent/api.py`
for PostgreSQL. Start a new thread with the updated code.

## Feedback loops

Connect one branch to an earlier step and keep a path to **Ответ**.
For a Python node named `revise`, the declaration
`graph.add_conditional_edges("revise", choose, {"again": "revise", "done": END})`
runs it again when `choose` returns `"again"`. Each node and router gets
its own `state["iteration"]`, starting at 1. To stop on the third visit
to the router, use `return "again" if state["iteration"] < 3 else "done"`.

**Лимит итераций** sets a per-block visit limit (1–50, default 10).
It syncs with the module constant `MAX_ITERATIONS` in `agent/graph.py`
and `max_iterations` in both JSON files. Before exceeding that limit
the run stops with status `exhausted` and reason `iteration_limit`.
Use **Шаг графа** to inspect individual visits. Each visit to an agent
can issue new model requests.

## Run from the canvas

Open `source.flow.json` in **LangGraph Builder → Конструктор агентов**.
After saving changes under **Код проекта → На диске**, open **Запуск в Lab**
or **Запуск с DeepSeek**. The canvas selects **Код проекта на диске** for
a matching project. Check the files before choosing **Доверяю этой версии кода**.
Python runs with your OS permissions, including file and network access.
Lab substitutes a test model and supplies no API key. A paid run gives the
project access to your DeepSeek key. For a paid run, select DeepSeek for every model,
save a key once in **Общий ключ DeepSeek** and choose **Запуск с DeepSeek →
Запустить с оплатой** after entering a question. Remove the shared key in
the same form. To override it for this agent, use **DeepSeek API key** with
the name `__AGENT_NAME__`. Removing the override restores the shared setting.
Watch model output and tool calls as they happen. Stopping can leave a
billable request in flight. Inspect the saved thread before resuming.
Keep the graph IDs and live callbacks in place for highlighting. The canvas
uses the saved graph modules and `agent.json` in a temporary directory.
Lab and DeepSeek have separate SQLite histories per code version. To compare
against the generator, choose **Схема · встроенный код**.

## Run locally

Use Linux with Python 3.11 or newer. From this directory run

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.lock
python -m unittest discover -s tests -v
```

Tests compile your graph and run focused examples with a deterministic
LangChain model, including real tool dispatch. They need no credentials.

For actual runs, check **each** model block in your drawing. Install all the
corresponding extras before starting the CLI or a worker.

| Provider | Extra | Configuration |
| --- | --- | --- |
| `fake` | None | Example topics include hours, returns and simple addition when the matching tool is connected |
| `deepseek` | `python -m pip install -e '.[deepseek]'` | Use a shared or per-agent workbench key, or set `DEEPSEEK_API_KEY` |
| `openai` | `python -m pip install -e '.[openai]'` | Save the OpenAI key for `__AGENT_NAME__` in the workbench or set `OPENAI_API_KEY` |
| `chat` | `python -m pip install -e '.[chat]'` | Run Ollama locally with the selected model and tool support |

The **model ID in each block** takes precedence over a saved model ID and
`AGENT_MODEL`. CLI and worker environment keys take priority over saved keys.
The shared DeepSeek key applies to this local user across projects. An invalid
override blocks execution until repaired or removed.
Keep credentials out of prompts and JSON. Hosted models receive the input,
instructions and tool results. Only use a trusted `AGENT_OLLAMA_URL`.

```bash
python -m agent start --thread-id t1 --question 'What are the store hours?'
python -m agent status --thread-id t1
```

If status is `waiting`, read the prompt and draft. Use the actual decision
(`approve`, `reject` or `revise`) with that interrupt ID and revision.
Use `--edited-text` with approve or revise. A revise decision also needs
`--comment` and a request with `can_revise` enabled. For example, to
submit a rejection after review, replace the values in angle brackets.

```bash
python -m agent resume --thread-id t1 --interrupt-id '<id>' --revision '<number>' --decision reject
```

There may be another review after this one. Check the latest status each
time. Rejection replaces the draft before following the reject branch. No
external delivery occurs. A model call limit stops the run with `exhausted`.

For an interrupted task with status `unfinished`, resolve the cause then use
`python -m agent recover --thread-id t1`. Reuse the same data directory
(default `.agent-data`). Protect it because SQLite checkpoints contain input
and prior drafts. For durable workers and PostgreSQL, see [SERVER.md](SERVER.md).

## Read the graph

- `agent/graph.py` turns solid arrows into LangGraph transitions. Dotted
  connections attach a model and read-only tools to an agent.
- `agent/nodes.py` invokes LangChain `create_agent` with private message history.
  Every invocation has its own model call limit. The enclosing step has a
  timeout and a bounded retry policy. Keep tools safe to repeat because a
  failed or interrupted step may run again. Inner messages are transient.
- `agent/state.py` defines the original question, current text and revision,
  most recent review and status. Lab records a bounded trace on the fake model.
- `agent/groups.py` compiles three compound blocks. A loop feeds the previous
  reply into the next iteration until a case-insensitive match or its iteration
  limit. A sequential subgraph passes the author's output to an editor.
  Parallel agents see the same input. A reducer waits for both, then joins
  their answers in branch order or selects the first or last branch. Each
  invocation has its own model budget. A group shares one timeout and outer
  checkpoint. Interrupted groups restart the entire block.
- `agent/runtime.py` binds checkpoints to the normalized plan. Renaming a card
  or moving it leaves that plan intact. Complete existing tasks with the old
  version before changing logic, or migrate them explicitly. Increment the
  version in `graph_version` when changing execution semantics manually.
