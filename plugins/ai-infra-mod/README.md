# AI Infrastructure Mod (`ai-infra-mod`)

Seven **AI Infrastructure** subsystems share one native Rust CLI, lifecycle hook router and **86-tool stdio JSON-RPC `2025-06-18` MCP server**. The suite ships as a Claude Code plugin, Codex CLI plugin and `.mcpb` Claude Desktop Extension.

## Included Subsystems

| Subsystem | Binary (`bin/`) | Tools | Capabilities |
| --- | --- | --- | --- |
| **Graph Map** | `graph-map` | `16` | Native 13-language tree-sitter AST + SQLite IR, LOD slices, `A..B` ranges, per-file blast, linked memory, layers, cycles, scenarios, test reach, hotspots, run audits, Canvas2D WASM UI + SSE |
| **System Orchestration** | `orch-engine` | `25` | Multi-service planning (`system.json`), cross-service dependency bridges (`system_graph`), supervised sessions, live permission modes, Omnigraph server/branch atoms, fleet/clash review, WASM UI |
| **Context Graph** | `context-graph-engine` | `17` | Project Brain, Memory Bank, unified 8-relation SQLite graph, embedded offline Omnigraph (`knowledge/canonical`, `SymbolRef`), graph-to-memory links, IR-epoch snapshots, `context-graph-bundle-v1` export/import |
| **Skill Foundry** | `skill-foundry` | `8` | Skill scaffolding, validation, packaging, trigger evals, MT19937 optimization, 8+4 security vetting, BTE cost audit |
| **Agent Guardrails** | `guardrails` | `4` | POSIX AST shell inspection (`rg --pre`, `core.hooksPath`, `read_only` alignment), 7 stack presets, file-naming validation, normalized bash/edit loop breakers, subagent write locks |
| **SkillCache** | `skillcache-engine` | `9` | Gate 1 static checks, Gate 2 sandboxed (`bubblewrap --unshare-net` / `sandbox-exec`) `--check`, Gate 3 replay determinism, trace ingest, capsule lifecycle, warm execution |
| **LangGraph Builder** | `langgraph-builder` | `6` | Inspect and create Python applications, plan, generate and check Python agents with human approval, local SQLite or a PostgreSQL queue and resumable workers |
| **Unified Mod Router** | `ai-infra-mod` | `1` (`mod_status`) | Aggregates 85 backend MCP tools + `mod_status` (**86 total**, prefixing `context_omnigraph_atoms` & `context_omnigraph_merge_keep`), routes unified hooks, dispatches CLI subcommands |

## Installation

### Claude Code

```bash
claude plugin marketplace add Alex-Caepio/ai-infra-plugins
claude plugin install ai-infra-mod@ai-infra-plugins
```

### Codex CLI

```bash
codex plugin marketplace add https://github.com/Alex-Caepio/ai-infra-plugins.git
codex plugin add ai-infra-mod@ai-infra-plugins
```

You can also inspect or toggle plugins interactively in Codex TUI via `/plugins` or `~/.codex/config.toml` (`[plugins."ai-infra-mod@ai-infra-plugins"] enabled = true`).

### Claude Desktop (`.mcpb` Extension)

Install `dist/ai-infra-mod.mcpb` via **Claude Desktop -> Settings -> Extensions** and select your workspace folder (`AI_INFRA_ROOT`, with `AI_INFRA_RESTRICT_ROOT=1` enforced by default).

To rebuild the Linux desktop extension after staging the router and all seven executables in `bin/`, run `python3 build-mcpb.py` from this plugin directory. The script prints the bundle size and SHA-256 digest.

Source repositories:
- Suite repository: [Alex-Caepio/ai-infra-mod](https://github.com/Alex-Caepio/ai-infra-mod)
- Marketplace catalog: [Alex-Caepio/ai-infra-plugins](https://github.com/Alex-Caepio/ai-infra-plugins)

## Unified CLI & Hooks

```bash
./bin/ai-infra-mod status --project /path/to/repo --json
./bin/ai-infra-mod mcp
./bin/ai-infra-mod graph --project /path/to/repo build
./bin/ai-infra-mod graph --project /path/to/repo serve --host 127.0.0.1 --port 7840
./bin/ai-infra-mod orch --project /path/to/repo serve
./bin/ai-infra-mod context --project /path/to/repo omnigraph sync-canonical --root /path/to/repo
./bin/ai-infra-mod skill validate ./skills/ai-infra-autopilot
./bin/ai-infra-mod guard status --root /path/to/repo
./bin/ai-infra-mod skillcache status --project /path/to/repo
./bin/ai-infra-mod skillcache compile --project /path/to/repo --candidate /path/to/candidate.json
```

Unified lifecycle hook router roles (`ai-infra-mod hook [claude|codex|cursor] <role>`):
`session-start`, `user-prompt`, `pre-bash`, `pre-write-edit`, `pre-subagent`, `post-write-edit` (Claude `PostToolUse` matches `Bash|Write|Edit|MultiEdit|NotebookEdit`), `post-bash`, `post-subagent`, `subagent-stop`, `stop`.

## Visual LangChain agents

Choose **Только схема** for a larger canvas and **Esc** to restore the previous view. Select a node or edge to inspect it. **Пример Python** explains the selected block. **Код проекта** opens the project files. Use the arrow beside **Запустить в Lab** to select DeepSeek and review the paid request before confirming. The compact layout keeps file actions under **•••**.

Open **LangGraph Builder → Конструктор** in Codex Workbench or DeepSeek Harness. Draw control arrows between round ports. Connect models and tools using square ports. Use **+** on an arrow to insert an agent, prompt, condition, human approval, bounded loop, parallel pair or sequential subgraph. **Запустить в Lab** runs the actual graph on a test model. Select the initial step to compare a different question in a separate thread. **Python → Исходный код** shows the bundled implementation.

Use **LangGraph Builder → Конструктор → State** to define typed fields and choose replacement, addition, dictionary merge or `add_messages`. In a linked project, edits to `agent/state.py` and the canvas sync in both directions. Follow the [State walkthrough](../../docs/langgraph-builder/canvas/README.md#схема-state-и-редьюсеры) to inspect an update in Lab.

Choose **Свойства → Поля State** on a node to select reads and writes. For Python nodes and routers the canvas [infers fields from callbacks](../../docs/langgraph-builder/canvas/README.md#поля-из-функций-python) in `agent/graph.py` and edits literal keys in place. Explicit `STATE_ACCESS` entries take precedence. Use **State → Пример State → Запустить в Lab** to see a counter, a list and a condition change across three iterations. See the [node exercise](../../docs/langgraph-builder/canvas/README.md#чтение-и-запись-state-в-узлах).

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

Use the exported JSON as `--spec` for `ai-infra-mod langgraph plan` and `create`, or as the inline `spec` for `langgraph_plan` and `langgraph_create`. For live Lab, install the packages listed by `ai-infra-mod langgraph lab --requirements` into a trusted, separate Python environment.

## Create Python applications

In the Workbench select **LangGraph Builder → + Новый проект**.
Configure a workflow with its own sequence of blocks, a parallel review graph,
a LangChain chain or a tool-using agent. Choose an offline or real model provider
and an optional local FastAPI interface. Preview the actual source tree,
dependencies, tests and graph before creating the standalone package. The
new project opens in the application editor and Graphify view.

The MCP operations `langgraph_project_plan` and `langgraph_project_create`
also expose this generator to Codex. The resulting package includes
`pyproject.toml`, `requirements.txt`, a CLI and offline runtime tests.
See the [LangGraph Builder documentation](../langgraph-builder/README.md)
for the specification and run commands.

## Inspect Python applications

In the Workbench select **LangGraph Builder → Python-проект**.
Choose the repository or Python package directory and build its diagram.
Select a node for its State and source or a line for its route and condition.
Press Esc to dismiss the inspector.
The suite connects the Graphify dependency index with statically resolved
LangGraph nodes, conditions, parallel joins and State fields. Use
`langgraph_project_inspect` from MCP or
`./bin/ai-infra-mod langgraph project-inspect --project /path/to/project` from CLI.
Graphify 0.9.133 is supported through its standard pipx installation or the
configured `GRAPH_MAP_GRAPHIFY` path. Edit the code directly or change the graph using the visual toolbar.
The project editor previews changes across Python modules and publishes them only
after review. Graphify refreshes after saving and external edits. Direct
`StateGraph` registrations, LangChain agent models/tools and recognized
Runnable sequences support visual changes.

Open **Архитектура → Обзор проекта** below the diagram to search agents and
compare their patterns. Select a pattern for its highlighted nodes, supporting
Python lines and an explanation. **Каталог архитектур** opens a separate
teaching example. The inspector also shows observed calls from run history.
Both MCP and CLI inspection include `graphs[].architecture` with `primary`,
`patterns`, evidence, confidence and metrics. Check `partial` and
`inspection_only` when interpreting dynamically constructed graphs.

In **Архитектура → Выполнение**, the Workbench reconstructs separate
invocations from LangGraph task and tool events, including subgraphs created
at runtime. Select a tool to check its calls or an observed edge to check
the transition count. **Показать последний запуск** reopens the most recent
successful PostgreSQL trace for this graph and revision. Use **Код** to
return to the static diagram. The runtime view does not modify the source.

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

## Run Python applications

After saving the application, select its graph or Runnable, open **Запуск** and choose
**Запустить в Lab** or **Режим запуска → DeepSeek · платный API**. The execution form accepts a Python
entry object or factory and text or JSON input. Use the shared DeepSeek key for
all native applications. The diagram shows active and completed tasks, loop
visits, parallel execution, subgraph calls and native State snapshots in real
time. The graph fits the available space as the trace opens. Use **Вписать**
to restore automatic fitting after a manual zoom. Fast steps and tool nodes
keep a bright outline for 1.8 seconds after completion without delaying execution.
**Выполнение** counts node executions, model calls and tool calls separately
across the run. Select **История шагов** and click a tool node to inspect its
recorded arguments, result preview and State changes. The trace limits the size
of tool details and masks sensitive fields. Treat the saved history as private.
Earlier runs may have no recorded arguments. See the
[LangGraph Builder runtime](../langgraph-builder/README.md#run-a-native-python-application-from-the-diagram)
for supported runtime profiles and interruption behavior.


Enable **PostgreSQL · фоновый запуск и автовосстановление**. The Builder automatically initializes its own private local PostgreSQL database on the first durable submission and starts that cluster when Workbench restarts. A connection string is optional for external databases. The Workbench automatically
recovers queued and interrupted runs when it starts for the same workspace.
`AsyncPostgresSaver` preserves State and pending graph writes. The history view
restores previous tasks and State snapshots from PostgreSQL; human interrupts
require a decision. Select **Ветка отсюда** in the replay controls to edit
State and continue in an independent thread. The diagram compares shared,
original and new paths. Select a step in each run, inspect a node or edge in
place, then use **К выбору** to return to the pair. **Δ State** marks differences
in recorded values even when the path is unchanged. Choose a field to compare
its values side by side. **Вписать** shows the full graph on small screens.
See the [PostgreSQL setup and recovery details](../langgraph-builder/README.md#postgresql-persistence-and-automatic-recovery).


## Learn LangGraph

For **Classic RAG**, open **LangGraph Builder → Python-проект** and select
the incoming edge of an answer node, then **+ RAG · Поиск по документам**.
Choose the store example or UTF-8 TXT/Markdown files. Review the search
results and Python diff. Keyword search copies texts into the project. In Lab,
follow the found and empty routes and open citations from State history.
Choose **Семантический · pgvector** to share a versioned PostgreSQL
collection across agents. Click **Индексировать и опубликовать** and use
**Проверить поиск** to tune cosine similarity. The adapter saves metadata
and the version ID. Embeddings run locally in Lab. Use
`bin/ai-infra-mod langgraph lab --knowledge-requirements` for the extra
dependencies and `python3 -B lab/install_embeddings.py` in the Codex package.
Install pgvector on the server or use `python3 -B lab/install_pgvector.py`
for managed PostgreSQL 18 on Debian amd64 with glibc 2.38+.
See the [Classic RAG setup](../langgraph-builder/README.md#classic-rag-in-a-python-diagram).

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

Open **LangGraph Builder → Уроки** in the Codex workbench or DeepSeek Harness. Eight lessons in Russian combine interactive diagrams, Python source, State changes and graded exercises. Recorded runs work offline. For live steps, install the dependencies printed by `./bin/ai-infra-mod langgraph lab --requirements` in a dedicated Python 3.11+ environment at `~/.local/share/ai-infra-langgraph/venv`. The lab uses a fake model, private SQLite threads and simulated delivery. An optional, explicitly requested mentor answer uses a saved DeepSeek or OpenAI key and can incur charges. Use `./bin/ai-infra-mod langgraph lab --help` for direct CLI access.

## Create a LangGraph agent

Ask for a LangGraph agent in chat or run `/mod-langgraph create a support agent with two reviewers and human approval` in Claude Code. The `build-langgraph-agent` skill uses the same operations as the CLI. The generator runs entirely in Rust. Python and model credentials belong to the generated application.

For a CLI example, set `PROJECT` to an existing repository's absolute path and save this JSON as `$PROJECT/reply.json`.

```json
{
  "spec_version": 1,
  "name": "reply",
  "template": "review-team",
  "goal": "Check a support reply against the facts and store policy.",
  "model": "fake",
  "max_rounds": 3,
  "max_attempts": 3,
  "timeout_seconds": 30
}
```

Preview the diagram, file list and limits with `plan`. To create the project, set `PLAN_ID` to the returned `plan_id` and use the same specification and repository.

```bash
./bin/ai-infra-mod langgraph plan --project "$PROJECT" --spec "$PROJECT/reply.json" --json
./bin/ai-infra-mod langgraph create --project "$PROJECT" --spec "$PROJECT/reply.json" --plan-id "$PLAN_ID"
./bin/ai-infra-mod langgraph check --project "$PROJECT" --name reply
```

The new project lives in `$PROJECT/agents/reply/`. Repeat creation returns `already_created` for an unchanged project. A conflict preserves local edits. `check` inspects files without importing Python code. Follow the generated README to install dependencies, run the offline tests and resume an approved draft. Choose `tool-loop` in the specification for an agent with read-only tools.

For a hosted model, open **LangGraph Builder** in the Codex workbench or DeepSeek Harness. Choose the provider in **Preview agent** and use the matching `model` in your spec. Use **Общий ключ DeepSeek → Сохранить общий ключ** once for all projects of the current OS user. A saved **DeepSeek API key** for an individual agent takes priority. OpenAI still uses a separate key per agent. Use **Удалить общий ключ** to remove only the default.

| Provider | `model` | Key card | Install in the generated directory | Remote worker key |
| --- | --- | --- | --- | --- |
| DeepSeek | `deepseek` | **Общий ключ DeepSeek** or **DeepSeek API key** | `python -m pip install -e '.[deepseek]'` | `DEEPSEEK_API_KEY` |
| OpenAI | `openai` | **OpenAI API key** | `python -m pip install -e '.[openai]'` | `OPENAI_API_KEY` |

DeepSeek defaults to `deepseek-flash`. You can also choose [`deepseek-v4-pro`](https://api-docs.deepseek.com/quick_start/pricing). The shared DeepSeek key lives in `default.deepseek.json`. Individual files are scoped to each agent path. Keys are stored locally without encryption in user-only files. Keep keys out of specs and chat. On a remote worker set the provider key and `AGENT_MODEL`. For `review-team`, also set `AGENT_FACTS` and `AGENT_POLICY`. Restart workers after changing keys.

All generated projects include `SERVER.md`. To deploy a generated agent, install `server.lock`, supply `AGENT_DATABASE_URL` and run `python -m agent migrate` from its directory. Start `python -m agent serve` with an owner-to-token map in `AGENT_API_KEYS` and start `python -m agent worker` separately. The API accepts authenticated start, resume and recovery events. Workers reclaim abandoned jobs from PostgreSQL after restart. Running the suite itself requires no database.

## MCP Tools (86)

| Subsystem | Tools |
| --- | --- |
| **Router (`1`)** | `mod_status` |
| **Graph Map (`16`)** | `graph_status`, `graph_build`, `graph_find`, `graph_neighbors`, `graph_link`, `graph_path`, `graph_shared`, `graph_cycle`, `graph_change_impact`, `graph_architecture`, `graph_scenario`, `graph_test_reach`, `graph_history_hotspots`, `graph_run_audit`, `graph_file_impact`, `graph_memory_links` |
| **System Orchestration (`25`)** | `system_init`, `system_catalog`, `system_locate`, `system_impact`, `system_plan`, `system_execute`, `system_resume`, `system_run_status`, `system_graph_status`, `orch_session_start`, `orch_session_send`, `orch_session_status`, `orch_session_cancel`, `orch_permission_mode`, `orch_context_draft`, `orch_fleet_review`, `orch_clash_debate`, `orch_delivery_preview`, `orch_working_memory_read`, `orch_working_memory_write`, `omnigraph_status`, `omnigraph_atoms`, `omnigraph_publish`, `omnigraph_branches_diff`, `omnigraph_merge_keep` |
| **Context Graph (`17`)** | `memory_status`, `memory_retrieve`, `memory_source_fingerprints`, `memory_checkpoint`, `memory_record_result`, `context_graph_query`, `context_graph_links`, `context_export_bundle`, `context_import_bundle`, `context_handoff_save`, `context_handoff_load`, `omnigraph_sync_canonical`, `omnigraph_file_context`, `context_omnigraph_atoms`, `omnigraph_branch_diff`, `context_omnigraph_merge_keep`, `context_memory_links_for_file` |
| **Skill Foundry (`8`)** | `skill_scaffold`, `skill_validate`, `skill_package`, `skill_eval_triggers`, `skill_optimize_description`, `skill_budget_check`, `skill_vet`, `skill_cost_audit` |
| **Agent Guardrails (`4`)** | `guardrails_inspect_policy`, `guardrails_init_policy`, `guardrails_check_command`, `guardrails_loop_status` |
| **SkillCache (`9`)** | `skillcache_status`, `skillcache_gate1`, `skillcache_traces`, `skillcache_compile`, `skillcache_capsules_list`, `skillcache_capsule_inspect`, `skillcache_invalidate`, `skillcache_requalify`, `skillcache_retire` |
| **LangGraph Builder (`6`)** | `langgraph_plan`, `langgraph_create`, `langgraph_check`, `langgraph_project_plan`, `langgraph_project_create`, `langgraph_project_inspect` |

## Target Root & Security

- **Desktop Extension (`.mcpb`)**: Sets `AI_INFRA_ROOT` + `AI_INFRA_RESTRICT_ROOT=1`; workspace path arguments are canonicalized inside `AI_INFRA_ROOT` (while non-path parameters such as Omnigraph git/branch refs are left untouched).
- **Claude Code / Codex CLI (`cwd: "."`)**: Pass explicit `project` / `root` / `path` arguments targeting your repository root; calls omitting paths while `cwd` is inside a plugin or cache directory fail closed (`isError: true`).

## Skills & Non-Colliding Slash Commands

- Eight skills in `skills/` include `ai-infra-autopilot`, `code-graph-intelligence`, `context-memory-transfer`, `multi-agent-orchestration`, `skill-engineering-suite`, `execution-safety-guardrails`, `skillcache-compiler` and `build-langgraph-agent`.
- Thirteen slash commands in `commands/` include `/mod-status`, `/mod-autopilot`, `/mod-map`, `/mod-plan`, `/mod-context`, `/mod-omnigraph`, `/mod-export`, `/mod-import`, `/mod-guard`, `/mod-vet`, `/mod-cost`, `/mod-skillcache` and `/mod-langgraph`.

## License

Apache-2.0 — see [LICENSE](LICENSE).
