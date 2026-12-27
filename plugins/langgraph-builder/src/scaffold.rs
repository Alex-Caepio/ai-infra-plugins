//! Generate a normal Python package from a reviewed application design.
use crate::{Result, application, builder::digest, error, project, spec};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    path::Path,
};

const CORE: &str = "langchain-core==1.9.6";
const GRAPH: &str = "langgraph==1.3.6";
const CHAIN: &str = "langchain==1.7.1";
const BLOCKS: &[(&str, &str)] = &[
    ("normalize", "normalize"),
    ("model", "model_answer"),
    ("lookup", "lookup"),
    ("format", "format_output"),
    ("passthrough", "passthrough"),
];

pub fn schema() -> Value {
    json!({
        "type":"object","additionalProperties":false,
        "required":["name","kind","provider","goal"],
        "properties":{
            "name":{"type":"string","pattern":"^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$","maxLength":64},
            "kind":{"type":"string","enum":["workflow","parallel","chain","agent"]},
            "provider":{"type":"string","enum":["fake","deepseek","openai"]},
            "model":{"type":"string","maxLength":120},
            "goal":{"type":"string","minLength":1,"maxLength":1000},
            "http":{"type":"boolean","default":false},
            "steps":{"type":"array","minItems":1,"maxItems":16,"items":{
                "type":"object","additionalProperties":false,"required":["id","kind"],
                "properties":{"id":{"type":"string","maxLength":48,"pattern":"^[a-z][a-z0-9_]*$"},
                              "kind":{"type":"string","enum":BLOCKS.iter().map(|(kind,_)|kind).collect::<Vec<_>>()}}
            }}
        }
    })
}

fn invalid(message: &str) -> crate::Error {
    error("APPLICATION_SPEC", message)
}

fn choice<'a>(value: &'a Value, choices: &[&str], message: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|s| choices.contains(s))
        .ok_or_else(|| invalid(message))
}

fn quoted(value: &str) -> String {
    // JSON string literal syntax is valid Python and TOML for the validated
    // names and instructions. No user-supplied string becomes Python code.
    serde_json::to_string(value).unwrap()
}

#[derive(Clone)]
struct Step {
    id: String,
    kind: String,
}

impl Step {
    fn handler(&self) -> String {
        if self.kind == "passthrough" {
            format!("custom_{}", self.id)
        } else {
            BLOCKS
                .iter()
                .find(|(kind, _)| *kind == self.kind)
                .unwrap()
                .1
                .into()
        }
    }
}

struct Config {
    name: String,
    package: String,
    kind: String,
    provider: String,
    model: String,
    goal: String,
    http: bool,
    steps: Vec<Step>,
}

impl Config {
    fn parse(value: &Value) -> Result<Self> {
        let object = value
            .as_object()
            .ok_or_else(|| invalid("Expected an application specification"))?;
        if object.keys().any(|key| {
            !["name", "kind", "provider", "model", "goal", "http", "steps"].contains(&key.as_str())
        }) {
            return Err(invalid("Unknown application option"));
        }
        let name = spec::name(value.get("name"))?.to_owned();
        let kind = choice(
            &value["kind"],
            &["workflow", "parallel", "chain", "agent"],
            "Select an application type",
        )?
        .to_owned();
        let provider = choice(
            &value["provider"],
            &["fake", "deepseek", "openai"],
            "Select a model provider",
        )?
        .to_owned();
        let goal = value["goal"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.chars().count() <= 1000 && !s.contains('\0'))
            .ok_or_else(|| invalid("Describe the application in 1–1000 characters"))?
            .to_owned();
        let default_model = match provider.as_str() {
            "deepseek" => "deepseek-flash",
            "openai" => "gpt-4.1-mini",
            _ => "offline",
        };
        let model = match value.get("model") {
            None => default_model,
            Some(Value::String(s)) if s.is_empty() => default_model,
            Some(Value::String(s))
                if s.len() <= 120
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b)) =>
            {
                s
            }
            _ => return Err(invalid("Invalid model identifier")),
        }
        .to_owned();
        let http = match value.get("http") {
            Some(Value::Bool(v)) => *v,
            None => false,
            _ => return Err(invalid("HTTP option must be boolean")),
        };
        let mut steps = Vec::new();
        if kind == "workflow" {
            let defaults = json!([{"id":"prepare","kind":"normalize"},{"id":"answer","kind":"model"},{"id":"finish","kind":"format"}]);
            let items = value
                .get("steps")
                .unwrap_or(&defaults)
                .as_array()
                .filter(|s| (1..=16).contains(&s.len()))
                .ok_or_else(|| invalid("Choose one to sixteen workflow blocks"))?;
            let mut ids = BTreeSet::new();
            for item in items {
                if item.as_object().is_none_or(|o| {
                    o.len() != 2 || !o.contains_key("id") || !o.contains_key("kind")
                }) {
                    return Err(invalid("Each block needs an ID and a type"));
                }
                let id = item["id"]
                    .as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 48
                            && s.as_bytes()[0].is_ascii_lowercase()
                            && s.bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                    })
                    .ok_or_else(|| {
                        invalid("Block names must begin with a lowercase ASCII letter")
                    })?;
                // LangGraph forbids a node name that shadows a State channel.
                if ["question", "text", "reference", "reviews"].contains(&id) || !ids.insert(id) {
                    return Err(invalid(
                        "Block IDs must be unique and distinct from State fields",
                    ));
                }
                let block = item["kind"]
                    .as_str()
                    .filter(|s| BLOCKS.iter().any(|(kind, _)| kind == s))
                    .ok_or_else(|| invalid("Unknown workflow block type"))?;
                steps.push(Step {
                    id: id.into(),
                    kind: block.into(),
                });
            }
        } else if value.get("steps").is_some() {
            return Err(invalid(
                "Custom stages are supported by the workflow template",
            ));
        }
        let package = format!("app_{}", name.replace('-', "_"));
        Ok(Self {
            name,
            package,
            kind,
            provider,
            model,
            goal,
            http,
            steps,
        })
    }

    fn dependencies(&self) -> Vec<&'static str> {
        let mut dependencies = vec![CORE];
        if self.kind != "chain" {
            dependencies.push(GRAPH);
        }
        if self.kind == "agent" {
            dependencies.push(CHAIN);
        }
        match self.provider.as_str() {
            "openai" => dependencies.push("langchain-openai==1.8.11"),
            "deepseek" => dependencies.push("langchain-deepseek==1.2.1"),
            _ => (),
        }
        if self.http {
            dependencies.extend([
                "fastapi==0.168.4",
                "uvicorn==0.58.0",
                "httpx==0.29.0",
                "pydantic==2.14.4",
            ]);
        }
        dependencies
    }

    fn workflow(&self) -> String {
        use std::fmt::Write;
        let mut graph = String::from(
            "from langgraph.graph import END, START, StateGraph\n\nfrom .nodes import ",
        );
        let handlers: BTreeSet<_> = self.steps.iter().map(Step::handler).collect();
        graph.push_str(&handlers.into_iter().collect::<Vec<_>>().join(", "));
        graph.push_str(
            "\nfrom .state import State\n\n\ndef build_graph():\n    builder = StateGraph(State)\n",
        );
        for step in &self.steps {
            let handler = step.handler();
            writeln!(
                graph,
                "    builder.add_node({}, {handler})",
                quoted(&step.id)
            )
            .unwrap();
        }
        writeln!(
            graph,
            "    builder.add_edge(START, {})",
            quoted(&self.steps[0].id)
        )
        .unwrap();
        for pair in self.steps.windows(2) {
            writeln!(
                graph,
                "    builder.add_edge({}, {})",
                quoted(&pair[0].id),
                quoted(&pair[1].id)
            )
            .unwrap();
        }
        writeln!(graph,"    builder.add_edge({}, END)\n    return builder.compile()\n\n\ngraph = build_graph()",quoted(&self.steps.last().unwrap().id)).unwrap();
        graph
    }

    fn expected(&self) -> String {
        let mut text = "  shipping  ".to_owned();
        match self.kind.as_str() {
            "workflow" => {
                for step in &self.steps {
                    text = match step.kind.as_str() {
                        "normalize" | "format" => text.trim().to_owned(),
                        "lookup" => format!("Local reference: {}",text.trim().chars().take(120).collect::<String>()),
                        "model" => format!("Offline: {text}"),
                        _ => text,
                    }
                }
            }
            "parallel" => text = "Offline: shipping | facts: checked Offline: shipping | policy: reviewed Offline: shipping".into(),
            "chain" => text = format!("Offline: {text}"),
            "agent" => text = format!("Offline: {text} | Local reference: shipping"),
            _ => unreachable!(),
        }
        text
    }

    fn tests(&self) -> String {
        let package = &self.package;
        let mut expected = quoted(&self.expected());
        // Keep generated workflow tests deterministic if the user later
        // attaches a collection. Tests should not depend on private documents.
        let mut rag_fixture = String::new();
        if self.kind == "workflow"
            && self.steps.iter().filter(|s| s.kind == "model").count() == 1
            && !self.steps.iter().any(|s| s.kind == "lookup")
        {
            rag_fixture = format!(
                r#"
from {package} import graph as graph_module

rag = getattr(graph_module, "_rag", None)
EXPECTED = "Shipping takes two days. [1]" if rag else {expected}


def setUpModule():
    if rag:
        docs = [{{"name": "example.txt", "text": "Shipping takes two days."}}]
        fixture = patch.multiple(rag, DOCUMENTS=docs, THRESHOLD=0.5)
        fixture.start()
        unittest.addModuleCleanup(fixture.stop)


@unittest.skipUnless(rag, "No document search attached")
class RetrievalTests(unittest.TestCase):
    @patch.dict("os.environ", {{"APP_PROVIDER": "fake"}})
    def test_no_sources(self):
        state = run("discounts")["state"]
        self.assertEqual(state["status"], "empty")
        self.assertEqual(state["context_ids"], [])
        self.assertEqual(state["citations"], [])
"#
            );
            expected = "EXPECTED".into();
        }
        let mut test = format!(
            r#"import contextlib
import io
import json
import unittest
from unittest.mock import patch

from {package}.__main__ import main
from {package}.runner import run
{rag_fixture}

class ApplicationTests(unittest.TestCase):
    def setUp(self):
        # Tests never need credentials, even when the deployed app uses a real model.
        patcher = patch.dict("os.environ", {{"APP_PROVIDER": "fake"}})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_application(self):
        result = run("  shipping  ")
        self.assertEqual(result["answer"], {expected})
"#
        );
        if self.kind == "parallel" {
            test.push_str("        self.assertEqual(set(result[\"state\"][\"reviews\"]), {\"facts: checked Offline: shipping\", \"policy: reviewed Offline: shipping\"})\n");
        } else if self.kind == "agent" {
            test.push_str("        self.assertEqual(result[\"tools\"], [\"lookup_reference\"])\n");
        }
        if self.kind == "workflow" {
            let ids = self
                .steps
                .iter()
                .map(|s| quoted(&s.id))
                .collect::<Vec<_>>()
                .join(", ");
            test.push_str(&format!(
                r#"
    def test_registered_workflow(self):
        from {package}.graph import graph

        self.assertTrue({{{ids}}}.issubset(graph.get_graph().nodes))
"#
            ));
        }
        test.push_str(&format!(
            r#"
    def test_invalid_input(self):
        for question in ("", "   "):
            with self.assertRaises(ValueError):
                run(question)

    def test_cli_json(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(main(["  shipping  ", "--json"]), 0)
        self.assertEqual(json.loads(output.getvalue())["answer"], {expected})
"#
        ));
        if self.http {
            test.push_str(&format!(
                r#"
class HttpTests(unittest.IsolatedAsyncioTestCase):
    async def test_http(self):
        import httpx
        from {package}.api import app

        with patch.dict("os.environ", {{"APP_PROVIDER": "fake"}}):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                self.assertEqual((await client.get("/health")).json(), {{"status": "ok"}})
                response = await client.post("/invoke", json={{"question": "  shipping  "}})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["answer"], {expected})
                self.assertEqual((await client.post("/invoke", json={{"question": ""}})).status_code, 422)
"#
            ));
        }
        test
    }

    fn files(&self) -> BTreeMap<String, String> {
        const MODELS: &str = include_str!("../templates/application/models.py");
        const CHAINS: &str = include_str!("../templates/application/chains.py");
        const TOOLS: &str = include_str!("../templates/application/tools.py");
        const STATE: &str = include_str!("../templates/application/state.py");
        const NODES: &str = include_str!("../templates/application/nodes.py");
        const REVIEWERS: &str = include_str!("../templates/application/reviewers.py");
        const PARALLEL: &str = include_str!("../templates/application/parallel_graph.py");
        const AGENT: &str = include_str!("../templates/application/agent.py");
        const CLI: &str = include_str!("../templates/application/cli.py");
        const API: &str = include_str!("../templates/application/api.py");
        const RUN_GRAPH: &str = include_str!("../templates/application/runner_graph.py");
        const RUN_CHAIN: &str = include_str!("../templates/application/runner_chain.py");
        const RUN_AGENT: &str = include_str!("../templates/application/runner_agent.py");
        let mut files = BTreeMap::new();
        let prefix = format!("src/{}", self.package);
        {
            let mut module = |path: &str, text: &str| {
                files.insert(format!("{prefix}/{path}"), text.to_owned());
            };
            module(
                "__init__.py",
                "\"\"\"Generated standalone Python application.\"\"\"\n",
            );
            module("__main__.py", CLI);
            module(
                "config.py",
                &format!(
                    "INSTRUCTION = {}\nDEFAULT_PROVIDER = {}\nDEFAULT_MODEL = {}\n",
                    quoted(&self.goal),
                    quoted(&self.provider),
                    quoted(&self.model)
                ),
            );
            module("models.py", MODELS);
            if self.kind != "agent" {
                module("chains.py", CHAINS);
            }
            if self.kind != "chain" {
                module("tools.py", TOOLS);
            }
            match self.kind.as_str() {
                "workflow" | "parallel" => {
                    module("state.py", STATE);
                    let mut nodes = NODES.to_owned();
                    for step in self.steps.iter().filter(|step| step.kind == "passthrough") {
                        use std::fmt::Write;
                        writeln!(nodes, "\n\ndef {}(state: State):\n    return {{\"text\": current_text(state)}}", step.handler()).unwrap();
                    }
                    module("nodes.py", &nodes);
                    if self.kind == "parallel" {
                        module("reviewers.py", REVIEWERS);
                        module("graph.py", PARALLEL);
                    } else {
                        module("graph.py", &self.workflow());
                    }
                    module("runner.py", RUN_GRAPH);
                }
                "chain" => module("runner.py", RUN_CHAIN),
                "agent" => {
                    module("agent.py", AGENT);
                    module("runner.py", RUN_AGENT);
                }
                _ => unreachable!(),
            }
            if self.http {
                module("api.py", API);
            }
        }
        let dependencies = self.dependencies();
        let deps = dependencies
            .iter()
            .map(|dep| format!("  {},", quoted(dep)))
            .collect::<Vec<_>>()
            .join("\n");
        files.insert(
            "pyproject.toml".into(),
            format!(
                r#"[build-system]
requires = ["setuptools>=68"]
build-backend = "setuptools.build_meta"

[project]
name = "lgapp-{}"
version = "0.1.0"
description = "Generated LangChain / LangGraph application"
readme = "README.md"
requires-python = ">=3.11"
dependencies = [
{deps}
]

[project.optional-dependencies]
deepseek = ["langchain-deepseek==1.2.1"]
openai = ["langchain-openai==1.8.11"]

[project.scripts]
lgapp-{} = "{}.__main__:main"

[tool.setuptools.packages.find]
where = ["src"]
"#,
                self.name, self.name, self.package
            ),
        );
        files.insert("requirements.txt".into(), dependencies.join("\n") + "\n");
        files.insert(".gitignore".into(),".venv/\n__pycache__/\n*.py[cod]\n*.egg-info/\nbuild/\ndist/\n.env\n.env.*\n!.env.example\ngraphify-out/\n".into());
        files.insert(
            ".env.example".into(),
            format!(
                "APP_PROVIDER={}\nAPP_MODEL={}\nDEEPSEEK_API_KEY=\nOPENAI_API_KEY=\n",
                self.provider, self.model
            ),
        );
        if self.kind != "chain" {
            let export = if self.kind == "agent" {
                format!("{}.agent:build_agent", self.package)
            } else {
                format!("{}.graph:graph", self.package)
            };
            files.insert(
                "langgraph.json".into(),
                format!(
                    "{:#}\n",
                    json!({
                        "dependencies":["."],"graphs":{"application":export}
                    })
                ),
            );
        }
        files.insert("tests/test_application.py".into(), self.tests());
        let http = if self.http {
            format!(
                "\nLocal HTTP API\n\n```sh\nAPP_PROVIDER=fake python -m uvicorn {}.api:app --host 127.0.0.1 --port 8000\n```\n\nPOST /invoke accepts a JSON object with `question`. GET /health reports readiness.\n",
                self.package
            )
        } else {
            String::new()
        };
        files.insert(
            "README.md".into(),
            format!(
                r#"# {}

Standalone Python application. It has separate modules for its model, logic,
entry point and tests. The project can be opened in LangGraph Builder.

## Install and run

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -e .
APP_PROVIDER=fake python -m {} "shipping" --json
python -m unittest discover -s tests -v
```

The tests always select the deterministic offline model. The default application
provider is configured in `src/{}/config.py`. For real model calls set
`APP_PROVIDER=deepseek` and `DEEPSEEK_API_KEY`, or `APP_PROVIDER=openai` and
`OPENAI_API_KEY`, in the process environment. Install the matching SDK if it
is absent from the declared dependencies with `python -m pip install -e '.[deepseek]'`
or `python -m pip install -e '.[openai]'`. `APP_MODEL` optionally overrides
the configured model name. The example environment file lists variable names;
your shell or deployment environment supplies their values.

The project has pinned direct dependencies in `pyproject.toml` and
`requirements.txt`. A package manager resolves transitive dependencies.
{http}
"#,
                self.name, self.package, self.package
            ),
        );
        files
    }
}

pub struct Plan<'a> {
    parent: &'a Path,
    config: Config,
    files: BTreeMap<String, String>,
    id: String,
}

impl<'a> Plan<'a> {
    pub fn new(parent: &'a Path, source: &Value) -> Result<Self> {
        let config = Config::parse(source)?;
        let files = config.files();
        let inventory: BTreeMap<_, _> = files
            .iter()
            .map(|(path, content)| (path, digest(content)))
            .collect();
        let id = digest(json!(["python-application", parent, config.name, inventory]).to_string());
        Ok(Self {
            parent,
            config,
            files,
            id,
        })
    }

    pub fn preview(&self) -> Result<Value> {
        let parent = File::open(self.parent)?;
        let target = self.parent.join(&self.config.name);
        let state = match project::directory(&parent, &self.config.name) {
            Ok(None) => "available",
            Ok(Some(dir))
                if self.files.iter().all(|(path, text)| {
                    project::read(&dir, path).is_ok_and(|bytes| bytes == text.as_bytes())
                }) =>
            {
                "already_created"
            }
            _ => "conflict",
        };
        // Use the same parser as the existing application editor, on a private
        // copy of the exact reviewed files. No imports, installation or model calls.
        let temp = tempfile::tempdir()?;
        for (path, content) in &self.files {
            let file = temp.path().join(path);
            fs::create_dir_all(file.parent().unwrap())?;
            fs::write(file, content)?;
        }
        let analysis = application::inspect(temp.path(), "ast")?;
        let files: Vec<_> = self
            .files
            .iter()
            .map(|(path, content)| json!({"path":path,"content":content,"sha256":digest(content)}))
            .collect();
        Ok(json!({
            "plan_id":self.id,"target":target,"name":self.config.name,"package":self.config.package,
            "kind":self.config.kind,"provider":self.config.provider,"model":self.config.model,"state":state,
            "dependencies":self.config.dependencies(),"files":files,"analysis":analysis,
            "tests":["tests/test_application.py"],"http":self.config.http,
            "commands":{"install":"python -m pip install -e .","run":format!("APP_PROVIDER=fake python -m {} \"shipping\" --json",self.config.package),"test":"python -m unittest discover -s tests -v"},
        }))
    }

    pub fn create(&self, id: &str) -> Result<Value> {
        if id != self.id {
            return Err(error(
                "STALE_PLAN",
                "Preview the exact application configuration before creating files",
            ));
        }
        let parent = File::open(self.parent)?;
        let outcome = project::publish_tree(&parent, &self.config.name, &self.files)?;
        Ok(
            json!({"target":self.parent.join(&self.config.name),"name":self.config.name,
            "package":self.config.package,"files":self.files.keys().collect::<Vec<_>>(),"plan_id":self.id,"outcome":outcome}),
        )
    }
}
