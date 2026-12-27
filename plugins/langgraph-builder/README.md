# LangGraph Builder

Generate a standalone Python agent with a local Rust CLI or the same three tools over stdio MCP. Planning and creation work offline without a Python installation. The generated project runs independently of the plugin.

## Create a standalone Python application

Open **LangGraph Builder → + Новый проект** in the ai-infra-mod
Workbench. Choose a directory inside the workspace, a project name, the model
provider, and one of four application styles:

- A configurable StateGraph. Add, remove, reorder and name normalized,
  model, local tool, formatting and custom-function blocks before generation.
- A parallel review graph that combines two independent State updates using a
  reducer and a waiting edge.
- A LangChain RunnableSequence with a prompt, model and parser.
- A LangChain agent with a working local tool and bounded graph recursion.

Optionally generate a local FastAPI HTTP interface. **Предпросмотр проекта**
builds the exact file inventory and the static diagram without executing
application code. Review the Python sources, dependencies and tests before
clicking **Создать проект**. The project is created in a new child directory
and immediately opened in the multi-file editor and Graphify view. Existing
directories with different contents are preserved.

Each application contains a conventional `src/app_<name>/` package,
`pyproject.toml`, pinned direct `requirements.txt`, a CLI, configuration,
`.env.example`, a README and runnable `unittest` tests. The selected provider
SDK is included automatically. DeepSeek and OpenAI can also be installed as
optional extras. The generated tests always use the local offline model.
For LangGraph applications the generator includes `langgraph.json`.
Installation and model execution happen separately from generation.

Codex MCP tools `langgraph_project_plan` and `langgraph_project_create`
accept the same specification. The CLI exposes the reviewed two-step creation:

```json
{
  "name": "support-assistant",
  "kind": "workflow",
  "provider": "fake",
  "goal": "Answer support questions using the local reference.",
  "steps": [
    {"id": "prepare", "kind": "normalize"},
    {"id": "reference_data", "kind": "lookup"},
    {"id": "answer", "kind": "model"}
  ],
  "http": true
}
```

```sh
langgraph-builder project-plan --project /path/to/parent --spec application.json --json
langgraph-builder project-create --project /path/to/parent --spec application.json --plan-id PLAN_ID --json
```

Use the plan ID returned by the first command. Other values for `kind` are
`parallel`, `chain` and `agent` (omit `steps` for these starters). The provider
may be `fake`, `deepseek` or `openai`, with an optional model identifier.
Real credentials are supplied in the process environment and are never
written into the generated files.

## Open an existing Python application

In the ai-infra-mod Workbench, open **LangGraph Builder → Python-проект**,
select a project directory inside the current workspace, and click **Построить схему**.
Select a node for its function, State access and latest execution. Select a line
or its branch label for the endpoints, routing function and Python registration.
Press Esc or click the empty canvas to close the panel. The open panel detects external file changes and refreshes the index.

The inspection works without a Builder manifest and never imports the application.
Graphify is optional and is detected through `GRAPH_MAP_GRAPHIFY`, `~/.local/bin/graphify`
or the system tool path. Install the tested release with `pipx install graphifyy==0.9.133`.
The suite builds the code map through Graph Map on a temporary source snapshot.
When Graphify is unavailable, the interface describes the AST fallback. Select the
import option to inspect a prebuilt `graphify-out/graph.json` with unverified provenance.

```sh
langgraph-builder project-inspect --project /path/to/project --backend auto --json
langgraph-builder project-source --project /path/to/project --file src/package/graph.py --json
```

Codex MCP exposes `langgraph_project_inspect` with `project` and optional
`backend` (`auto`, `graphify`, `ast`, or `import`). The result includes a source
revision, relative source references, graph edges, joins, schema fields, and
the code map with index provenance. Dynamic or unresolved graph construction
is marked as partial. The project editor supports multiple source buffers, live AST previews, new Python modules,
and a reviewed batch save. Use **Код → Редактировать код** to change source, Ctrl+S or
**Просмотреть и сохранить** to inspect the diff, and **Сохранить файлы** to publish it.
Visual graph operations include adding, renaming, rebinding and removing direct nodes,
ordinary and conditional edges, and parallel joins. For LangChain agents edit explicit
model and tool arguments. Recognized LCEL sequences offer ordered Runnable editing.
State field renames update recognized callback and test references, and the preview reports
unresolved references requiring review. Loops that register nodes dynamically remain
editable in Python. Shared functions can be used by multiple graphs.

The source of truth is Python. Preview compiles changed modules without running them.
Saving requires the exact preview plan ID and the original source revision.
Graphify is rebuilt after publication. If another editor changed unrelated files, **Обновить основу** can rebase the drafts when their original file revisions still match. Conflicting buffers are retained for manual review. The existing visual agent editor supports its
own generated projects.

```sh
langgraph-builder project-edit --project /path/to/project --json < edit-request.json
```

The request has `base_revision` from inspection and `changes` containing
`{path, revision, content}` per draft (`revision: null` for a new Python file).
An optional `action` selects a visual operation by graph ID in the current draft.
The response includes the normalized changes, diff, updated diagram and `plan_id`.
To apply, submit the normalized changes without `diff` together with the reviewed
`plan_id`. Files can be added in existing package directories. Arbitrary runtime
expressions, unresolved callbacks and generated registrations can be edited directly
as source.


## Classic RAG in a Python diagram

Create a **LangGraph · свой граф** workflow and choose **Настроить
RAG после создания**. In an existing Python project select the incoming edge
of a model node and choose **+ RAG · Поиск по документам**. Use **Пример
магазина** or add up to 10 UTF-8 TXT/Markdown files (64 KiB total). Preview
matches locally, select a threshold and top-k, and review the multi-file diff.
With keyword search, saving copies the complete documents into `builder_rag.py` in your project.
Review them before sharing the code. DeepSeek receives selected passages on
confirmed paid runs.

The editor requires a resolvable TypedDict, two string fields and an answer
function with one incoming transition. The generated search routes empty
results to `clarify`, checks numeric source references in the original
callback's answer and records the selected chunk IDs in State. The Lab model
returns a cited passage. Click a citation to view its source during execution
or replay. Reopen the collection on the diagram to replace files or change
the ranking settings.

### Knowledge Base with PostgreSQL and pgvector

Select **Способ поиска → Семантический · pgvector**. Upload files or use
**Пример магазина**, then **Индексировать и опубликовать**. Pause and resume
indexing at batch boundaries. Select a published version, set a cosine
threshold and top-k, then **Проверить поиск**. Embeddings use the local
384-dimensional multilingual E5 model. In this mode the Python adapter
stores the version ID and file metadata. Documents and vectors stay in the
workspace database. Projects can share a collection. New versions leave
old bindings and checkpoints intact.

Install Lab and PostgreSQL first. In the source plugin or the Codex package,
`bin/langgraph-builder lab --knowledge-requirements` prints the additional
Python dependencies. Run `python3 -B lab/install_embeddings.py` once.
Use the server's pgvector package, or `python3 -B lab/install_pgvector.py`
for a private managed PostgreSQL 18 on Debian amd64 with glibc 2.38+.
See [setup and an example in Russian](../../docs/langgraph-builder/rag.md).

**Agentic RAG** is available under **Стратегия RAG → Agentic RAG · решает агент**.
Choose it before insertion or click **База знаний** on an existing generated
Classic graph. Review and save the diff. The model at `decide` selects
`direct` or calls `search_knowledge` with a query for the pinned collection.
The `direct` path runs the original answer function without retrieval.
An empty search allows one new query at `refine`, then clarification.
The routing model receives the question and collection name. An answer with
sources also uses the selected passages. Routing and each refinement can
incur an additional model call. Lab simulates the choice locally. Try a greeting
and a question about the documents, then compare the routes and State in Live.

**Уточнять вопрос на схеме** enables a single LangGraph `interrupt()` at
`clarify`. New Agentic graphs select it by default. To upgrade a generated
graph, open **База знаний**, enable it and review the Python diff. Workbench
stores the waiting run in PostgreSQL. Enter the complete revised question in
**RAG Inspector → Уточнить**, then choose **Продолжить поиск**. The same
thread follows `clarify → retrieve` with up to two more searches. The Context
tab shows both questions. **Завершить без ответа** cancels the search.

**RAG Inspector** appears directly on the running Python diagram.
Select a ranked passage to highlight its explicit citations, or a reference
to open the corresponding passage. **Контекст** shows the ordered excerpts.
Use **State** to inspect changed fields while Live follows the graph.
Both the route slider and step history use the selected snapshot.

## Architecture Explorer

Open **Архитектура** under the diagram. **Обзор проекта** searches registered
agents or all graphs by name, pattern and file. Select a pattern to highlight
its nodes, read the evidence and jump to a Python line. **Каталог архитектур**
opens independent teaching diagrams with editable Python and optional Lab runs.
The history section counts observed calls in the selected execution.

The same static analysis is part of `project-inspect` and
`langgraph_project_inspect`. Read `graphs[].architecture.primary`, `patterns`
and `metrics`. Each pattern includes confidence, node IDs and source evidence.
Use `registry_ids` to distinguish registered agents from helper graphs.
Unresolved behavior can yield a partial graph, an unknown classification or
an unknown tool count. Graphs marked `inspection_only` require initialization
by their application. Inspection never calls a model or opens MCP connections.

During Lab or DeepSeek execution, **Архитектура → Выполнение** overlays
the compiled graph and the scheduler's task events. Green connections show
observed transitions. Tool badges distinguish a binding from a call. Click
the tool to see the last duration and redacted arguments and results. Choose
**Вызов подграфа** for an individual child invocation. **Код** restores the
static view. The transient elements are read-only and never change Python.
PostgreSQL archives can rebuild this view without another API request.
Use **Указать фабрику запуска** for a reviewed async initializer that loads
an otherwise inspection-only graph.

Choose **Следовать за выполнением** in the Python launch form or click
**Автоследование** below a running or saved diagram. The camera follows
individual calls into subgraphs, tools and back to the caller. The route
uses scheduler evidence for edges even when parallel calls arrive together.
On active runs **Live** follows the latest committed step each time the
browser paints. Very fast calls remain visible under **Последний вызов**.
PostgreSQL streams committed events and reconnects from the last cursor.
Choose 0.5× to 4× to play every step, then select **Live** or **К последнему
событию** to catch up. Pausing the display keeps the worker running.
Press Esc to exit. Open **История шагов** separately for reduced State and checkpoint forks.

For native DeepSeek executions the adapter sets `thinking.type=disabled`,
matching the generated agents. Supervisor handoffs and resumed steps can
then rebuild messages from public content. A model's answer alone is never
treated as proof of tool execution. An ambiguous route remains unconfirmed.

## Run a native Python application from the diagram

Save your edits and select the graph or Runnable entry. Choose **Запустить в Lab**
or **Режим запуска → DeepSeek · платный API**. Select an importable `module:object` or a factory,
its JSON arguments (if required), and the input text or JSON State. Use the Lab
interpreter or the project's existing `.venv/bin/python` with its dependencies.
Confirm the reviewed revision. DeepSeek also requires paid-run confirmation and
the shared credential configured under **Общий ключ DeepSeek**.

The runtime imports the exact reviewed source snapshot, including supported
prompt and template resources. Node task IDs, subgraph namespaces, individual
updates, reducer-merged State snapshots, model text and tool call events stream
to the Workbench. Click a block to see its most recent input, update and visit
count. Select a subgraph to inspect its own invocation State. LangChain agent
and LCEL diagrams use the discovered runtime nodes. Stop cancels the process.

Lab runs the application's actual functions with deterministic local chat model
adapters. When available, a Linux network namespace isolates network access;
otherwise the Python audit guard is used. Both profiles execute trusted Python
code with the operating-system user's filesystem permissions. DeepSeek selects
the requested model for the standard LangChain provider constructors. Custom
SDK clients keep their own configuration. Missing dependencies or required
input fields are reported. Native interrupts appear in the trace and leave the
run in a waiting status.

### PostgreSQL persistence and automatic recovery

Install the additional dependencies in the shared Lab environment (and in
`.venv` if selecting that interpreter for persistent execution).

```bash
lab="$HOME/.local/share/ai-infra-langgraph/venv"
bin/langgraph-builder lab --postgres-requirements > /tmp/langgraph-postgres.lock
"$lab/bin/python" -m pip install -r /tmp/langgraph-postgres.lock
```

The default local database requires the installed PostgreSQL server utilities
(`initdb`, `pg_ctl`, `postgres`, `psql`). The Builder detects their installation
through `pg_config`; `AI_INFRA_POSTGRES_BIN` can select an existing installation.
Enable **PostgreSQL · фоновый запуск и автовосстановление** in the Lab or DeepSeek
run form (selected by default when PostgreSQL is available). On the first durable
submission the Builder initializes its own cluster and `langgraph_builder` database
in `$XDG_STATE_HOME/ai-infra-langgraph/postgresql/` (default
`~/.local/state/ai-infra-langgraph/postgresql/`). It starts PostgreSQL as the current
OS user with peer authentication and a private Unix socket, with TCP listening
disabled. The existing system PostgreSQL service and other databases are independent.
No database password or connection URL is required. Setup uses an OS file lock
so concurrent Workbench instances reuse one cluster. At Workbench startup an
existing managed database is started automatically if needed. Its data survives
Workbench and PostgreSQL restart. To inspect or deliberately stop the managed
server, use `langgraph-builder application-postgres --project WORKSPACE --status`
or `--stop`. These commands never remove the database. The matching PostgreSQL
major version is required to reopen an existing cluster.

An existing external connection is preserved. To use one explicitly, open
**История PostgreSQL → Дополнительные настройки → Подключить внешнюю базу PostgreSQL**
or set `AI_INFRA_APPLICATION_DATABASE_URL` (or `AGENT_DATABASE_URL`). External
roles need permission to create the workspace-specific schema. Connection
settings stay outside the project with owner-only permissions. Do not put
provider credentials into State or inputs.

The local Workbench schedules approved jobs in the database;
closing a browser tab only closes the trace subscription. When a Workbench
for the same workspace starts, it automatically reclaims queued and interrupted
jobs. A database session advisory lock prevents two workers executing a thread
at the same time. `AsyncPostgresSaver` commits graph state synchronously across
supersteps. Recovery reconstructs the original entry and resumes with `None`
from the latest durable checkpoint; a fresh input is used only when there is no
checkpoint. Native LangChain Runnable stages are materialized as checkpointed
LangGraph steps. Each stage therefore has a durable boundary; a custom Runnable
is a single stage. The PostgreSQL trace records attempts, node tasks, subgraph
namespaces, model/tool events and redacted State snapshots in order. Open
**История PostgreSQL** to reopen a run on its diagram; **Архив событий** pages
through the stored history.

Choose **История шагов** beside the run status to replay a finished or paused
Python run. Step, scrub, play, or click a node or edge on the graph. Click the
same item again to cycle through visits. The inspector compares recorded State
snapshots after reducers, grouping parallel tasks in the same superstep. It
keeps interrupted attempts separate from recovery. For a nested graph, select
its entry and the desired invocation. Edges are inferred from the recorded
tasks and graph. Ambiguous conditional routes may remain unmarked. Playback
uses the stored trace and never calls a model or tool. Local foreground runs
are available only while the trace stays open.

**Ветка отсюда** opens the selected State. Change public JSON fields and choose
**Продолжить в новой ветке**. The worker seeds a separate thread from the
original checkpoint, skipping future pending writes. Replacement values for
accumulated fields are applied once. A single conditional writer can re-evaluate
its route. With multiple writers the recorded scheduler frontier is preserved.
A nested fork also restores the enclosing checkpoints. Unfinished siblings and
tools may run again. A new paid branch requires explicit confirmation.

Use **Сравнить с оригиналом** to inspect both paths and choose a State snapshot
from each run. **К точке ветвления** compares the source with the initial edit.
Clicking a node or edge keeps both paths visible. Click again to step through
loop visits, then use **К выбору** to restore the chosen pair. A **Δ State**
badge marks different snapshots after matching visits, including inherited
changes. A parallel step shows the reduced State for the group. When only
the results can be compared, look for the badge at END.
Foreground checkpoints require `langgraph-checkpoint-sqlite` and live in a
private temporary directory for the Workbench session. PostgreSQL retains the
parent link and both histories. See the [routing example](../../docs/langgraph-builder/branch-demo/graph.py).

A human interrupt stays waiting until the user supplies a JSON value to the
matching interrupt ID. **Приостановить** stops scheduling until **Возобновить**.
A run is pinned to its original source revision and entry; changed code or missing
runtime dependencies block recovery until resolved. Database outages and killed
workers leave the run recoverable, with a five-claim limit before manual recovery.
An in-flight node may execute again if the process dies before its checkpoint;
external effects need application-level idempotency. For paid runs the shared
DeepSeek key is resolved again during recovery and unfinished calls can incur
charges. If the Workbench is stopped entirely, jobs wait for its next start.
State and trace remain in PostgreSQL. Plain non-persistent runs remain available.


## Quick start

In chat, ask for a Python LangGraph agent with read-only tools or a team that reviews an answer before publication. The `build-langgraph-agent` skill works in both the standalone plugin and the unified suite. Claude Code also exposes `create-agent` in the standalone package and `mod-langgraph` in the suite.

For the CLI, start in this plugin directory on Linux x86-64. This example creates a disposable workspace. To generate in your repository instead, set `project` to its absolute path.

```bash
project="$(mktemp -d)"
builder="$PWD/bin/langgraph-builder"
spec="$PWD/support-reply.json"
"$builder" plan --project "$project" --spec "$spec" --json
```

Inspect the graph, file list and limits. Copy the returned `plan_id` into `plan_id` below.

```bash
plan_id="REPLACE_WITH_PLAN_ID"
"$builder" create --project "$project" --spec "$spec" --plan-id "$plan_id"
"$builder" check --project "$project" --name support-reply
cd "$project/agents/support-reply"
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.lock
python -B -m unittest discover -s tests -v
python -m agent start --thread-id t1 --question 'When can I expect the refund?'
python -m agent status --thread-id t1
```

The example waits at revision 2. Read the text and decide whether to approve or reject it. Substitute the current ID and revision. The receiver writes to a local SQLite inbox. It sends nothing externally.

```bash
python -m agent resume --thread-id t1 --interrupt-id REPLACE_WITH_ID --revision 2 --decision approve
```

Use `recover --thread-id t1` for unfinished work after an error or graceful stop. A pending human decision always requires `resume`. Each thread has an exclusive local lock and persists in `.agent-data/`. Use the same data directory across processes. The generated README explains how to change the model, tools, reviewers and receiver.

## Visual LangChain agents

Open **LangGraph Builder → Конструктор** in Codex Workbench or DeepSeek Harness. Draw control arrows between round ports. Connect models and tools using square ports. Use **+** on an arrow to insert an agent, prompt, condition, human approval, bounded loop, parallel pair or sequential subgraph. **Запустить в Lab** runs the actual graph on a test model. Select the initial step to compare a different question in a separate thread. **Python → Исходный код** shows the bundled implementation.

Choose **Пример ветвления → Запустить в Lab** to watch two independent agents run. Use **+ → Разветвление** on an arrow to insert a split with two paths and a common **Объединение**. Give each of 2–8 named paths its own prompts, Python nodes or agents. The join waits for every path and combines texts in port order or takes the first or last. In Python, two outgoing `add_edge` calls start two paths. Use `graph.add_edge(["a", "b"], "combine")` to wait for both tails before running `combine`. Read all results in `state["branches"]`. Each agent can incur model charges.

Choose **Пример вложения → Запустить в Lab** to watch branch `a / x` loop while `a / y` and `b` run independently. Use **+ → Разветвление** inside a branch to nest another group. Each split needs its own join. Route feedback within a branch and keep a path to its join. In Python, `state["branch_path"]` lists the branch names from outermost to innermost. When a router can exit directly to a join, register it with `graph.add_node("joined", step("joined", merge="join"))` and connect each selected exit to it. Builder waits for one completion per branch.

Try **Пример согласования → Запустить в Lab → Начать в Python**. Once all active steps finish or pause, select **Решить** on **Проверить ответ** in branch `b`. Choose **На доработку**, enter feedback in **Комментарий для агента** and click **Отправить на доработку**. Watch **Консультант** (`agent_b`) run again while the request in `a / x` stays paused. Lab simulates the revision by displaying the question, feedback and a draft preview. A DeepSeek revision can incur a new charge.

On the next pause, choose **Изменить ответ**, edit the text and select **Одобрить правки**. You can also send your edits with feedback for another pass. Review the request in `a / x` separately. That branch supports manual editing and has no revision arrow. The example sends nothing to a customer.

To add a review, choose **+ → Согласование** and connect **Да** and **Нет**. To enable revisions, choose **Кому вернуть на доработку** or draw an arrow from **Доработка** to an agent or Python node in the same branch with a path back to the review. The optional `"revise": "agent_b"` entry in `graph.add_conditional_edges` syncs both ways. Submitted text and comments stay in the thread's checkpoints. A Python node receiving a revision can read `state["text"]` and `state["review"]["comment"]`.

For an older project, open **Код проекта → На диске**. Open `agent/graph.py` and `agent/runtime.py` in turn, use each file's **Обновить** button and review the proposed changes before saving. For the CLI, also update `agent/__main__.py`. For PostgreSQL, update `agent/queue.py` and `agent/api.py` as well. Start a new thread after upgrading.

Try **Пример цикла → Запустить в Lab**. The prompt runs three times. Select each visit in **Шаг графа** to compare the text. Draw a return arrow to an earlier step and keep a path to **Ответ**. The per-block **Лимит итераций** (1–50, default 10) syncs with `MAX_ITERATIONS` in `agent/graph.py` and `max_iterations` in both JSON files. Each visit to an agent can incur new model charges.

For **Режим запуска → DeepSeek · платный API**, open the drawing or a generated `source.flow.json`, use DeepSeek for every model and save a key once in **Общий ключ DeepSeek**. Install the latest `lab --requirements` in the dedicated environment. Enter a question and choose **Запустить с оплатой**. DeepSeek receives instructions, the question and relevant intermediate data including tool results. The canvas highlights active blocks and streams the reply and tool events. Use **Остановить → Обновить состояние** before resuming an interrupted thread. Retries and recovery can incur additional charges. Lab and DeepSeek store separate local SQLite histories for each code version.

After saving edits in **Код проекта → На диске**, open either run panel. For a matching project, **Код проекта на диске** runs the saved graph modules and `agent.json`. Review the changes before checking **Доверяю этой версии кода**. Python runs with your file and network permissions. Lab substitutes a test model and supplies no key. A paid run gives the code access to your DeepSeek key. Keep node IDs and live callbacks intact for highlighting. Choose **Схема · встроенный код** to compare against the original implementation.

Choose **План проекта → Создать проект** to review and create a standalone application. Creating a project or opening its `source.flow.json` links the canvas to the project. Valid canvas edits save after a short pause. Incomplete diagrams stay in the editor as drafts.

Open **Код проекта → На диске → agent/graph.py → Редактировать**. In `configure(graph, step)`, use `graph.add_node("clean", clean)` for a Python function, `graph.add_node("agent", step("agent"))` for an existing built-in block, `graph.add_edge` for a direct transition and `graph.add_conditional_edges` with a literal mapping for a router. The canvas shows a separate router card with an output per key. Review the diagram preview and press **Ctrl+S** (**⌘S** on Mac). Valid canvas edits update Python and both JSON files automatically. Keep function bodies outside `configure` and implement any stubs created from the canvas.

Builder uses the system `python3 -I -S` and the standard `ast` module to read declarations without running project code. Use `source.flow.json` for the whole drawing and `agent.json` for node settings and links. Legacy projects still support the marked `FLOW_EDGES` list where present. For an eligible unmodified legacy file, choose **Обновить graph.py**, inspect the draft and save. Resolve any conflicts before running.

Python reads `agent.json`, which excludes labels and coordinates. For paid providers use the key form below the canvas or environment variables on the worker. Each model block selects its own model ID. Never put keys in a drawing.

Changes to other agent modules mark the affected blocks. **Предпросмотр** renders the current drawing in memory. Both that preview and `.langgraph-builder.json` are read-only. Keep your Python files with the drawing because the JSON export does not include function bodies.

Use [support.flow.json](support.flow.json) or your own drawing as the CLI `--spec` file or inline MCP `spec`. [flow.schema.json](flow.schema.json) describes the format. Existing template specifications continue to work.

### State schema and reducers

Choose **State → Добавить поле**. Name a field, select its type and check the sample update beside its Python annotation. The editor supports replacement, `operator.add`, `operator.or_` and LangGraph's `add_messages`. For example, declare `history: Annotated[list[str], add]` and return `{"history": [state["question"]]}` from a Python node.

The linked canvas synchronizes `class State` in `agent/state.py` with `state_fields` in both JSON files. Use **Открыть agent/state.py → Редактировать** and save with **Ctrl+S** to try the reverse direction. Fields with custom reducers stay in Python. Review callback references after renaming or deleting fields and start a fresh thread. See the [walkthrough](../../docs/langgraph-builder/canvas/README.md#схема-state-и-редьюсеры).

Choose **Свойства → Поля State** on a node to select reads and writes. For Python nodes and routers the canvas [infers fields from callbacks](../../docs/langgraph-builder/canvas/README.md#поля-из-функций-python) in `agent/graph.py` and edits literal keys in place. Explicit `STATE_ACCESS` entries take precedence. Use **State → Пример State → Запустить в Lab** to see a counter, a list and a condition change across three iterations. See the [node exercise](../../docs/langgraph-builder/canvas/README.md#чтение-и-запись-state-в-узлах).

### Visual debugger

Choose **Пример цикла → Отладчик** in the canvas. Start in **Lab** with the test model. Click the round breakpoint button on **Три отметки?** and choose **Начать отладку**. The first pause precedes **Черновик**. Press **Шаг** once and **Продолжить** twice. At the second breakpoint select `text` in **Поле State**, enter `Готово ✓ ✓ ✓` in **Значение State**, then click **Применить State → Шаг**. The condition exits the loop one pass early.

Breakpoints use LangGraph’s `interrupt_before`. A step runs one super-step, including all ready parallel blocks. Model and tool calls run inside their agent. Edit the appropriate branch before a condition runs. Applying a change saves a checkpoint and keeps the pending nodes intact. Internal fields and fields with reducers are read-only. Pending reviews still require a human decision.

Use **Другой запуск** to select a saved debug thread and **Открыть поток** to inspect it again. Debug histories are separate from regular runs and split by code version and provider. Switching the debugger to DeepSeek enables paid calls when stepping, continuing or resuming after a review. Inspecting and editing State do not call the model.

## LangGraph Lab

In the Codex suite workbench or the DeepSeek Harness module, open **LangGraph Builder → Уроки**. Eight interactive lessons in Russian cover routing, reducers, loops, checkpoint forks, parallel subgraphs, human decisions, retries and recovery. Select nodes to see their Python source. Compare State before and after each step and use **Практика** to check your answer against the trace. All 11 recorded examples work without Python or API keys.

For live experiments, use a dedicated environment outside your project. Run the following in the plugin directory.

```bash
lab="$HOME/.local/share/ai-infra-langgraph/venv"
python3 -m venv "$lab"
bin/langgraph-builder lab --requirements > "$lab/requirements.lock"
"$lab/bin/python" -m pip install -r "$lab/requirements.lock"
```

Alternatively, set `AI_INFRA_LAB_PYTHON` to an absolute, trusted interpreter path before starting the host. Open **Запуск в Python и сохранённые потоки**. Each request runs the embedded template in a separate Python process with a fake model and a discard-only receiver. Course progress and local SQLite threads live under `$XDG_STATE_HOME/ai-infra-langgraph/` (default `~/.local/state/ai-infra-langgraph/`), keyed by project path. Use sample data. The optional mentor sends only a manually submitted question and graph metadata to the selected provider using the saved key for the specified agent. This can incur charges.

The local CLI accepts one JSON request on stdin. The suite also forwards `ai-infra-mod langgraph lab`. These commands are separate from the three generation tools exposed over MCP.

```bash
echo '{"action":"start","template":"tool-loop","thread":"lab-one","question":"hours"}' | bin/langgraph-builder lab --project "$project"
echo '{"action":"step","template":"tool-loop","thread":"lab-one","head":"REPLACE_WITH_HEAD"}' | bin/langgraph-builder lab --project "$project"
bin/langgraph-builder lab --help
```

## Provider API keys

In the Codex workbench or DeepSeek Harness, open **LangGraph Builder → Preview agent**. Choose the provider in **Model** and use the same `model` value when generating the project. Use **Общий ключ DeepSeek → Сохранить общий ключ** once for all projects of the current OS user. A saved **DeepSeek API key** for an individual agent takes priority. OpenAI still uses a separate key per agent. Use **Удалить общий ключ** to remove only the default. Install the matching extra in the generated directory.

| `model` | Key card | Default model ID | Install | Worker environment |
| --- | --- | --- | --- | --- |
| `deepseek` | **Общий ключ DeepSeek** or **DeepSeek API key** | `deepseek-flash` | `python -m pip install -e '.[deepseek]'` | [`DEEPSEEK_API_KEY`](https://api-docs.deepseek.com/) |
| `openai` | **OpenAI API key** | `gpt-4.1-mini` | `python -m pip install -e '.[openai]'` | [`OPENAI_API_KEY`](https://developers.openai.com/api/docs/quickstart) |

DeepSeek requests go to `https://api.deepseek.com`. You can also select [`deepseek-v4-pro`](https://api-docs.deepseek.com/quick_start/pricing). For either provider, set `AGENT_FACTS` and `AGENT_POLICY` for `review-team`. Previewing and saving make no provider calls. Running a real model sends task data to the selected provider.

Keys live in **unencrypted** files (0600) under `$XDG_CONFIG_HOME/ai-infra-langgraph/` or `~/.config/ai-infra-langgraph/`. The shared file is `default.deepseek.json`. Individual overrides use the absolute path of `agents/<name>`. Saving clears the masked field and replaces only that provider's settings. Use **Remove saved DeepSeek key** or **Remove saved OpenAI key** to delete the local file. To revoke the key, use the provider's console. Keep keys out of specs, chat and MCP arguments.

Run locally under the same OS user with the same configuration directory. For deployment, supply the matching key variable above and `AGENT_MODEL` to the worker. The provider's environment key overrides its saved settings. Restart workers after changing keys. The HTTP server uses `AGENT_API_KEYS` separately to authenticate callers.

The preview and key forms leave existing application code unchanged. If an older agent lacks the provider adapter, generate a fresh project in a separate directory and merge your custom changes.

## PostgreSQL server mode

Version 0.2.0 includes [SERVER.md](templates/common/SERVER.md) in all three project types. The Python application runs the API and workers independently of the generator, MCP and the original chat. The eight-field input remains unchanged. Existing 0.1.0 projects still support `check`. Generate a separate project and merge any custom code to adopt the new runtime. SQLite histories remain local.

From the generated directory, install `python -m pip install -r server.lock` and set `AGENT_DATABASE_URL` to a persistent PostgreSQL database. Run `python -m agent migrate` before deployment. Start `python -m agent worker` on each worker host. Start `python -m agent serve` in a separate process with `AGENT_API_KEYS` set to a JSON object mapping owners to random bearer tokens. It listens on loopback by default.

Use `POST /threads/{thread_id}/start` with an `event_id` and a question. GET the thread to inspect progress. The server persists waiting reviews and accepts decisions via `/resume`. A new worker picks up abandoned work from the latest checkpoint. Retry the same HTTP event with the same ID to avoid duplicate work. Use `/recover` for failed jobs after correcting the cause.

## Template specification

See [the JSON Schema](agent.schema.json) and [the sample](support-reply.json). Version 1 accepts only these eight fields.

| Field | Values |
| --- | --- |
| `spec_version` | `1` |
| `name` | Lowercase kebab-case starting with a letter, up to 64 characters |
| `template` | `tool-loop` or `review-team` |
| `goal` | Nonblank instructions up to 1000 characters. Keep credentials and client data out of this field. |
| `model` | `fake` for offline tests, `chat` for Ollama, `deepseek` for DeepSeek or `openai` for OpenAI |
| `max_rounds` | 1–10 drafts or model turns |
| `max_attempts` | 1–5 attempts per transient failure including the initial request |
| `timeout_seconds` | 1–300 seconds per model or read-only tool step attempt |

`tool-loop` uses a local guide with an allowlist of read-only tools. Try a question about store hours. The last round permits only an answer. `review-team` runs two independent subgraphs, merges findings by revision and role and pauses for human approval. Its fake model always requests one revision, so a one-round limit yields `exhausted`.

The generated app requires Linux and Python 3.11+. For `chat`, install `python -m pip install -e '.[chat]'` in the generated directory and set `AGENT_MODEL` to an installed Ollama model tag with tool calling or structured output as appropriate. For a team also set `AGENT_FACTS` and `AGENT_POLICY`. The default endpoint is local. Override `AGENT_OLLAMA_URL` only with a trusted server. Tests always use offline models.

## CLI and MCP

Use `ai-infra-mod langgraph` in place of `langgraph-builder` for the unified CLI. To start the standalone stdio server run `bin/langgraph-builder mcp`. The same three tools are available through the suite.

| CLI | MCP arguments | Behavior |
| --- | --- | --- |
| `plan` | `langgraph_plan(project, spec)` | Read-only preview including a Mermaid diagram, warnings and a deterministic plan ID. |
| `create` | `langgraph_create(project, spec, plan_id)` | Publish an entire directory atomically. An unchanged retry returns `already_created`. A stale plan or existing edits block creation. |
| `check` | `langgraph_check(project, name)` | Check the manifest, specification and expected files. Local edits appear in `changed_files`. Missing files fail the check. No project code is imported or run. |

The editor uses local CLI commands that stay outside MCP.

- `langgraph-builder flow-project --project DIR --json` reads a drawing from stdin and inspects the generated graph modules and `agent.json` without importing project code. It returns availability and, for compatible projects, a revision and a list of changed runtime files.
- `flow-lab-live` and `flow-live` accept a JSON request on stdin and emit NDJSON. Use `--help` for actions and fields. Supplying `project_revision` opts into running that exact local version, including imports for status reads. A changed revision stops the request. Omit the field for bundled code.
- `langgraph-builder flow-code --project DIR --name NAME` lists the generated files of a visual project. Append `--file agent/graph.py` to read a file and get its `revision`. To preview the current diagram, replace `--name NAME` with `--spec -` and pipe the diagram JSON to stdin.
- `langgraph-builder flow-sync --project DIR --name NAME --json` reads a JSON object from stdin. Send `{}` to inspect the project without writing. Check `available`, `spec` and any `conflict` or `sync_from` indication. To sync an edit, send the combined `revision`, a `file` from the three linked files above, and its complete UTF-8 text as `content`. Optionally pass the individual `file_revision` from `revisions[file]`. The command validates the graph and rejects stale revisions with `STALE_FILE`. Use the returned `revision` for the next sync.
- `langgraph-builder flow-save --project DIR --name NAME --file agent/tools.py --revision HEX --json` reads the complete replacement text as raw UTF-8 from stdin, up to 1.5 MiB. Pass `--bytes N` to require exactly N input bytes. Use the `revision` from the last read of that file. A revision mismatch returns `STALE_FILE`. A successful save returns the new `revision` for the next edit. Only existing files from the generator's inventory can be edited. The original manifest stays unchanged so `check` reports local edits.

MCP receives the spec as an object. The CLI reads `--spec` from a file and returns JSON. Errors have a code and message, with a field pointer for validation errors. The CLI writes errors to stderr and exits nonzero. MCP returns `isError` and `structuredContent`.

Use an existing project directory outside plugin installations. The default comes from `AI_INFRA_ROOT`, `ROOT_DIR` or a single negotiated MCP root. In restricted mode the spec file must also reside in the allowed directory. Plans are bound to the canonical project root and template contents. Output is always `agents/<name>/`. The `create` command preserves existing projects. The Linux generator uses `openat2`, `renameat2` and `/proc/self/fd` for confined directory access and no-replace publication.

## Build from the source checkout

```bash
cargo test --locked
cargo build --release --locked
install -m 755 target/release/langgraph-builder bin/
python3 -m venv /tmp/langgraph-check
/tmp/langgraph-check/bin/python -m pip install -r templates/flow/requirements.lock
/tmp/langgraph-check/bin/python tests/verify_generated.py target/release/langgraph-builder
/tmp/langgraph-check/bin/python -B tests/test_flow_lab.py
/tmp/langgraph-check/bin/python -B tests/verify_flow.py
/tmp/langgraph-check/bin/python -B tests/test_lab.py -v
/tmp/langgraph-check/bin/python -B lab/record.py --check
```

For the restart tests, set `AGENT_DATABASE_URL` to a disposable database. Each run creates two isolated schemas. The tests interrupt only workers in temporary generated projects.

```bash
/tmp/langgraph-check/bin/python -m pip install -r templates/common/server.lock
/tmp/langgraph-check/bin/python tests/verify_server.py target/release/langgraph-builder
```

After a change to the example behavior, regenerate the embedded traces with `python -B lab/record.py` before rebuilding. When updating the monorepo, also stage the same executable in `plugins/ai-infra-mod/bin/`, rebuild the desktop bundle with its `build-mcpb.py` and refresh the Antigravity archives.
