use serde_json::{Value, json};
use std::{fs, process::Command};

fn inspect(files: &[(&str, &str)]) -> Value {
    let tmp = tempfile::tempdir().unwrap();
    for (path, code) in files {
        let file = tmp.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, code).unwrap();
    }
    let output = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
        .args(["project-inspect", "--backend", "ast", "--project"])
        .arg(tmp.path())
        .env_remove("AI_INFRA_ROOT")
        .env_remove("AI_INFRA_RESTRICT_ROOT")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

fn registered<'a>(data: &'a Value, agent: &str) -> &'a Value {
    data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["registry_ids"]
                .as_array()
                .is_some_and(|keys| keys.contains(&json!(agent)))
        })
        .unwrap_or_else(|| panic!("Missing {agent} in {data}"))
}

fn connects(graph: &Value, from: &str, to: &str) -> bool {
    graph["edges"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["source"] == from && e["target"] == to)
}

#[test]
fn nested_supervisor_follows_compiled_and_configured_instances_without_imports() {
    let data = inspect(&[
        (
            "src/team/workflow.py",
            r#"
raise RuntimeError("inspection must not import this module")
from langchain.agents import create_agent as worker
from langgraph_supervisor import create_supervisor as lead

math = worker(model, tools=[add, multiply], name="math").with_config(tags=["silent"])
web = worker(model, tools=[search], name="search").with_config(tags=["silent"])
workers = [math, web]
builder = lead(agents=workers, model=model)
flat = builder.compile()

def build(model):
    child = lead([math], model=model, supervisor_name="division").compile(name="team").with_config(tags=[])
    return lead([child], model=model)

nested = build(model).compile()
"#,
        ),
        (
            "src/team/__init__.py",
            "from .workflow import nested as main\n",
        ),
        (
            "src/registry.py",
            r#"
from team import main as org
import team.workflow as wf
catalog = {
    "flat": Agent(description="single", graph_like=wf.flat),
    "multi": Agent(graph_like=org),
    "legacy": Agent(graph_like=org),
    "unknown": Agent(graph_like=not_defined),
}
"#,
        ),
        (
            "langgraph.json",
            r#"{"graphs":{"public":"./src/team/workflow.py:nested"}}"#,
        ),
    ]);
    assert_eq!(data["graphs"].as_array().unwrap().len(), 2);
    let graph = registered(&data, "flat");
    assert_eq!(graph["architecture_hints"], json!(["supervisor"]));
    assert!(connects(graph, "supervisor", "math"));
    assert!(connects(graph, "search", "supervisor"));
    let graph = registered(&data, "multi");
    assert_eq!(graph["registry_ids"], json!(["multi", "legacy"]));
    assert_eq!(graph["runtime_entry"]["entry"], "team.workflow:nested");
    assert!(
        graph["exports"]
            .as_array()
            .unwrap()
            .contains(&json!("public"))
    );
    assert_eq!(graph["architecture"]["primary"], "hierarchical-supervisor");
    assert_eq!(graph["agent_count"], 2);
    assert_eq!(graph["partial"], true);
    assert_eq!(graph["editable"], false);
    assert!(connects(graph, "supervisor", "division"));
    assert!(connects(graph, "division", "math"));
    assert!(!connects(graph, "supervisor", "math"));
    assert!(
        data["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["path"] == "src/registry.py"
                && d["message"].as_str().unwrap().contains("unknown"))
    );
}

#[test]
fn functional_and_lazy_agents_preserve_sources_and_distinguish_runnable_exports() {
    let data = inspect(&[
        (
            "helpers.py",
            "from langgraph.func import task\n@task()\ndef prepare(value): return value\n",
        ),
        (
            "agents.py",
            r#"
from helpers import prepare as clean
from langgraph.func import entrypoint as run
from langchain.agents import create_agent
from langchain_mcp_adapters.client import MultiServerMCPClient as Client

@run()
async def chat(inputs):
    request = clean(inputs).result()
    return await model.ainvoke(request)

class Deferred:
    async def load(self):
        self.client = Client(connections)
        self.tools = await self.client.get_tools()
        self.graph = self.make()
    def make(self):
        return create_agent(model=model, tools=self.tools)
lazy = Deferred()
agents = {"chat": Agent(graph_like=chat), "lazy": Agent(graph_like=lazy)}
"#,
        ),
    ]);
    assert_eq!(data["graphs"].as_array().unwrap().len(), 2);
    let chat = registered(&data, "chat");
    assert_eq!(chat["runtime_entry"]["entry"], "agents:chat");
    assert_eq!(chat["architecture"]["primary"], "functional");
    assert!(connects(chat, "chat", "model"));
    assert!(connects(chat, "chat", "clean"));
    assert!(
        chat["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "clean"
                && n["callback"]["definition"]["path"] == "helpers.py"
                && n["index_symbol"].is_string())
    );
    let lazy = registered(&data, "lazy");
    assert_eq!(lazy["inspection_only"], true);
    assert_eq!(lazy["editable"], false);
    assert!(lazy["runtime_entry"].is_null());
    assert_eq!(lazy["architecture"]["primary"], "mcp");
    assert!(connects(lazy, "model", "tools"));
    assert!(connects(lazy, "tools", "model"));
    assert_eq!(lazy["agent"]["editable_tools"], false);
}

#[test]
fn command_targets_require_local_literal_destinations() {
    let data = inspect(&[
        (
            "router.py",
            r#"
from typing import Literal as Dest
from langgraph.types import Command as Go
def choose(state) -> Go[Dest["left", "right"]]:
    return Go(goto=state["pick"])
def left(state) -> Go[Dest["right"]]:
    return Go(graph=Go.PARENT, goto="right")
def right(state) -> Go[Dest["undeclared"]]:
    return Go(goto="undeclared")
"#,
        ),
        (
            "service.py",
            r#"
from langgraph.graph import START, StateGraph
from router import choose, left, right
g = StateGraph(State)
g.add_node(choose)
g.add_node(left)
g.add_node(right)
g.add_edge(START, "choose")
app = g.compile()
"#,
        ),
        (
            "registry.py",
            "from service import app as route\nregistry = {'route': Agent(graph_like=route)}\n",
        ),
    ]);
    let graph = registered(&data, "route");
    assert!(connects(graph, "choose", "left"));
    assert!(connects(graph, "choose", "right"));
    assert!(!connects(graph, "choose", "__dynamic__"));
    assert!(connects(graph, "left", "__dynamic__"));
    assert!(connects(graph, "right", "__dynamic__"));
    assert_eq!(graph["edges"][0]["editable"], true);
    assert_eq!(graph["edges"][1]["location"]["path"], "router.py");
    assert_eq!(graph["edges"][1]["command"], true);
    assert!(graph["edges"][1]["editable"].is_null());
}

#[test]
fn swarm_uses_explicit_handoffs_and_unresolved_cycles_stay_bounded() {
    let data = inspect(&[(
        "work.py",
        r#"
from langgraph_swarm import create_swarm as swarm, create_handoff_tool as handoff
from langgraph.prebuilt import create_react_agent
from langgraph_supervisor import create_supervisor
alice = create_react_agent(model, [handoff(agent_name="bob")], name="alice")
bob = create_react_agent(model, [], name="bob")
world = swarm([alice, bob], default_active_agent="alice").compile()
first = second
second = first
dynamic = create_supervisor(first, model=model)
records = {"swarm": Agent(graph_like=world)}
"#,
    )]);
    let graph = registered(&data, "swarm");
    assert_eq!(graph["architecture"]["primary"], "swarm");
    assert!(connects(graph, "__start__", "alice"));
    assert!(connects(graph, "alice", "bob"));
    assert!(!connects(graph, "bob", "alice"));
    let dynamic = data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["name"] == "work:dynamic")
        .unwrap();
    assert_eq!(dynamic["inspection_only"], true);
    assert!(connects(dynamic, "supervisor", "__dynamic__"));
}

#[test]
fn recursive_and_oversized_teams_preserve_a_bounded_partial_diagram() {
    let source = format!(
        r#"
from langgraph_supervisor import create_supervisor
recursive = create_supervisor([recursive], model=model).compile()
large = create_supervisor([{}], model=model).compile()
entries = {{"cycle": Agent(graph_like=recursive), "large": Agent(graph_like=large)}}
"#,
        "worker,".repeat(20_000)
    );
    let data = inspect(&[("work.py", &source)]);
    let recursive = registered(&data, "cycle");
    assert_eq!(recursive["nodes"].as_array().unwrap().len(), 1);
    assert!(connects(recursive, "supervisor", "__dynamic__"));
    let large = registered(&data, "large");
    let size = large["nodes"].as_array().unwrap().len() + large["edges"].as_array().unwrap().len();
    assert!(size <= 800);
    assert_eq!(large["truncated"], true);
    assert_eq!(large["partial"], true);
    assert!(
        data["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["message"] == "Graph item limit")
    );
}
