use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

fn inspect(root: &Path, backend: &str) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
        .args(["project-inspect", "--backend", backend, "--project"])
        .arg(root)
        .env_remove("AI_INFRA_ROOT")
        .env_remove("AI_INFRA_RESTRICT_ROOT")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    for graph in result["graphs"].as_array().unwrap() {
        let arch = &graph["architecture"];
        let patterns = arch["patterns"].as_array().unwrap();
        if let Some(first) = patterns.first() {
            assert_eq!(arch["primary"], first["id"]);
        } else {
            assert_eq!(arch["primary"], "unknown");
        }
        for item in patterns {
            let evidence = item["evidence"].as_array().unwrap();
            assert!(!evidence.is_empty());
            for reason in evidence {
                assert!(reason["line"].as_u64().unwrap() > 0);
                assert!(root.join(reason["path"].as_str().unwrap()).is_file());
                assert!(!reason["text"].as_str().unwrap().is_empty());
            }
            for name in item["nodes"].as_array().unwrap() {
                assert!(
                    graph["nodes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|n| n["id"] == *name)
                );
            }
        }
    }
    result
}

fn graph<'a>(data: &'a Value, name: &str) -> &'a Value {
    data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["name"] == name)
        .unwrap_or_else(|| panic!("Missing {name}"))
}

fn patterns(graph: &Value) -> Vec<&str> {
    graph["architecture"]["patterns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect()
}

#[test]
fn same_topology_distinguishes_retrieval_from_search_via_actual_imported_tool() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("shared.py"),
        r#"raise RuntimeError('must never import the analyzed application')
from langchain_core.tools import tool as expose
def index():
    return store.as_retriever()
def lookup(q):
    retriever = index()
    return retriever.invoke(q)
database: BaseTool = expose(lookup)
def web(q):
    return client.search(q)
"#,
    )
    .unwrap();
    for (name, tool) in [
        ("web", "database as search"),
        ("rag_supervisor", "web as search"),
    ] {
        fs::write(
            root.join(format!("{name}.py")),
            format!(
                r#"
from langgraph.graph import StateGraph, START
from langgraph.prebuilt import ToolNode as Run, tools_condition as choose
from shared import {tool}
available = [search]
def ask(state):
    return llm.bind_tools(available).invoke(state)
builder = StateGraph(State)
builder.add_node(ask)
builder.add_node("tools", Run(available))
builder.add_edge(START, "ask")
builder.add_conditional_edges("ask", choose)
builder.add_edge("tools", "ask")
result = builder.compile()
"#
            ),
        )
        .unwrap();
    }
    let data = inspect(root, "ast");
    let retrieval = graph(&data, "web:builder");
    assert_eq!(retrieval["architecture"]["primary"], "agentic-rag");
    assert_eq!(
        retrieval["architecture"]["patterns"][0]["evidence"][0]["path"],
        "shared.py"
    );
    assert_eq!(retrieval["architecture"]["metrics"]["tools"], 1);
    let search = graph(&data, "rag_supervisor:builder");
    assert_eq!(search["architecture"]["primary"], "react");
    assert_eq!(search["architecture"]["metrics"]["cycles"], 1);
    assert!(!patterns(search).contains(&"rag"));
}

#[test]
fn graphify_symbols_follow_source_locations_and_unrelated_code_does_not_leak() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("swarm.py"),
        r#"from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt as ask
def confirm(state):
    return ask(state)
def plain(state):
    # create_supervisor(...), ToolNode([...])
    def unused():
        return retriever.invoke(model.invoke(ask(state)))
    return {"text": "Guardrails create_agent model.bind_tools(tools)"}
a = StateGraph(State)
a.add_node("step", confirm)
a.add_edge(START, "step")
a.add_edge("step", END)
x = a.compile()
b = StateGraph(State)
b.add_node("step", plain)
b.add_edge(START, "step")
b.add_edge("step", END)
supervisor = b.compile()
empty = StateGraph(State)
"#,
    )
    .unwrap();
    fs::create_dir(root.join("graphify-out")).unwrap();
    fs::write(root.join("graphify-out/graph.json"), json!({
        "nodes": [{"id":"fn","label":"confirm()", "source_file":"swarm.py","source_location":"L3"}],
        "links": []
    }).to_string()).unwrap();
    let data = inspect(root, "import");
    let review = graph(&data, "swarm:a");
    assert_eq!(review["architecture"]["primary"], "human-in-the-loop");
    assert_eq!(review["nodes"][0]["role"], "human");
    let evidence = &review["architecture"]["patterns"][0]["evidence"][0];
    assert_eq!(evidence["line"], 4);
    assert_eq!(evidence["index_symbol"], "graphify:fn");
    assert_eq!(patterns(graph(&data, "swarm:b")), ["sequential"]);
    assert_eq!(
        graph(&data, "swarm:empty")["architecture"]["primary"],
        "unknown"
    );
}

#[test]
fn dynamic_tool_sets_report_only_a_known_minimum() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("app.py"),
        r#"
from langchain.agents import create_agent
from langgraph.prebuilt import create_react_agent
items = [one, two]
if settings.use_extra:
    items.append(extra)
example = create_agent(model, tools=items)
custom = create_react_agent(model, tools=load_tools())
plain = create_agent(model, tools=[])
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let limited = &graph(&data, "app:example")["architecture"];
    assert_eq!(limited["primary"], "tool-calling");
    assert!(limited["metrics"]["tools"].is_null());
    assert_eq!(limited["metrics"]["tools_min"], 2);
    let dynamic = &graph(&data, "app:custom")["architecture"];
    assert_eq!(dynamic["primary"], "react");
    assert!(dynamic["metrics"]["tools"].is_null());
    assert!(dynamic["metrics"]["tools_min"].is_null());
    assert_eq!(
        graph(&data, "app:plain")["architecture"]["primary"],
        "agent"
    );
}

#[test]
fn one_conditional_site_and_two_connected_cycle_groups() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("workflow.py"),
        r#"
from langgraph.graph import StateGraph, START
def step(state): return state
g = StateGraph(State)
for name in ["draft", "critic", "review", "retry"]:
    g.add_node(name, step)
g.add_edge(START, "draft")
g.add_edge("draft", "critic")
g.add_edge("draft", "review")
g.add_edge("review", "draft")
g.add_conditional_edges("critic", choose, ["draft", "retry"])
g.add_edge("retry", "retry")
graph = g.compile()
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let result = graph(&data, "workflow:g");
    assert_eq!(result["architecture"]["metrics"]["cycles"], 2);
    assert_eq!(result["architecture"]["metrics"]["branches"], 1);
    assert_eq!(result["architecture"]["metrics"]["joins"], 0);
    assert_eq!(result["architecture"]["primary"], "reflection");
    assert!(patterns(result).contains(&"parallel"));
}

#[test]
fn evaluation_loop_and_plan_execution_require_matching_topology() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/langgraph-builder/example");
    let data = inspect(&root, "ast");
    let review = graph(&data, "workflow:build_graph.graph");
    assert_eq!(review["architecture"]["primary"], "evaluator-optimizer");
    assert_eq!(review["architecture"]["metrics"]["joins"], 1);
    for id in [
        "parallel",
        "human-in-the-loop",
        "subgraph",
        "router",
        "cycle",
    ] {
        assert!(patterns(review).contains(&id));
    }

    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("workflow.py"),
        r#"
from langgraph.graph import StateGraph, START, END
def planner(state): return {"plan": ["step"]}
def execute(state): return {"step": state["plan"][0]}
g = StateGraph(State)
g.add_node(planner)
g.add_node(execute)
g.add_edge(START, "planner")
g.add_edge("planner", "execute")
g.add_edge("execute", END)
graph = g.compile(interrupt_before=["execute"])
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let result = graph(&data, "workflow:g");
    assert_eq!(result["architecture"]["primary"], "plan-execute");
    assert!(patterns(result).contains(&"human-in-the-loop"));
}

#[test]
fn command_updates_and_functional_calls_do_not_imply_routing_or_fan_out() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("work.py"),
        r#"
from langgraph.types import Command
from langgraph.graph import StateGraph, START, END
from langgraph.func import entrypoint, task
def update(s):
    return Command(update={"status": "ok"})
g = StateGraph(State)
g.add_node(update)
g.add_edge(START, "update")
g.add_edge("update", END)
result = g.compile()
@task()
def normalize(s):
    return s.strip()
@entrypoint()
def chat(s):
    return model.invoke(normalize(s).result())
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let update = graph(&data, "work:g");
    assert_eq!(patterns(update), ["sequential"]);
    assert_eq!(update["architecture"]["metrics"]["branches"], 0);
    let chat = graph(&data, "work:chat");
    assert_eq!(patterns(chat), ["functional"]);
    let roles: Vec<_> = chat["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["role"].as_str().unwrap())
        .collect();
    assert_eq!(roles.iter().filter(|r| **r == "model").count(), 1);
}

#[test]
fn unknown_teams_and_dynamic_mcp_tools_are_not_zero_counts() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("team.py"),
        r#"
from langchain.agents import create_agent
from langgraph_supervisor import create_supervisor
from langchain_mcp_adapters.client import MultiServerMCPClient as Client
team = create_supervisor(resolve_agents(), model=model)
class Service:
    async def load(self):
        client = Client(config)
        self.available = await client.get_tools()
        self.graph = self.build()
    def build(self):
        return create_agent(model, tools=self.available)
agent = Service()
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let team = graph(&data, "team:team");
    assert!(team["architecture"]["metrics"]["agents"].is_null());
    assert!(team["architecture"]["metrics"]["tools"].is_null());
    assert_eq!(
        team["architecture"]["patterns"][0]["evidence"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let service = graph(&data, "team:Service.build.agent");
    assert_eq!(service["architecture"]["primary"], "mcp");
    assert_eq!(service["architecture"]["metrics"]["agents"], 1);
    assert!(service["architecture"]["metrics"]["tools"].is_null());
    assert_eq!(service["nodes"][0]["role"], "model");
    assert_eq!(service["nodes"][1]["role"], "tools");
}

#[test]
fn nested_functions_respect_closed_over_tools_and_factory_arguments() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(
        dir.path().join("workflow.py"),
        r#"
from langgraph.graph import StateGraph, START, END
from langgraph.prebuilt import ToolNode

def lookup(q): return retriever.invoke(q)
tools = [lookup]

def build():
    tools = [calculator]
    def ask(state):
        return model.bind_tools(tools).invoke(state)
    g = StateGraph(State)
    g.add_node(ask)
    g.add_node("tools", ToolNode(tools))
    g.add_edge(START, "ask")
    g.add_conditional_edges("ask", choose, ["tools", END])
    g.add_edge("tools", "ask")
    return g.compile()

def build_runtime(tools):
    g = StateGraph(State)
    g.add_node("tools", ToolNode(tools))
    return g.compile()
"#,
    )
    .unwrap();
    let data = inspect(dir.path(), "ast");
    let calculator = graph(&data, "workflow:build.g");
    assert_eq!(calculator["architecture"]["primary"], "react");
    assert!(!patterns(calculator).contains(&"rag"));
    assert_eq!(calculator["architecture"]["metrics"]["tools"], 1);
    let dynamic = graph(&data, "workflow:build_runtime.g");
    assert!(dynamic["architecture"]["metrics"]["tools"].is_null());
}
