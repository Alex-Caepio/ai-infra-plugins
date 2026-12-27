# LangGraph Builder

Enable this extension individually or use the bundled skill in AI Infrastructure Mod. Ask to generate a Python LangGraph agent with a tool loop or a review team.

Use the absolute workspace root in `project`. Pass the [sample](support-reply.json) as an inline `spec` object to `langgraph_plan`. Inspect its graph and limits. Use `langgraph_create` with the returned `plan_id` and the same inputs to create `agents/support-reply/`. Then call `langgraph_check` with the project and name.

The local generator runs offline. The generated README covers Python dependencies, testing, chat model setup, human decisions and recovery. The [schema](agent.schema.json) describes the allowed options.

All generated projects include `SERVER.md` for running an authenticated HTTP API with a PostgreSQL queue, resumable workers and durable checkpoints. Server dependencies are optional.

A [visual diagram](support.flow.json) exported from the Codex or DeepSeek editor can also be supplied as `spec` to `langgraph_plan` and `langgraph_create`. See [flow.schema.json](flow.schema.json).
