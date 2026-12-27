use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::process::Command;

fn run(root: &Path, args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
        .args(args)
        .arg("--project")
        .arg(root)
        .env_remove("AI_INFRA_ROOT")
        .env_remove("AI_INFRA_RESTRICT_ROOT")
        .output()
        .unwrap()
}

fn inspect(root: &Path, backend: &str) -> Value {
    let output = run(root, &["project-inspect", "--backend", backend]);
    assert!(output.status.success(), "{:?}", output);
    serde_json::from_slice(&output.stdout).unwrap()
}

const NODE: &str = r#"
raise RuntimeError("must never import or execute a project")

def clean(state):
    return {"text": state["question"].strip(), "length": len(state["question"])}
"#;

#[test]
fn multi_file_project_and_static_routes_without_project_execution() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let package = root.join("src/support");
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("nodes.py"), NODE).unwrap();
    fs::write(
        package.join("routes.py"),
        "def choose(state):\n    return 'again' if state['length'] < 4 else 'done'\n",
    )
    .unwrap();
    fs::write(package.join("state.py"), "from typing import TypedDict\nclass State(TypedDict):\n    question: str\n    text: str\n    length: int\n").unwrap();
    fs::write(
        package.join("graph.py"),
        r#"
from langgraph.graph import StateGraph as SG, START as S, END
from .nodes import clean as trim
from .routes import choose
from .state import State
builder = SG(State)
builder.add_node("clean", trim)
builder.add_edge(S, "clean")
builder.add_conditional_edges("clean", choose, {"again": "clean", "done": END})
graph = builder.compile()
"#,
    )
    .unwrap();
    fs::write(
        package.join("audit.py"),
        r#"
from langgraph.graph import StateGraph, START, END
from .nodes import clean
from .state import State
g = StateGraph(State)
g.add_node(clean)
g.add_edge(START, "clean")
g.add_edge("clean", END)
graph = g.compile()
"#,
    )
    .unwrap();
    fs::write(root.join("langgraph.json"), r#"{"graphs":{"support":"./src/support/graph.py:graph","audit":"./src/support/audit.py:graph"}}"#).unwrap();
    fs::write(root.join(".env"), "SENTINEL_NEVER_INDEXED=secret").unwrap();
    fs::create_dir(root.join(".venv")).unwrap();
    fs::write(root.join(".venv/ignored.py"), "raise RuntimeError()").unwrap();
    symlink("/etc/passwd", package.join("escape.py")).unwrap();

    let data = inspect(root, "ast");
    assert_eq!(data["index"]["engine"], "ast");
    assert_eq!(data["files"].as_array().unwrap().len(), 6);
    assert_eq!(data["graphs"].as_array().unwrap().len(), 2);
    let primary = data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["exports"].as_array().unwrap().contains(&json!("support")))
        .unwrap();
    let audit = data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["exports"].as_array().unwrap().contains(&json!("audit")))
        .unwrap();
    let node = &primary["nodes"][0];
    assert_eq!(
        node["callback"]["symbol"],
        audit["nodes"][0]["callback"]["symbol"]
    );
    assert_eq!(
        node["callback"]["definition"]["path"],
        "src/support/nodes.py"
    );
    assert_eq!(node["callback"]["access"]["reads"], json!(["question"]));
    assert_eq!(
        node["callback"]["access"]["writes"],
        json!(["text", "length"])
    );
    assert_eq!(
        primary["schemas"]["state"]["fields"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(
        primary["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["source"] == "clean" && e["target"] == "clean" && e["label"] == "again")
    );
    let source = run(root, &["project-source", "--file", "src/support/nodes.py"]);
    assert!(source.status.success());
    let source: Value = serde_json::from_slice(&source.stdout).unwrap();
    assert_eq!(source["content"], NODE);
    for path in [
        "../outside.py",
        ".env",
        ".venv/ignored.py",
        "src/support/escape.py",
    ] {
        assert!(
            !run(root, &["project-source", "--file", path])
                .status
                .success()
        );
    }
    assert_eq!(data["revision"], inspect(root, "ast")["revision"]);
    assert!(!root.join("graphify-out").exists());
    assert_eq!(NODE, fs::read_to_string(package.join("nodes.py")).unwrap());

    fs::create_dir(root.join("graphify-out")).unwrap();
    fs::write(root.join("graphify-out/graph.json"), json!({
        "directed": false,
        "nodes": [
            {"id":"a","label":"clean()","source_file":"src/support/nodes.py","source_location":"L4"},
            {"id":"b","label":"outside","source_file":"/etc/passwd","source_location":"L1"}
        ],
        "links": [{"source":"a","target":"b","relation":"uses","confidence":"INFERRED"}]
    }).to_string()).unwrap();
    let imported = inspect(root, "import");
    assert_eq!(imported["index"]["status"], "unverified");
    assert!(imported["code_map"]["nodes"][1]["source"].is_null());
    assert_eq!(
        imported["code_map"]["nodes"][0]["symbol"],
        node["callback"]["symbol"]
    );
    assert_eq!(imported["code_map"]["edges"][0]["confidence"], "INFERRED");
    let graph = imported["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["exports"].as_array().unwrap().contains(&json!("support")))
        .unwrap();
    assert_eq!(graph["nodes"][0]["index_symbol"], "graphify:a");
    assert_eq!(graph["edges"][0]["target"], primary["edges"][0]["target"]);
    assert_eq!(
        graph["nodes"][0]["callback"]["symbol"],
        node["callback"]["symbol"]
    );
}

#[test]
fn factory_loop_subgraphs_join_interrupt_and_retry_route() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/langgraph-builder/example");
    let data = inspect(&root, "ast");
    let graphs = data["graphs"].as_array().unwrap();
    let graph = graphs
        .iter()
        .find(|g| g["name"].as_str().unwrap().contains("build_graph"))
        .unwrap();
    let child = graphs
        .iter()
        .find(|g| g["name"].as_str().unwrap().contains("reviewer"))
        .unwrap();
    for role in ["facts", "policy"] {
        let node = graph["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == role)
            .unwrap();
        assert_eq!(node["subgraph"], child["id"]);
    }
    assert!(
        graph["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["source"] == json!(["facts", "policy"]) && e["target"] == "judge")
    );
    assert!(
        graph["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["source"] == "judge" && e["target"] == "draft")
    );
    assert!(
        graph["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "approval" && n["callback"]["interrupt"] == true)
    );
}

#[test]
fn package_reexports_and_large_dependency_lock_are_supported() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let package = root.join("src/core");
    fs::create_dir_all(&package).unwrap();
    fs::write(
        package.join("__init__.py"),
        "from core.settings import settings\n",
    )
    .unwrap();
    fs::write(
        package.join("settings.py"),
        "class Settings:\n    pass\nsettings = Settings()\n",
    )
    .unwrap();
    fs::write(root.join("src/graph.py"), "from core import settings\nfrom core.settings import Settings\nfrom langgraph.graph import StateGraph, START, END\nfrom typing import TypedDict\nclass State(TypedDict):\n    question: str\ndef answer(state):\n    return {'question':state['question']}\nbuilder=StateGraph(State)\nbuilder.add_node(answer)\nbuilder.add_edge(START,'answer')\nbuilder.add_edge('answer',END)\ngraph=builder.compile()\n").unwrap();
    fs::write(root.join("uv.lock"), vec![b'x'; 800 * 1024]).unwrap();
    let data = inspect(root, "ast");
    assert_eq!(data["skipped"], json!([]));
    assert_eq!(data["graphs"].as_array().unwrap().len(), 1);
    assert!(
        data["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|file| file["path"] == "uv.lock" && file["bytes"] == 800 * 1024)
    );
    let revision = run(root, &["project-revision", "--json"]);
    assert!(revision.status.success());
    let revision: Value = serde_json::from_slice(&revision.stdout).unwrap();
    assert_eq!(data["revision"], revision["revision"]);
}
