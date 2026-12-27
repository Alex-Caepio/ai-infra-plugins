# __AGENT_NAME__

This LangGraph application drafts a reply, runs two independent review subgraphs and asks for a human decision before writing to a local inbox. The application runs from this directory without the generator.

For an HTTP API, a PostgreSQL task queue and restartable workers, follow
[SERVER.md](SERVER.md). The commands below use the local SQLite mode.

## Install and test

Use Linux with Python 3.11 or newer. The dependency lock was tested on Python 3.14. The tests use fake models even if you selected chat mode.

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.lock
python -m unittest discover -s tests -v
```

## Model selection

Check the `model` field in `agent.json`. The built-in `fake` model sends the first draft back for revision. A one-round budget therefore ends as `exhausted`.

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
Set `AGENT_FACTS` and `AGENT_POLICY` for both reviewers.

For `chat`, install the [Ollama integration](https://docs.langchain.com/oss/python/integrations/chat/ollama) in this environment using `python -m pip install -e '.[chat]'`. Run Ollama with a model that supports structured JSON output. Set `AGENT_MODEL` to its installed tag and set `AGENT_FACTS` and `AGENT_POLICY` to the two trusted reference texts. Each reviewer sees the draft and its own reference. The default Ollama endpoint is `http://127.0.0.1:11434`. Only set `AGENT_OLLAMA_URL` to a server trusted with the question, draft and references.

## Run one ticket

```bash
python -m agent start --thread-id t1 --question 'When can I expect the refund?'
python -m agent status --thread-id t1
```

For `waiting`, inspect the exact text. Use the returned `interrupt_id` and `revision` in the command below. Choose `reject` to end without recording a reply.

```bash
python -m agent resume --thread-id t1 --interrupt-id REPLACE_ME --revision 2 --decision approve
python -m agent status --thread-id t1
```

An approved reply is recorded in `.agent-data/t1/inbox.db`. No message is sent to a customer. The receiver accepts one distinct reply per ticket and revision. Keep that guarantee when replacing `publish` in `agent/adapters.py`. If a remote receiver cannot deduplicate, require manual reconciliation after an uncertain delivery before recovery.

## Continue after a stop

A SIGTERM requests a stop between graph steps. For `unfinished` after a stop or error, fix the cause and run `python -m agent recover --thread-id t1`. A waiting thread needs `resume`. Use a new thread ID for another ticket. The local process lock prevents concurrent changes. Keep the same `--data-dir` on all commands if you override its default.

The SQLite files contain user text and state. Use a private local directory and remove saved data when it is no longer needed. Edit `agent/nodes.py` for routing decisions, `agent/reviewers.py` for subgraphs and `agent/state.py` for the review reducer. Bump `GRAPH_VERSION` in `agent/runtime.py` before incompatible changes and finish or migrate pending threads using compatible code.
