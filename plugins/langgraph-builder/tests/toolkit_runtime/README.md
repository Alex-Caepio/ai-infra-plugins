# agent-service-toolkit runtime fixture

This is an opt-in integration fixture for the ten registered agents at
`agent-service-toolkit` revision `8c8f38d`. Staging is local and does not
run the agents. It parses the registry and checks the agent IDs, copies
Python sources from `src/agents`, `src/core` and `src/schema` byte for byte
and adds a test entry point in a new directory. Neither the original
checkout nor its configuration is modified.

## Prepare a separate project

Use a reviewed toolkit checkout with its Python environment already
installed, including the toolkit dependencies, `langchain-deepseek` and
the desired checkpoint driver. The following example runs from the
`ai-infra-plugins` workspace root. Choose a new target for each staging.

```sh
toolkit="$PWD/.build/real-apps/agent-service-toolkit"
project="$PWD/.build/real-apps/toolkit-runtime"
binary="$PWD/plugins/langgraph-builder/bin/langgraph-builder"
python3 plugins/langgraph-builder/tests/toolkit_runtime/stage.py "$toolkit" "$project"
ln -s "$toolkit/.venv" "$project/.venv"
"$binary" project-inspect --project "$project" --backend ast --json
```

Inspect the staged code before running it. The fixture expects the Builder's
fresh application worker, which clears inherited environment variables
and runs a source snapshot. Run each case in a separate worker. The factory
uses the original toolkit `load_agent` and `get_agent` functions. It selects
the configured provider through the Builder's installed model adapter.
The application still executes normal Python with the caller's permissions.

## Run a case

The adjacent `toolkit-runtime-cases.json` contains an entry for each registry
ID. Each case supplies `toolkit_fixture:load`, a positional factory argument
with the agent ID and synthetic message input. Remove the optional `resume`
field before passing the request to Builder. Supply the reviewed revision,
a fresh run ID and the usual trust decision. To associate a durable run
with the diagram, match that registry ID against `graphs[].registry_ids`
in the inspection of **the staged project**. Use that graph's ID.

For a single offline check after reviewing the project, run the snippet
below from the same shell. Change `github-mcp-agent` to select another case.

```sh
python3 - "$binary" "$project" github-mcp-agent <<'PY'
import json, pathlib, subprocess, sys, uuid

binary, project, name = sys.argv[1:]
cases = json.loads(pathlib.Path(project + "-cases.json").read_text())
data = json.loads(subprocess.check_output([
    binary, "project-inspect", "--project", project, "--backend", "ast", "--json"
]))
case = cases[name]
case.pop("resume", None)
case.update(trusted=True, run_id=str(uuid.uuid4()), revision=data["revision"])
subprocess.run([binary, "application-lab-live", "--project", project],
               input=json.dumps(case), text=True, check=True)
PY
```

For an explicitly approved live run, select DeepSeek using the existing
Builder workflow. Paid requests send synthetic messages, tool descriptions
and intermediate results to DeepSeek. Keep credentials outside the staged
tree and case file. Each supervisor can make several calls. Use a bounded
run and check the recorded calls since the model chooses the actual route.

## What this exercises

| Registry ID | Path and dependencies |
|---|---|
| `chatbot` | Original functional API entry point and chat call. |
| `command-agent` | The application chooses `node_b` or `node_c` randomly via `Command`. This graph makes zero model calls even in the DeepSeek profile. |
| `research-assistant` | Original `Calculator` using numexpr. The question asks for 173 × 29 + 7, or 5024. DuckDuckGo results are empty locally. |
| `rag-assistant` | Original `Database_Search` tool. A local retriever returns one synthetic AcmeTech handbook document in place of Chroma and remote embeddings. |
| `knowledge-base-agent` | Original retrieval, augmentation and model nodes use the same local document in place of the AWS Bedrock retriever. The fixture states three paid volunteer days. |
| `bg-task-agent` | Toolkit's simulated background work takes about eight seconds before the model call. One custom task reports an error by design. |
| `langgraph-supervisor-agent` | The coordinator can delegate to the math expert. The prompt asks for 67 × 19 via `multiply`. |
| `langgraph-supervisor-hierarchy-agent` | Two coordinators can delegate 47 × 23 to the math expert. Both supervisor graphs keep the toolkit's built-in local `web_search` example. |
| `interrupt-agent` | Real structured extraction, `interrupt()` and in-memory LangGraph store. With a durable run, wait for the pending interrupt and resume with the synthetic JSON string `"2000-05-04"` using its actual interrupt ID. |
| `github-mcp-agent` | The lazy loader discovers `get_repository` through the LangChain MCP adapter and an in-process FastMCP server. MCP list and call use memory streams. The server provides one read-only synthetic repository with default branch `snowline`. No connection to GitHub or real GitHub credentials are involved. |

The toolkit's guard nodes follow their documented no-Groq configuration.
They run without an external safety classifier. These cases test the
agent graphs and tool boundaries with local data. They do not measure
production retrieval quality, remote GitHub behavior or guard accuracy.

The offline Lab model normally selects the first available tool, so it
can choose WebSearch or the research expert regardless of the question.
It cannot produce the toolkit's typed `BirthdateExtraction` result. In
Lab, the interrupt case can fail at `determine_birthdate` before the pause.
The fixture leaves that model call intact for the DeepSeek run.

## Check saved runs

Use the same workspace and isolated `XDG_STATE_HOME` and `XDG_CONFIG_HOME`
as the test Workbench. After all ten durable DeepSeek runs have finished,
the verifier reads the last successful run of each agent for the current
revision. It compares task starts, completions, per-scope counters and
patterns against the archived events and counts earlier attempts separately.
It prints metadata only. The optional browser test requires Playwright and
Graphify and expects a successful math delegation with `multiply` in both
supervisor cases. Neither check submits an API request.

```sh
node plugins/langgraph-builder/tests/toolkit_runtime/verify.mjs "$project"
node codex/tests/toolkit-runtime.browser.mjs "${project#"$PWD/"}"
```
