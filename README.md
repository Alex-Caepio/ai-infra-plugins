# ai-infra-plugins

[![CI](https://github.com/Alex-Caepio/ai-infra-plugins/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Alex-Caepio/ai-infra-plugins/actions/workflows/ci.yml)

Standalone, cross-platform **Claude Code (`2.1.278`+)**, **Codex CLI (`0.169.0`)**, **Google Antigravity Extensions**, **DeepSeek Harness (`0.3.0-rc.4`)**, and **Claude Desktop (`.mcpb`)** plugin suite & marketplace extracted from `AI-Infrastructure` (`PR #98–#112`).

Every plugin in `./plugins/` and native extension in `./antigravity/` is self-contained (zero path/runtime dependencies back to `AI-Infrastructure`, zero `target/` or root `CLAUDE.md`), ships stripped Linux x86_64 Rust binaries in `bin/`, exposes a stdio JSON-RPC `2025-06-18` MCP server (`<bin> mcp`), and shares uniform `plugin-cwd` guardrails across Claude, Codex, and Antigravity (`~/.gemini/config/plugins/<name>/`).

## Plugins Summary

| Plugin | Version | Binary (`bin/`, stripped ELF) | Verified Tests | MCP Tools | Skills / Commands / Hooks | Highlights |
| :--- | :---: | :--- | :---: | :---: | :---: | :--- |
| **`graph-map`** | `0.2.0` | `graph-map` (`42M`) | `615/615` | `16` | `4` / `3` / — | 13-language native AST graph engine (`tree-sitter` IR, zero external Python required), Cargo/git/PR blast-radius, layers/cycles/test-reach, Claude/Codex/Harness run audit, embedded WASM Canvas2D/SVG UI (`1.7M` `graph_map_ui_bg.wasm`), CSRF-protected HTTP/SSE API. |
| **`system-orchestration`** | `0.1.0` | `orch-engine` (`38M`) | `961/962` (`1` gated) | `25` | `6` / `6` / `3` | Multi-repo `system` plan/execute, embedded **Omnigraph** (`system_graph` + interactive explorer), live SSE stream & permission prompts/rules, session scheduler & inbox, fleet review, clash debate, SDD delivery previews, SQLite `RunWorkingMemory`, `attach`, Antigravity `subagent-gate`/`dispatch`, embedded WASM UI (`6.5M` `orch_ui_bg.wasm`). |
| **`context-graph`** | `0.1.0` | `context-graph-engine` (`13M`) | `169/169` | `17` | `6` / `8` / `6` (`3` matchers) | Project Brain, Memory Bank, SQLite FTS5 retrieval, unified N-hop `graph_nodes`/`graph_edges`, **Omnigraph** atoms & branch `merge-keep` integration, session handoffs, SHA-256 `context-graph-bundle-v1` export/import, Claude/Codex/Antigravity memory hooks. |
| **`skill-foundry`** | `0.1.0` | `skill-foundry` (`7.1M`) | `23/23` | `8` | `4` / `4` / — | Skill scaffold/validate/package, SQLite WAL `QueryMemoCache` + Gate-1 prefilter, ROI-tracked optimization, SkillCache multi-arm economics `benchmark` (`model_calls`, `deopt_rate`, `list_price_usd`, `compile_usd`, `breakeven_reuses`), SHA-256 `cl100k` budget linter, `8+4` `vet-skill`, dual-host BTE `cost-audit`, hardened standalone HTML/OOXML review UI. |
| **`agent-guardrails`** | `0.1.0` | `guardrails` (`3.0M`) | `20/20` | `4` | `2` / `2` / `5` | POSIX AST `bash-guard` (`rg --pre`/dangerous commands), `$TMPDIR` command & error-signature-scoped `edit-loop` breakers (`PostToolUse`), settled naming checks, `/tmp` `flock` + `O_NOFOLLOW` write locks, 7 presets + Claude/Codex/Antigravity hooks. |
| **`skillcache`** | `0.1.0` | `skillcache-engine` (`9.2M`) | `138/138` | `9` | `3` / `4` / — | Standalone SkillCache trace compiler (`active`/`hybrid`/`textual` capsules), static Gate-1 dataflow/secret validator, network-isolated Gate-2/Gate-3 `bwrap`/`--unshare-net` sandbox executor, private SQLite capsule lifecycle (`invalidate`, `requalify`, `retire`), multicall `skillcache-run`/`skillcache-tool`. |
| **[`langgraph-builder`](./plugins/langgraph-builder/)** | `0.2.0` | `langgraph-builder` (`1.0M`) | `16/16` Rust + `45/45` generated + `8/8` Lab + `4/4` streaming | `6` | `1` / `1` / — | Create and edit multi-file Python LangChain/LangGraph applications and generate standalone LangGraph agents with read-only tools or a review team, human approval, SQLite or a PostgreSQL queue with resumable workers. |
| **`ai-infra-mod`** *(Unified Suite + `.mcpb`)* | `0.2.0` | `ai-infra-mod` (`944K`) + `7` sibling ELFs in `bin/` | `8/8` | `86` (`85` + `mod_status`) | `8` / `13` (`mod-*`) / `9` | Single multiplexed 86-tool MCP router, 9-role unified hook router (Claude, Codex & Antigravity native JSON), CLI suite router across all 7 engines, `AI_INFRA_ROOT` + `AI_INFRA_RESTRICT_ROOT=1` containment, and `.mcpb` v0.2.0 bundle (`dist/ai-infra-mod.mcpb`, `42,012,623` bytes). |
| **Marketplace Total (`8` plugins)** | — | **7 standalone engines + unified router** | **`1,948` Rust passed (`1` ignored) + `45` generated + `8` Lab** | **`85` modular / `86` suite** | **`26`+`8` / `28`+`13` / `14`+`9`** | **Plugin-dir `cwd` guard & containment across Claude Code, Codex CLI, Antigravity Extensions, and `.mcpb`.** |

> Подробный архитектурный анализ и матрица декуплинга (`PR #98–#112`, на русском): [`ANALYSIS.md`](./ANALYSIS.md).  
> Native Antigravity Extensions catalog, zip builder, and hook/agent mapping: [`antigravity/README.md`](./antigravity/README.md).
> [DeepSeek Harness installation, profiles and hook behavior](./deepseek/README.md) cover the eight native Cordis bundles.

## LangGraph Builder

In **Python-проект**, select the edge before the answer and choose **+ RAG · Поиск по документам → Семантический · pgvector**. The [Knowledge Base guide](docs/langgraph-builder/rag.md) covers local E5 embeddings, PostgreSQL collections, resumable indexing and citations in run history.

Open **LangGraph Builder → Конструктор агентов** in Codex Workbench or DeepSeek Harness to [draw a LangChain agent](./docs/langgraph-builder/canvas/README.md). Connect models and tools, add approval gates, loops and parallel branches, inspect the Python trace in Lab and confirm the project plan. Use **Запуск с DeepSeek** to stream a paid run from the canvas with highlighted steps, tool events, cancellation and recovery. The same [diagram file](./plugins/langgraph-builder/support.flow.json) works with the CLI and MCP.

In a generated project, [edit LangGraph nodes and conditional routes](./docs/langgraph-builder/canvas/README.md#пример-узла-и-условного-перехода) in `agent/graph.py`. Preview the diagram while you type and press **Ctrl+S** to update the canvas. Valid canvas edits automatically update the Python declarations and JSON files.

Open **LangGraph Builder → LangGraph Lab** in the Codex workbench or DeepSeek Harness for [eight interactive lessons](./docs/langgraph-builder/README.md#langgraph-lab). Explore recorded traces offline or run the bundled Python graphs one step at a time, inspect State, fork checkpoints and recover from simulated failures.

Ask the `build-langgraph-agent` skill to scaffold a review team or a tool-using agent. Both templates run as independent Python projects. To preview the sample directly from this checkout, run

```bash
./plugins/ai-infra-mod/bin/ai-infra-mod langgraph plan --project "$PWD" --spec plugins/langgraph-builder/support-reply.json --json
```

Choose `deepseek` or `openai` for a hosted model. In the Codex workbench or DeepSeek Harness, use **Общий ключ DeepSeek** in LangGraph Builder once for all projects of the current OS user. The **DeepSeek API key** and **OpenAI API key** forms save separate keys for individual agents. See the [provider setup](./plugins/langgraph-builder/README.md#provider-api-keys).

For server execution, follow [SERVER.md](./plugins/langgraph-builder/templates/common/SERVER.md) inside each generated project. The API accepts authenticated events and workers resume unfinished jobs from PostgreSQL after a restart. Local SQLite execution remains available without the server extra.

The [plugin guide](./plugins/langgraph-builder/README.md) covers creation, verification and execution. The [Russian walkthrough](./docs/langgraph-builder/README.md) includes the graph diagrams and a runnable approval and recovery example. Use the local checkout or the bundled desktop package for these changes until the marketplace release is published.

## Standalone GitHub Repositories & Releases

- Marketplace & Antigravity Releases (`antigravity-v0.2.0`): <https://github.com/Alex-Caepio/ai-infra-plugins>
- `ai-infra-mod` *(all-in-one suite + `.mcpb`)*: <https://github.com/Alex-Caepio/ai-infra-mod>
- `graph-map`: <https://github.com/Alex-Caepio/graph-map>
- `system-orchestration`: <https://github.com/Alex-Caepio/system-orchestration>
- `context-graph`: <https://github.com/Alex-Caepio/context-graph>
- `skill-foundry`: <https://github.com/Alex-Caepio/skill-foundry>
- `agent-guardrails`: <https://github.com/Alex-Caepio/agent-guardrails>
- `skillcache`: <https://github.com/Alex-Caepio/skillcache>

## DeepSeek Harness (`deepseek/`)

On Linux x86-64, use Node.js, GNU tar, `dsh` and pnpm. The installer uses the [native DSH bundle format](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md). It installs `ai-infra-mod` by default, with 86 on-demand MCP tools, 20 skills and lifecycle hooks.

```bash
# From this checkout
./deepseek/build-deepseek.mjs --install --profile web

# Launch from the root of the project to work on
cd /path/to/project
AI_INFRA_ROOT="$PWD" dsh web
```

For individual modules, select one or more with `--plugin` in a profile without the suite. All seven together expose 85 MCP tools and 53 skills. See the [DeepSeek guide](./deepseek/README.md) for setup without a global CLI, removal, workspace scope and offline verification.

Open **Graph Map → Agent trace & evals** to inspect the subagent tree, follow test calls into OpenTelemetry traces, and compare versioned evaluation snapshots. The [Graph Map guide](./deepseek/AGENT-TRACING-AND-EVALS.md) shows how to define scenarios, repeat them in disposable clones, and review automatic checks alongside human verdicts.

The Web UI registers conversation tabs for all seven subsystems beside Chat and Trajectory. Graph Map includes its existing interactive WASM explorer. System Orchestration, Context Graph, Skill Foundry, Agent Guardrails, SkillCache and LangGraph Builder provide project-scoped dashboards backed by their respective MCP engines.

## Google Antigravity Extensions (`antigravity/`)

Self-contained native Antigravity Extensions live under [`antigravity/`](./antigravity/) alongside [`antigravity/marketplace.json`](./antigravity/marketplace.json) and [`antigravity/build-antigravity.sh`](./antigravity/build-antigravity.sh):

- **`ai-infra-mod` (`0.2.0`, enabled by default `"disabled": false`)**: `86` disambiguated MCP tools (`mcp_config.json`), native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), `rules/AGENTS.md`, `20` skills (`skills/`), and `6` native subagents (`agents/`).
- **`7` modular extensions (`"disabled": true` by default)**: `graph-map`, `system-orchestration`, `context-graph`, `skill-foundry`, `agent-guardrails`, `skillcache`, and `langgraph-builder` — toggleable individually without duplicate hooks or tool collisions (`73` skill entries and `17` agents total across all 8 extensions).
- The LangGraph Builder and updated suite archives can be built locally. The URLs for these two entries in `antigravity/marketplace.json` target the next release.

```bash
# Build locally and install the suite
agy plugin validate --strict ./antigravity/marketplace.json
./antigravity/build-antigravity.sh --dist-dir ./dist/antigravity
agy plugin install ./dist/antigravity/ai-infra-mod-antigravity.zip

# Or install all 8 extensions locally into ~/.gemini/config/plugins/ and build .zip archives
./antigravity/build-antigravity.sh --install --dist-dir ./dist/antigravity
agy plugin list --json
```

## Claude Code Installation & Validation

Verified against `claude` (`2.1.278`+):

```bash
# Register the GitHub marketplace and install the unified suite or individual plugins
claude plugin marketplace add Alex-Caepio/ai-infra-plugins
claude plugin install ai-infra-mod@ai-infra-plugins --scope user

# Or install individual modular plugins
claude plugin install graph-map@ai-infra-plugins --scope user
claude plugin install system-orchestration@ai-infra-plugins --scope user
claude plugin install context-graph@ai-infra-plugins --scope user
claude plugin install skill-foundry@ai-infra-plugins --scope user
claude plugin install agent-guardrails@ai-infra-plugins --scope user
claude plugin install skillcache@ai-infra-plugins --scope user
claude plugin install langgraph-builder@ai-infra-plugins --scope user

# Validate / load from a local checkout
claude plugin validate --strict ./.claude-plugin/marketplace.json
claude plugin validate --strict ./plugins/langgraph-builder
claude plugin validate --strict ./plugins/ai-infra-mod
claude --plugin-dir ./plugins/ai-infra-mod
```

> **Note on `context-graph` hooks manifest**: Claude Code automatically loads `hooks/hooks.json`, `commands/`, `skills/`, and `.mcp.json` when present at standard plugin paths; `.claude-plugin/plugin.json` intentionally omits redundant pointers to those default paths so `claude plugin list` loads hooks without duplicate-hook errors.

## Claude Desktop Extension (`.mcpb`)

Install the prebuilt Desktop Extension (`0.2.0`, `42,012,623` bytes, `sha256: 29dd518d792e45d01a461c9968b0b4825b1f6e69b0c3ac80036503268a36d294`) from [`plugins/ai-infra-mod/dist/ai-infra-mod.mcpb`](./plugins/ai-infra-mod/dist/ai-infra-mod.mcpb) via **Claude Desktop -> Settings -> Extensions**:

- Configures `server.type: "binary"` (`${__dirname}/bin/ai-infra-mod mcp`) with all 7 sibling ELFs (`graph-map`, `orch-engine`, `context-graph-engine`, `skill-foundry`, `guardrails`, `skillcache-engine`, `langgraph-builder`) bundled in `bin/`.
- Prompts once for `user_config.projectDir`, exporting `AI_INFRA_ROOT` and `AI_INFRA_RESTRICT_ROOT=1` so all 86 tools canonicalize paths inside `AI_INFRA_ROOT` and reject path-escape attempts (`isError: true`).

## Codex Desktop and CLI

For Graph Map with Codex threads, live Trajectory and Replay, Code View, Request Flow, evaluations, review tasks and Fixer previews, install the [Codex workbench](./codex/README.md) from this checkout. Tested on Linux x86-64 with Node 26.14.0 and Codex CLI 0.179.0.

```bash
node codex/install.mjs --install
node codex/verify.mjs
```

Review the bundled commands in **Settings → Hooks** or `/hooks` before using live task capture. Verification exits with code 2 while hook trust is pending. In a new Codex conversation, ask to open Graph Map for the current project. The installed suite includes all seven engines and the `graph_map_open` MCP tool. Its project-scoped UI opens in the Codex browser panel or a local browser.

### Base marketplace

For engine-only packages, the original marketplace remains available. Choose one marketplace source for `ai-infra-plugins` and avoid enabling the suite and duplicate engine hooks together.

```bash
# Register the GitHub (or local checkout) marketplace (.agents/plugins/marketplace.json)
codex plugin marketplace add https://github.com/Alex-Caepio/ai-infra-plugins.git
# Or from a cloned local directory:
codex plugin marketplace add .

# Install the unified suite or individual plugins and verify loaded state
codex plugin add ai-infra-mod@ai-infra-plugins
codex plugin add graph-map@ai-infra-plugins
codex plugin add system-orchestration@ai-infra-plugins
codex plugin add context-graph@ai-infra-plugins
codex plugin add skill-foundry@ai-infra-plugins
codex plugin add agent-guardrails@ai-infra-plugins
codex plugin add skillcache@ai-infra-plugins
codex plugin add langgraph-builder@ai-infra-plugins
codex plugin list --json
```

**Important note on MCP `cwd` safety**: `.codex-mcp.json` uses `"command": "./bin/<binary>"` with `"cwd": "."`, and Antigravity `mcp_config.json` uses `"cwd": "${PLUGIN_ROOT}"`. All 8 MCP servers detect Claude (`~/.claude/plugins/cache`), Codex (`~/.codex/plugins/cache`), and Antigravity (`~/.gemini/config/plugins` / `plugin.json` / `mcp_config.json`) plugin directories BEFORE walking ancestors and reject omitted or `"."`/`"./."` target arguments (`isError: true`) unless `AI_INFRA_ROOT` or MCP `roots/list` is provided. Always pass explicit `"project"` / `"root"` / `"path"` pointing to your target repository when calling MCP tools.

## Direct CLI & MCP Smoke Checks

```bash
./plugins/ai-infra-mod/bin/ai-infra-mod --help
./plugins/ai-infra-mod/bin/ai-infra-mod status --project . --json
./plugins/graph-map/bin/graph-map --help
./plugins/system-orchestration/bin/orch-engine --help
./plugins/context-graph/bin/context-graph-engine --help
./plugins/skill-foundry/bin/skill-foundry --help
./plugins/agent-guardrails/bin/guardrails --help
./plugins/skillcache/bin/skillcache-engine --help

# Stdio MCP JSON-RPC 2.0 handshake + tool discovery (86 tools on ai-infra-mod)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0.1"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | ./plugins/ai-infra-mod/bin/ai-infra-mod mcp
```

## Continuous integration

[CI](.github/workflows/ci.yml) runs on pull requests, pushes to `main` and manual runs from **Actions → CI → Run workflow**. The Linux x86-64 jobs run independently.

- **Marketplaces and packages** checks JSON, plugin names, versions and MCP commands across the four catalogs. It builds Antigravity ZIPs and checks the archives and the bundled Claude Desktop package.
- **DeepSeek Harness** checks scripts and runs the [unit and integration tests](deepseek/README.md#сборка-и-тестирование) with temporary profiles and scripted model responses. No API keys are needed.
- **Rust** runs `cargo test --workspace --locked` for each plugin and compiles the Graph Map and System Orchestration UIs for WebAssembly. The LangGraph Builder job also compares the packaged generator with the source build and runs both local applications and PostgreSQL restart tests without model calls.

To reproduce the packaging checks from the repository root, use a temporary output directory.

```bash
dist="$(mktemp -d)"
./antigravity/build-antigravity.sh --dist-dir "$dist"
python3 .github/scripts/check-packages.py "$dist"
```

## Building All 8 Plugins from Source

Each plugin ships its own `Cargo.lock` so tests and release builds run cleanly `--offline --locked` without polluting the plugin tree (use an external `CARGO_TARGET_DIR`):

### Single-Crate & Workspace Plugins (`agent-guardrails`, `skill-foundry`, `skillcache`, `langgraph-builder`, `ai-infra-mod`, `context-graph`)

```bash
# Single-crate plugins: agent-guardrails, skill-foundry, skillcache, langgraph-builder, ai-infra-mod
for p in agent-guardrails skill-foundry skillcache langgraph-builder ai-infra-mod; do
  (
    cd "plugins/$p"
    CARGO_TARGET_DIR="../../.build-local/$p" CARGO_INCREMENTAL=0 cargo test --offline --locked
    CARGO_TARGET_DIR="../../.build-local/$p" CARGO_INCREMENTAL=0 cargo build --release --offline --locked
  )
done

# Multi-crate workspace plugin: context-graph
(
  cd plugins/context-graph
  CARGO_TARGET_DIR=../../.build-local/context-graph CARGO_INCREMENTAL=0 cargo test --workspace --offline --locked
  CARGO_TARGET_DIR=../../.build-local/context-graph CARGO_INCREMENTAL=0 cargo build --release --offline --locked --bin context-graph-engine
)
```

### WASM-Embedded Plugins (`graph-map`, `system-orchestration`)

Both `graph-map` and `system-orchestration` include precompiled WASM + JS assets on disk (`crates/graph-map-cli/web/assets/` and `web/assets/`) embedded automatically at compile time. Rebuilding the native binary works directly with `--offline --locked`; to recompile the frontend WASM bundles themselves (`rustup target add wasm32-unknown-unknown` + `wasm-bindgen-cli` `0.2.130`):

```bash
# graph-map (rebuild optional WASM bundle + workspace test/release binary)
(
  cd plugins/graph-map
  CARGO_TARGET_DIR=../../.build-local/graph-map cargo build -p graph-map-ui --target wasm32-unknown-unknown --release --offline --locked
  wasm-bindgen --target web --no-typescript --out-name graph_map_ui --out-dir crates/graph-map-cli/web/assets \
    ../../.build-local/graph-map/wasm32-unknown-unknown/release/graph_map_ui.wasm
  CARGO_TARGET_DIR=../../.build-local/graph-map CARGO_INCREMENTAL=0 cargo test --workspace --offline --locked
  CARGO_TARGET_DIR=../../.build-local/graph-map CARGO_INCREMENTAL=0 cargo build --release --offline --locked --bin graph-map
)

# system-orchestration (rebuild optional WASM bundle + workspace test/release binary)
(
  cd plugins/system-orchestration
  CARGO_TARGET_DIR=../../.build-local/system-orchestration cargo build -p orch-ui --target wasm32-unknown-unknown --release --offline --locked
  wasm-bindgen --target web --no-typescript --out-name orch_ui --out-dir web/assets \
    ../../.build-local/system-orchestration/wasm32-unknown-unknown/release/orch_ui.wasm
  CARGO_TARGET_DIR=../../.build-local/system-orchestration CARGO_INCREMENTAL=0 cargo test --workspace --offline --locked
  CARGO_TARGET_DIR=../../.build-local/system-orchestration CARGO_INCREMENTAL=0 cargo build --release --offline --locked --bin orch-engine
)
```
