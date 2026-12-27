---
name: mod-langgraph
description: Plan, create or check a standalone Python LangGraph agent using the suite.
argument-hint: "[plan | create | check] <agent name and task>"
---

Follow the `build-langgraph-agent` skill for `$ARGUMENTS` in the target repository.
Use `langgraph_plan` to preview a workflow. For creation, pass that plan ID and the
unchanged specification to `langgraph_create`. Use `langgraph_check` for static
verification. Report the generated project location and any tests actually run.
