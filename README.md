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
| **`ai-infra-mod`** *(Unified Suite + `.mcpb`)* | `0.2.0` | `ai-infra-mod` (`764K`) + `6` sibling ELFs in `bin/` | `8/8` | `80` (`79` + `mod_status`) | `7` / `12` (`mod-*`) / `9` | Single multiplexed 80-tool MCP router, 9-role unified hook router (Claude, Codex & Antigravity native JSON), CLI suite router across all 6 engines, `AI_INFRA_ROOT` + `AI_INFRA_RESTRICT_ROOT=1` containment, and `.mcpb` v0.2.0 bundle (`dist/ai-infra-mod.mcpb`, `40,590,139` bytes). |
| **Marketplace Total (`7` plugins)** | — | **7 standalone + unified binaries** | **`1,934` passed (`1` ignored)** | **`79` modular / `80` suite** | **`25`+`7` / `27`+`12` / `14`+`9`** | **Plugin-dir `cwd` guard & containment across Claude Code, Codex CLI, Antigravity Extensions, and `.mcpb`.** |

> Подробный архитектурный анализ и матрица декуплинга (`PR #98–#112`, на русском): [`ANALYSIS.md`](./ANALYSIS.md).  
> Native Antigravity Extensions catalog, zip builder, and hook/agent mapping: [`antigravity/README.md`](./antigravity/README.md).
> [DeepSeek Harness installation, profiles and hook behavior](./deepseek/README.md) cover the seven native Cordis bundles.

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

On Linux x86-64, use Node.js, GNU tar, `dsh` and pnpm. The installer uses the [native DSH bundle format](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md). It installs `ai-infra-mod` by default, with 80 on-demand MCP tools, 19 skills and lifecycle hooks.

```bash
# From this checkout
./deepseek/build-deepseek.mjs --install --profile web

# Launch from the root of the project to work on
cd /path/to/project
AI_INFRA_ROOT="$PWD" dsh web
```

For individual modules, select one or more with `--plugin` in a profile without the suite. All six together expose 79 MCP tools and 52 skills. See the [DeepSeek guide](./deepseek/README.md) for setup without a global CLI, removal, workspace scope and offline verification.

Open **Graph Map → Agent trace & evals** to inspect the subagent tree, follow test calls into OpenTelemetry traces, and compare versioned evaluation snapshots. The [Graph Map guide](./deepseek/AGENT-TRACING-AND-EVALS.md) shows how to define scenarios, repeat them in disposable clones, and review automatic checks alongside human verdicts.

The Web UI registers conversation tabs for all six subsystems beside Chat and Trajectory. Graph Map includes its existing interactive WASM explorer. System Orchestration, Context Graph, Skill Foundry, Agent Guardrails and SkillCache provide project-scoped dashboards backed by their respective MCP engines.

## Google Antigravity Extensions (`antigravity/`)

Self-contained native Antigravity Extensions live under [`antigravity/`](./antigravity/) alongside [`antigravity/marketplace.json`](./antigravity/marketplace.json) and [`antigravity/build-antigravity.sh`](./antigravity/build-antigravity.sh):

- **`ai-infra-mod` (`0.2.0`, enabled by default `"disabled": false`)**: `80` disambiguated MCP tools (`mcp_config.json`), native lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`), `rules/AGENTS.md`, `19` unique skills (`skills/`), and `6` native subagents (`agents/`).
- **`6` modular extensions (`"disabled": true` by default)**: `graph-map`, `system-orchestration`, `context-graph`, `skill-foundry`, `agent-guardrails`, and `skillcache` — toggleable individually without duplicate hooks or tool collisions (`71` skills and `17` agents total across all 7 extensions).
- **Antigravity Release Archives (`antigravity-v0.2.0`)**: downloadable `.zip` packages verified by `sha256` in `antigravity/marketplace.json`, preserving Unix `0755` executable permissions on `bin/*`.

```bash
# Install via Antigravity CLI from remote marketplace or local checkout
agy plugin validate --strict ./antigravity/marketplace.json
agy plugin install https://github.com/Alex-Caepio/ai-infra-plugins/releases/download/antigravity-v0.2.0/ai-infra-mod-antigravity.zip

# Or install all 7 extensions locally into ~/.gemini/config/plugins/ and build .zip archives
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

# Validate / load from a local checkout
claude plugin validate --strict ./.claude-plugin/marketplace.json
claude plugin validate --strict ./plugins/ai-infra-mod
claude --plugin-dir ./plugins/ai-infra-mod
```

> **Note on `context-graph` hooks manifest**: Claude Code automatically loads `hooks/hooks.json`, `commands/`, `skills/`, and `.mcp.json` when present at standard plugin paths; `.claude-plugin/plugin.json` intentionally omits redundant pointers to those default paths so `claude plugin list` loads hooks without duplicate-hook errors.

## Claude Desktop Extension (`.mcpb`)

Install the prebuilt Desktop Extension (`0.2.0`, `40,590,139` bytes, `sha256: f4734876c128e473540ee2a73c1a7cc4911f3ad32dcec6b8deb0bcc58f18ccfe`) from [`plugins/ai-infra-mod/dist/ai-infra-mod.mcpb`](./plugins/ai-infra-mod/dist/ai-infra-mod.mcpb) (also attached to GitHub Release `antigravity-v0.2.0`) via **Claude Desktop -> Settings -> Extensions**:

- Configures `server.type: "binary"` (`${__dirname}/bin/ai-infra-mod mcp`) with all 6 sibling ELFs (`graph-map`, `orch-engine`, `context-graph-engine`, `skill-foundry`, `guardrails`, `skillcache-engine`) bundled in `bin/`.
- Prompts once for `user_config.projectDir`, exporting `AI_INFRA_ROOT` and `AI_INFRA_RESTRICT_ROOT=1` so all 80 tools canonicalize paths inside `AI_INFRA_ROOT` and reject path-escape attempts (`isError: true`).

## Codex Desktop and CLI

For Graph Map with Codex threads, live Trajectory and Replay, Code View, Request Flow, evaluations, review tasks and Fixer previews, install the [Codex workbench](./codex/README.md) from this checkout. Tested on Linux x86-64 with Node 26.14.0 and Codex CLI 0.179.0.

```bash
node codex/install.mjs --install
node codex/verify.mjs
```

Review the bundled commands in **Settings → Hooks** or `/hooks` before using live task capture. Verification exits with code 2 while hook trust is pending. In a new Codex conversation, ask to open Graph Map for the current project. The installed suite includes all six engines and the `graph_map_open` MCP tool. Its project-scoped UI opens in the Codex browser panel or a local browser.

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
codex plugin list --json
```

**Important note on MCP `cwd` safety**: `.codex-mcp.json` uses `"command": "./bin/<binary>"` with `"cwd": "."`, and Antigravity `mcp_config.json` uses `"cwd": "${PLUGIN_ROOT}"`. All 7 MCP servers detect Claude (`~/.claude/plugins/cache`), Codex (`~/.codex/plugins/cache`), and Antigravity (`~/.gemini/config/plugins` / `plugin.json` / `mcp_config.json`) plugin directories BEFORE walking ancestors and reject omitted or `"."`/`"./."` target arguments (`isError: true`) unless `AI_INFRA_ROOT` or MCP `roots/list` is provided. Always pass explicit `"project"` / `"root"` / `"path"` pointing to your target repository when calling MCP tools.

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

# Stdio MCP JSON-RPC 2.0 handshake + tool discovery (80 tools on ai-infra-mod)
printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0.1"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | ./plugins/ai-infra-mod/bin/ai-infra-mod mcp
```

## Continuous integration

[CI](.github/workflows/ci.yml) runs on pull requests, pushes to `main` and manual runs from **Actions → CI → Run workflow**. The Linux x86-64 jobs run independently.

- **Marketplaces and packages** checks JSON, plugin names, versions and MCP commands across the four catalogs. It builds Antigravity ZIPs and checks the archives and the bundled Claude Desktop package.
- **DeepSeek Harness** checks scripts and runs the [unit and integration tests](deepseek/README.md#сборка-и-тестирование) with temporary profiles and scripted model responses. No API keys are needed.
- **Rust** runs `cargo test --workspace --locked` for each plugin and compiles the Graph Map and System Orchestration UIs for WebAssembly. A failure in one plugin leaves the others running.

To reproduce the packaging checks from the repository root, use a temporary output directory.

```bash
dist="$(mktemp -d)"
./antigravity/build-antigravity.sh --dist-dir "$dist"
python3 .github/scripts/check-packages.py "$dist"
```

## Building All 7 Plugins from Source

Each plugin ships its own `Cargo.lock` so tests and release builds run cleanly `--offline --locked` without polluting the plugin tree (use an external `CARGO_TARGET_DIR`):

### Single-Crate & Workspace Plugins (`agent-guardrails`, `skill-foundry`, `skillcache`, `ai-infra-mod`, `context-graph`)

```bash
# Single-crate plugins: agent-guardrails, skill-foundry, skillcache, ai-infra-mod
for p in agent-guardrails skill-foundry skillcache ai-infra-mod; do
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
