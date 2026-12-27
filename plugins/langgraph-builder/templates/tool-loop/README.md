# __AGENT_NAME__

This LangGraph application alternates model calls and registered read-only tools. It stops on a final answer or after the configured round budget. The project runs from this directory without the generator.

For an HTTP API, a PostgreSQL task queue and restartable workers, follow
[SERVER.md](SERVER.md). The commands below use the local SQLite mode.

## Install and test

Use Linux with Python 3.11 or newer. The dependency lock was tested on Python 3.14. Tests always run with fake models.

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.lock
python -m unittest discover -s tests -v
```

## Model selection

Check the `model` field in `agent.json`. The built-in `fake` model looks up a topic in the local guide when the budget allows a second round. The sample topics are `hours` and `returns`.

For a hosted model, set `model` to the provider ID and install its extra.

| Provider ID | Installation | LangGraph Builder form | Worker environment |
| --- | --- | --- | --- |
| `deepseek` | `python -m pip install -e '.[deepseek]'` | **Общий ключ DeepSeek** or **DeepSeek API key** | `DEEPSEEK_API_KEY` |
| `openai` | `python -m pip install -e '.[openai]'` | **OpenAI API key** | `OPENAI_API_KEY` |

Use **Общий ключ DeepSeek** to save or remove one shared key for this local
user across projects. For an override use **DeepSeek API key** with the name
`__AGENT_NAME__`. Removing the override restores the shared setting. An invalid
override blocks execution until repaired or removed. OpenAI uses its own
per-agent form. Each saved key has an unencrypted user-only file (0600).
On a deployed worker set the corresponding environment variable. Environment
keys take priority over saved keys. `AGENT_MODEL` overrides the model name.
Keep keys out of `agent.json`. Running a hosted model sends task data to that provider.

[DeepSeek](https://api-docs.deepseek.com/quick_start/pricing) uses
`deepseek-flash` by default and also supports `deepseek-v4-pro`. Both use
non-thinking mode. The OpenAI default is `gpt-4.1-mini`.

For `chat`, install the [Ollama integration](https://docs.langchain.com/oss/python/integrations/chat/ollama) using `python -m pip install -e '.[chat]'`. Run Ollama with a model that supports tool calling. Set `AGENT_MODEL` to its installed tag. The default endpoint is `http://127.0.0.1:11434`. Only set `AGENT_OLLAMA_URL` to a server trusted with the question and tool outputs.

## Run and continue

```bash
python -m agent start --thread-id t1 --question 'What are the store hours?'
python -m agent status --thread-id t1
```

A successful run returns `completed` and the answer text. The model has no bound tools in the final round. Requests for further calls result in `exhausted`. To start a new task, choose a fresh thread ID.

A SIGTERM requests a stop between graph steps. If status returns `unfinished`, fix the cause of the interruption and run `python -m agent recover --thread-id t1`. Recovery reuses saved steps. A local process lock prevents concurrent updates. Keep the same `--data-dir` on every command if you override the default `.agent-data` directory. The SQLite files contain the conversation and tool outputs. Keep the directory private and remove data when no longer needed.

## Customize

Edit `agent/tools.py` to update the tool registry and input schemas. Validate tool requests in `agent/nodes.py` before execution. Use read-only, repeatable operations since a tool step may retry. Put external writes behind a separate approval path with an idempotent receiver. Bump `GRAPH_VERSION` in `agent/runtime.py` before incompatible changes and finish or migrate pending threads using compatible code.
