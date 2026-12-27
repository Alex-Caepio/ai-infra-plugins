---
name: build-langgraph-agent
description: "Build LangChain agents from visual diagrams or templates, teach LangGraph with Lab and inspect Python projects with tools, parallel reviewers, human approval and resumable SQLite or PostgreSQL execution."
---

# Build a LangGraph agent


For a new standalone multi-file application, use `langgraph_project_plan` and
`langgraph_project_create` (or **Новое Python-приложение** in the Workbench).
Supply a kebab-case name, `kind` (`workflow`, `parallel`, `chain`, `agent`),
`provider` (`fake`, `deepseek`, `openai`) and `goal`. Optionally set `http`,
`model`, and for `workflow` a list of blocks with `id` and `kind`
(`normalize`, `model`, `lookup`, `format`, `passthrough`).
Review the exact plan, including dependencies, tests and the AST diagram,
before creating the package using its plan ID. Existing trees are preserved.
The app has a normal src layout and can run independently. Its tests use
the local model and never require a provider key. Supply deployment keys
through environment variables, not the spec.

For an ordinary existing Python package, use `langgraph_project_inspect` with its project root and optional `backend: "auto"`. The same feature is in LangGraph Builder → **Открыть Python-приложение**. Graphify builds a dependency map from a temporary source snapshot and the static AST analyzer resolves graph registrations, conditions, joins and callback references. Inspect `index.status`, `graphs[].partial` and diagnostics before relying on coverage. Open the local project editor to edit several Python files and graph registrations with live previews. Review the multi-file diff before applying a revision-checked plan. The preview compiles changed modules without executing them. Graphify refreshes after saving and external edits. Dynamic graph portions remain editable in Python.

For Classic RAG, choose **Настроить RAG после создания** when creating
a workflow, or **Python-проект → incoming edge of the answer node → + RAG ·
Поиск по документам**. Select the question and answer string fields of a
TypedDict State. Try **Пример магазина** or upload up to 10 UTF-8 TXT or
Markdown files (64 KiB total). Test the lexical search locally. Review the
diff before saving, as complete texts are copied into builder_rag.py. In Lab
check a match, click [1] to inspect the passage, then test a miss. The empty
branch skips the answer model. On confirmed DeepSeek runs the selected
passages go to the provider.

For semantic search in that dialog choose **Семантический · pgvector**.
Check the displayed PostgreSQL destination before publishing files. Choose
a workspace collection version or **Индексировать и опубликовать**. Resume
partial indexes with **Продолжить индексацию**. Local multilingual E5
produces 384-dimensional vectors. Test a paraphrase and an unrelated query
with **Проверить поиск** before adjusting cosine threshold and top-k. Save
the reviewed diff to pin the version in Python. Leave credentials out of
source. A new version needs explicit selection in each graph. Inspect
`index_version`, `context_ids` and `citations` in State and replay.

For **Agentic RAG**, choose **Стратегия RAG → Agentic RAG · решает агент**
in that dialog or on an existing generated Classic collection card. Review
the new Python nodes and save. In Lab try «Привет!» and a question about a
document. In Live compare `decide → answer` and `decide → retrieve → answer`.
A tool binding alone does not mean retrieval ran. Verify the actual
`search_knowledge` call, `rag_query`, `rag_attempts` and numbered references
in the inspector. An empty first search allows one distinct reformulation
at `refine`. The real model receives the question and collection name for
routing. Routing, reformulation and the original answer may each use a
separate model call. Lab's routing choices are deterministic.

For interactive clarification, enable **Уточнять вопрос на схеме** in the
Agentic RAG dialog. This is selected for new graphs. Review the generated
`interrupt()` and `clarify → retrieve` route. Workbench uses PostgreSQL
checkpoints for this mode, including lexical search. On a miss, enter a full
revised question in **RAG Inspector → Уточнить** and select **Продолжить поиск**
or cancel with **Завершить без ответа**. Verify that the same run continues,
`rag_original_question` is preserved, `rag_clarification` contains the reply
and `rag_attempts` resets for up to two further searches. Only one human
clarification is requested per turn. DeepSeek may receive the revised question
and a further reformulation may incur a separate charge.

On the Python diagram, use **RAG Inspector → Фрагменты** to compare each
explicit citation with its source. Use **Контекст** for ordered excerpts and
**State** for before/after fields without leaving Live. When replaying, check
the retrieval step before the answer. Preserve reference numbering from
`context_ids`, even when the answer cites sources in another order.

For architecture questions, inspect `graphs[].architecture` and `registry_ids`
in the same response. Report the primary and secondary patterns with confidence
and Python evidence. Respect `partial` and `inspection_only`. Open **Архитектура →
Обзор проекта** to find agents, highlight matching nodes and compare with
observed calls in the selected history. Use **Каталог архитектур** for a
separate Lab example. Static detection requires no execution or API key.

During a native run, **Архитектура → Выполнение** shows scheduler transitions,
dynamic nodes and tool calls by subgraph invocation. Select **Вызов подграфа**
to follow nested delegation. Separate available tools from observed calls
and check outcomes in the tool inspector. Use the saved PostgreSQL history
to verify past routes without new billing. **Код** shows the source view.
For lazy graphs use a reviewed application factory that returns a loaded graph.

For a guided walkthrough, select **Следовать за выполнением** at launch or
**Автоследование** under a live or saved Python diagram. Follow the active
node down into each tool or subgraph and back to its caller. **Live** opens
on active runs and goes directly to the newest frame. Use a fixed speed
(0.5× to 4×) to review every step. Choose **Live** or **К последнему событию**
to catch up. Playback does not control the worker or trigger new model calls.

For durable native execution, enable **PostgreSQL · фоновый запуск и автовосстановление**
in the run form. The Builder automatically provisions a private local PostgreSQL
cluster and starts it on Workbench restart. PostgreSQL server utilities and
`lab --postgres-requirements` are required in the runtime environment. For an external
database use **История PostgreSQL → Дополнительные настройки** or set
`AI_INFRA_APPLICATION_DATABASE_URL` before starting Workbench. Existing external
connections are preserved; never request a connection string for the default local database.
The worker resumes an interrupted graph from the PostgreSQL checkpointer when
the Workbench restarts for the same workspace. Select the same source revision
and open **История PostgreSQL** and **Архив событий** to inspect saved tasks and State.
Waiting human interrupts require their actual JSON resume value. Uncommitted nodes
can run again, so application side effects must be idempotent. Shared DeepSeek
credentials are resolved at each attempt and never included in the persisted request.

Use the repository root as the absolute `project` for every tool. Keep credentials, client data and code out of the specification. The plan, create and check tools do not execute project code.

For learning requests, open LangGraph Builder → LangGraph Lab in the Codex suite workbench or DeepSeek Harness. Start with a prediction about the next node. Step through the trace, inspect State changes and connect them to the selected node's Python code. Use **Практика** for the exercise. Recorded lessons work without Python. Live mode runs the embedded templates with a fake model and separate SQLite checkpoints. The optional mentor sends a question and graph metadata to a paid provider only on explicit submission. For a terminal-only session, use `langgraph-builder lab --help`. Keep learning sessions separate from real approvals and generated projects.

For visual design, open **LangGraph Builder → Конструктор агентов**. Add blocks from the palette or insert them on an arrow. Connect round execution ports and square model/tool ports. The compound blocks support bounded loops, parallel branches with a reducer and a two-step subgraph. **Запуск в Lab** uses a test model without passing a provider key. Select the START frame to branch with another question. **План проекта → Создать проект** writes a reviewed project and verifies it.

For State and reducer exercises, open **State → Добавить поле**. Try `history`, `list[str]`, **Сложение · add** and compare the preview with `history: Annotated[list[str], add]` in `agent/state.py`. Return only the new items from a Python node. Compare replacement with `operator.add`, `operator.or_` for dictionaries, or `add_messages` for `list[AnyMessage]`. Ask the learner to predict the result at a join. Parallel writes to one replacement field conflict. Reducer updates combine in port order. Apply RemoveMessage outside parallel branches.

The canvas syncs supported annotations in `class State` with `state_fields` in both JSON files. Preserve system fields and Python-only declarations. Check callback references after renaming or deleting fields. Start a new thread after changing the schema. Use the debugger to inspect accumulated values or initialize an unset replacement field.

For node inputs and outputs, try **State → Пример State → Запуск в Lab**. Predict `passes`, `history` and `done` on each visit. Click the State badge or choose **Свойства → Поля State** to edit reads and writes. Compare the node's inputs and observed before/after values in the step history, including branch paths. In linked projects, **Из Python** discovers reads and writes directly from node and router functions in `agent/graph.py`. Check the preview and save. Switch one read or write to another field on the canvas to remap the corresponding Python key. Fill in the expressions behind new reads and typed output stubs. Review the function manually for dynamic keys, shared callbacks and partial analysis. Inferred rules in `state_access` include `"inferred":true` and do not limit callback execution. For built-in nodes use literal `STATE_ACCESS` entries in `agent/graph.py`. Explicit entries for Python handlers take precedence and restrict inputs and returned updates. To restore automatic detection remove the entry or choose **Из Python**. Routers return a route key. Check any selected data before sending it to a paid model.

For live debugging, use **Пример цикла → Отладчик** on the canvas in Lab. Click the round breakpoint on **Три отметки?** and select **Начать отладку**. Press **Шаг** once and **Продолжить** twice. At the second stop, choose `text` in **Поле State**, type `Готово ✓ ✓ ✓` into **Значение State** and click **Применить State → Шаг**. Verify that the loop exits early. A breakpoint pauses before its node. A step runs the whole parallel super-step. Edit only the intended branch and keep pending approvals for human review.

State edits create checkpoints in a separate debug history. Return via **Другой запуск**, choose the saved thread and click **Открыть поток** in the same mode and code version. Start with Lab. In DeepSeek, stepping, continuing or resuming may send edited data to the provider and incur charges.

For parallel work, try **Пример ветвления → Запуск в Lab**. Connect 2–8 named paths from **Разветвление** to one **Объединение**. Watch each path and compare the results. Use one `add_edge` per outgoing path and `graph.add_edge(["a", "b"], "combine")` to wait for both tails in Python. Read results by path name in `state["branches"]`.

Try **Пример вложения → Запуск в Lab** for nested groups. Each split needs its own join. Conditions, routers and approvals can loop inside a branch with an exit to its join. Use `state["branch_path"]` for the full path. Route alternative exits to an explicit `step("joined", merge="join")` so Builder waits for one result per branch.

Try **Пример согласования → Запуск в Lab**. After all active steps finish or pause, select **Решить** on the reply in branch `b`. **Изменить ответ → Одобрить правки** accepts a corrected draft. **На доработку → Комментарий для агента → Отправить на доработку** sends the draft, including any edits, and feedback to **Консультант** (`agent_b`). Lab simulates this step. Another DeepSeek call can incur charges. The text review in `a / x` remains independent and has no revision arrow.

To enable revisions, set **Кому вернуть на доработку** or connect **Доработка** to an agent or Python step in the same branch with a path back to the review. The optional `revise` destination in `graph.add_conditional_edges` syncs both ways. Submitted edits and feedback belong to thread checkpoints. A Python recipient can read `state["text"]` and `state["review"]["comment"]` on that pass. Bind each human decision to its interrupt ID and draft revision.

For older projects, open **Код проекта → На диске**. Use **Обновить** for each file and review the changes before saving `agent/graph.py` and `agent/runtime.py`. Also update `agent/__main__.py` for CLI use and `agent/queue.py` and `agent/api.py` for PostgreSQL. Start a new thread after upgrading.

For feedback loops, connect one branch to an earlier block and keep a path to **Ответ**. Try **Пример цикла → Запуск в Lab** and compare visits in **Шаг графа**. The per-block visit limit `max_iterations` (1–50, default 10) syncs with `MAX_ITERATIONS` in Python. New templates expose the current visit as `state["iteration"]` starting at 1. Each visit to an agent can incur additional model charges.

For a matching generated project, both canvas run panels default to **Код проекта на диске** and show the saved revision. Ask the user to review the code before choosing **Доверяю этой версии кода** themselves. Python runs with their OS permissions and can access the DeepSeek key on paid runs. Keep graph IDs and live callbacks intact. After a code change, each mode starts a separate history for the new revision. For the built-in version select **Схема · встроенный код**.

For live DeepSeek execution, open the drawing or the generated `source.flow.json` in the canvas. Select DeepSeek for every model. Use **Запуск с DeepSeek** to check local settings for this agent name. If a key is missing, direct the user to **Общий ключ DeepSeek** to save it once for all projects of this OS user. An agent-specific **DeepSeek API key** takes priority. Only the user should enter credentials into the masked input. **Запустить с оплатой** sends the question, instructions and relevant intermediate results to DeepSeek. The canvas streams text, active nodes and tool calls. After a stop, check the thread status before resuming. Unfinished steps may run again and incur charges. The editor keeps these checkpoints separate from Lab and from standalone agents.

When a user supplies a saved drawing, pass the full `flow_version: 1` document as `spec` to the same plan and create tools. Keep node IDs, settings, edges and layout intact. Read the selected provider and model ID from each model block. Use a new name to create a separate copy.

For an existing visual project, open its `source.flow.json` in the canvas. Valid canvas edits automatically update Python and JSON. Open **Код проекта → На диске → Редактировать** for `agent/graph.py`, State annotations in `agent/state.py`, node settings in `agent.json`, or the whole drawing in `source.flow.json`. Check the diagram preview and save with **Ctrl+S**. Resolve conflicts before running.

In `configure(graph, step)`, use direct `graph.add_node`, `graph.add_edge` and `graph.add_conditional_edges` calls with literal IDs and branch maps. Preserve built-in handlers such as `step("agent")`. Define custom functions outside `configure`, returning a state update such as `{"text": state["question"].strip()}` for a node or one branch key for a router. Each router has 1–8 named outputs. Fill in generated stubs and preserve the original Python files alongside the exported drawing. The editor uses the system `python3 -I -S` and `ast` without executing project code. Keep the legacy `FLOW_EDGES` markers where present. For an eligible unmodified file, preview **Обновить graph.py** and save to migrate.

1. Choose `tool-loop` for a single model with read-only tools or `review-team` for drafting, parallel facts and policy checks, and human approval. Determine the goal, limits, and a kebab-case name. Default to `fake` for offline use. For Ollama select `chat`. For DeepSeek select `deepseek` and install `.[deepseek]`. For OpenAI select `openai` and install `.[openai]`. New DeepSeek projects reuse the shared key automatically. For individual keys use the matching **DeepSeek API key** or **OpenAI API key** form for that agent name in LangGraph Builder. Deployed workers can use `DEEPSEEK_API_KEY` or `OPENAI_API_KEY` for the selected provider. Never request a key in chat or include it in MCP arguments.
2. Call `langgraph_plan` with `project` and an inline `spec` object like this one.

```json
{"spec_version":1,"name":"support-reply","template":"review-team","goal":"Prepare a response and ask for missing order details.","model":"fake","max_rounds":3,"max_attempts":3,"timeout_seconds":30}
```

3. Show the planned graph, stopping conditions, approval point, files and warnings. For a design request stop at the plan. For a creation request call `langgraph_create` with the same project, spec and returned `plan_id`. On `STALE_PLAN` refresh the plan. Preserve local changes on `TARGET_CONFLICT`.
4. Run `langgraph_check` with `project` and `name`. Report missing and edited files separately. Run the generated tests in an isolated Python environment when in scope. Static checks do not prove execution.
5. Explain the generated README and how to connect real dependencies. A review pauses with a draft, interrupt ID and revision. Only resume with the actual human decision for that draft. For SQLite, use `recover` for interrupted work without a pending decision. The sample receiver stores an approved reply in the chosen database.
6. For a server, generate the same spec and follow `SERVER.md`. Install `server.lock`, run `python -m agent migrate` against the designated PostgreSQL database and run `python -m agent serve` and `python -m agent worker` as separate processes. Supply `AGENT_DATABASE_URL` and API-only `AGENT_API_KEYS` through the deployment environment. Never put secrets in a plan or chat. Reuse an event ID for identical HTTP retries. Workers pick up interrupted jobs automatically. Only submit `recover` for failed jobs after fixing the cause.
