---
name: graph-map
description: Open the AI Infrastructure Graph Map workbench for this Codex project, including task history, live replay, code review, Fixer comparisons, traces and evaluations.
---

Use the graph-map-codex MCP tool graph_map_open with the current project's absolute path. Pass the current Codex thread ID if available. Open the returned local link in the in-app browser when requested, or give the user the clickable link. Each launch link is single-use. Use the same tool for a fresh link.

If MCP is unavailable, run `node ../../codex/graph-map.mjs --project "/absolute/project"` relative to this skill directory. The workbench is scoped to one project and listens on loopback. Keep the workbench running during edits for live capture. A new Codex session with trusted plugin hooks is needed for ongoing task events.

Use Graph Map for dependencies and source, Trajectory for agent actions, Review for comparing Git or captured tasks and previewing fixes, and Agent trace & evals for runs. Review model requests use Codex. Only apply the specific edits the user approves in the workbench. Version comparisons are read-only.
