use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

fn call(root: &Path, command: &str, request: Option<&Value>) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"));
    cmd.args([command, "--project"])
        .arg(root)
        .arg("--json")
        .env_remove("AI_INFRA_ROOT")
        .env_remove("AI_INFRA_RESTRICT_ROOT");
    if command == "project-inspect" {
        cmd.args(["--backend", "ast"]);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(req) = request {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(req.to_string().as_bytes())
            .unwrap();
    } else {
        drop(child.stdin.take());
    }
    child.wait_with_output().unwrap()
}

fn success(out: Output) -> Value {
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}
fn draft(result: &Value) -> Value {
    Value::Array(
        result["changes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| {
                json!({
                    "path":c["path"],"revision":c["revision"],"content":c["content"]
                })
            })
            .collect(),
    )
}
fn error_code(out: Output, code: &str) {
    assert!(!out.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stderr).unwrap()["code"],
        code
    );
}

const GRAPH: &str = r#"from langgraph.graph import StateGraph, START, END
from .nodes import clean as trim, route
from .state import State

def build():
    g = StateGraph(State)
    # preserve the user annotation here
    g.add_node(trim)
    g.add_edge(START, "clean")
    g.add_conditional_edges("clean", route, {"done": END, "again": "clean"})
    return g.compile()

graph = build()
"#;
const NODES: &str = r#"def clean(state):
    return {"text": state["question"].strip(), "length": len(state["question"])}

def route(state):
    return "done" if state["length"] else "again"
"#;
const STATE: &str = "from typing import TypedDict\nclass State(TypedDict):\n    question: str\n    text: str\n    length: int\n";
const TEST: &str = "from support.nodes import clean\ndef test_clean():\n    result=clean({'question':'x'})\n    assert result['length']==1\n";

fn fixture() -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("src/support");
    fs::create_dir_all(&pkg).unwrap();
    fs::write(pkg.join("__init__.py"), "").unwrap();
    fs::write(pkg.join("graph.py"), GRAPH).unwrap();
    fs::write(pkg.join("nodes.py"), NODES).unwrap();
    fs::write(pkg.join("state.py"), STATE).unwrap();
    fs::write(
        pkg.join("audit.py"),
        r#"from langgraph.graph import StateGraph, START, END
from .nodes import clean
from .state import State
g=StateGraph(State)
g.add_node(clean)
g.add_edge(START,"clean")
g.add_edge("clean",END)
graph=g.compile()
"#,
    )
    .unwrap();
    fs::create_dir(tmp.path().join("tests")).unwrap();
    fs::write(tmp.path().join("tests/test_graph.py"), TEST).unwrap();
    tmp
}
fn named<'a>(data: &'a Value, name: &str) -> &'a Value {
    data["graphs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["name"].as_str().unwrap().contains(name))
        .unwrap()
}
fn visual(root: &Path, base: &Value, changes: &Value, graph: &Value, action: Value) -> Value {
    let mut action = action;
    action["graph"] = graph["id"].clone();
    success(call(
        root,
        "project-edit",
        Some(&json!({"base_revision":base["revision"],"changes":changes,"action":action})),
    ))
}
#[test]
fn edit_roundtrip_multifile_with_state_rename_and_new_module() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let code=GRAPH.replace("g.add_edge(START, \"clean\")","g.add_edge(START, \"clean\")\n    g.add_node(\"extra\", trim)\n    g.add_edge(\"extra\", END)");
    let rev = base["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "src/support/graph.py")
        .unwrap()["revision"]
        .clone();
    let initial = success(call(
        root,
        "project-edit",
        Some(
            &json!({"base_revision":base["revision"],"changes":[{"path":"src/support/graph.py","revision":rev,"content":code}]}),
        ),
    ));
    let graph = named(&initial["preview"], "support.graph:");
    assert!(
        graph["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "extra")
    );
    let added = visual(
        root,
        &base,
        &draft(&initial),
        graph,
        json!({"kind":"add_node","name":"finish","path":"src/support/finish.py","function":"finish"}),
    );
    let graph = named(&added["preview"], "support.graph:");
    let index = graph["edges"]
        .as_array()
        .unwrap()
        .iter()
        .position(|e| e["label"] == "done")
        .unwrap();
    let redirected = visual(
        root,
        &base,
        &draft(&added),
        graph,
        json!({"kind":"redirect_edge","edge":index,"target":"finish"}),
    );
    let graph = named(&redirected["preview"], "support.graph:");
    let linked = visual(
        root,
        &base,
        &draft(&redirected),
        graph,
        json!({"kind":"add_edge","source":"finish","target":"__end__"}),
    );
    let graph = named(&linked["preview"], "support.graph:");
    let renamed_node = visual(
        root,
        &base,
        &draft(&linked),
        graph,
        json!({"kind":"rename_node","node":"finish","name":"finalize"}),
    );
    let graph = named(&renamed_node["preview"], "support.graph:");
    assert!(
        graph["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["target"] == "finalize")
    );
    let renamed = visual(
        root,
        &base,
        &draft(&renamed_node),
        graph,
        json!({"kind":"rename_field","schema":"state","field":"length","name":"char_count"}),
    );
    assert_eq!(
        fs::read_to_string(root.join("src/support/graph.py")).unwrap(),
        GRAPH
    );
    assert!(!root.join("src/support/finish.py").exists());
    assert!(
        renamed["changes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["path"] == "tests/test_graph.py"
                && c["content"].as_str().unwrap().contains("char_count"))
    );
    let payload = json!({"base_revision":base["revision"],"changes":draft(&renamed),"plan_id":renamed["plan_id"]});
    let applied = success(call(root, "project-edit", Some(&payload)));
    assert_eq!(applied["applied"], true);
    let code = fs::read_to_string(root.join("src/support/graph.py")).unwrap();
    assert!(
        code.contains("# preserve the user annotation here")
            && code.contains("from support.finish import finish as")
    );
    assert!(
        fs::read_to_string(root.join("src/support/nodes.py"))
            .unwrap()
            .contains("char_count")
    );
    let fresh = success(call(root, "project-inspect", None));
    assert_eq!(fresh["revision"], applied["revision"]);
    assert!(
        named(&fresh, "support.audit:")["nodes"][0]["callback"]["access"]["writes"]
            .as_array()
            .unwrap()
            .contains(&json!("char_count"))
    );
    error_code(
        call(root, "project-edit", Some(&payload)),
        "STALE_APPLICATION",
    );
}
#[test]
fn invalid_code_and_conflicts_do_not_publish_and_langchain_edits_roundtrip() {
    let tmp = fixture();
    let root = tmp.path();
    fs::write(
        root.join("src/support/agent.py"),
        r#"from langchain.agents import create_agent
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.output_parsers import StrOutputParser
from langchain_deepseek import ChatDeepSeek
agent = create_agent(model="deepseek:deepseek-chat")
prompt = ChatPromptTemplate.from_template("Question: {question}")
model = ChatDeepSeek(model="deepseek-chat")
parser = StrOutputParser()
chain = prompt | model | parser
"#,
    )
    .unwrap();
    let base = success(call(root, "project-inspect", None));
    let graph = named(&base, "support.agent:agent");
    let model = visual(
        root,
        &base,
        &json!([]),
        graph,
        json!({"kind":"agent_model","model":"deepseek:deepseek-reasoner"}),
    );
    let graph = named(&model["preview"], "support.agent:agent");
    let symbol = model["preview"]["callbacks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|cb| cb["name"] == "clean")
        .unwrap()["symbol"]
        .clone();
    let tool = visual(
        root,
        &base,
        &draft(&model),
        graph,
        json!({"kind":"agent_add_tool","symbol":symbol}),
    );
    let graph = named(&tool["preview"], "support.agent:chain");
    let sequence = visual(
        root,
        &base,
        &draft(&tool),
        graph,
        json!({"kind":"sequence","steps":["prompt","model","parser","parser"]}),
    );
    assert_eq!(
        named(&sequence["preview"], "support.agent:chain")["sequence"],
        json!(["prompt", "model", "parser", "parser"])
    );
    assert!(
        named(&sequence["preview"], "support.agent:agent")["agent"]["tools"]
            .as_array()
            .unwrap()
            .len()
            == 1
    );
    let original = fs::read_to_string(root.join("src/support/agent.py")).unwrap();
    let rev = base["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["path"] == "src/support/agent.py")
        .unwrap()["revision"]
        .clone();
    error_code(
        call(
            root,
            "project-edit",
            Some(
                &json!({"base_revision":base["revision"],"changes":[{"path":"src/support/agent.py","revision":rev,"content":"def invalid("}]}),
            ),
        ),
        "INVALID_APPLICATION_CODE",
    );
    fs::write(
        root.join("src/support/state.py"),
        format!("{STATE}# external change\n"),
    )
    .unwrap();
    error_code(
        call(
            root,
            "project-edit",
            Some(
                &json!({"base_revision":base["revision"],"changes":draft(&sequence),"plan_id":sequence["plan_id"]}),
            ),
        ),
        "STALE_APPLICATION",
    );
    assert_eq!(
        fs::read_to_string(root.join("src/support/agent.py")).unwrap(),
        original
    );
}

const RAG_MODULE: &str = "src/support/builder_rag.py";

fn rag_action() -> Value {
    json!({
        "kind":"insert_rag", "edge":0,
        "question_field":"question", "answer_field":"text",
        "collection":"Магазин", "top_k":2, "threshold":0.5,
        "documents":[
            {"name":"Возврат.md","text":"Срок возврата товара — 14 дней.\n\nДля возврата товара нужен номер заказа."},
            {"name":"Справка.txt","text":"PRIVATE_RAG_FIXTURE"}
        ],
    })
}

fn apply_reviewed(root: &Path, base: &Value, plan: &Value) -> Output {
    call(
        root,
        "project-edit",
        Some(
            &json!({"base_revision":base["revision"],"changes":draft(plan),"plan_id":plan["plan_id"]}),
        ),
    )
}

#[test]
fn rag_search_preview_and_insertion_roundtrip_without_disclosing_document_text() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let graph = named(&base, "support.audit:");
    let mut search = rag_action();
    search["kind"] = json!("rag_preview");
    search["question"] = json!("Какой срок возврата товара?");
    let result = visual(root, &base, &json!([]), graph, search.clone());
    let found = &result["rag_preview"];
    assert_eq!(found["context_ids"], json!(["c1", "c2"]));
    assert_eq!(found["hits"][0]["score"], 1.0);
    assert_eq!(found["hits"][1]["line"], 3);
    assert_eq!(found["excluded"][0]["reason"], "threshold");
    assert!(!result.to_string().contains("PRIVATE_RAG_FIXTURE"));
    search["question"] = json!("Есть ли скидка студентам?");
    let empty = visual(root, &base, &json!([]), graph, search);
    assert_eq!(empty["rag_preview"]["status"], "empty");
    assert_eq!(empty["rag_preview"]["context_ids"], json!([]));

    let plan = visual(root, &base, &json!([]), graph, rag_action());
    assert!(!root.join(RAG_MODULE).exists());
    assert_eq!(plan["changes"].as_array().unwrap().len(), 3);
    assert_eq!(
        success(call(root, "project-inspect", None))["revision"],
        base["revision"]
    );
    assert!(!plan["preview"].to_string().contains("PRIVATE_RAG_FIXTURE"));
    assert_eq!(success(apply_reviewed(root, &base, &plan))["applied"], true);
    let saved = success(call(root, "project-inspect", None));
    let graph = named(&saved, "support.audit:");
    assert_eq!(
        graph["rag"],
        named(&plan["preview"], "support.audit:")["rag"]
    );
    assert_eq!(graph["rag"]["index_version"], found["index_version"]);
    assert_eq!(graph["rag"]["interactive"], false);
    assert_eq!(graph["rag"]["documents"][1]["name"], "Справка.txt");
    assert!(!saved.to_string().contains("PRIVATE_RAG_FIXTURE"));
    let contents = visual(
        root,
        &saved,
        &json!([]),
        graph,
        json!({"kind":"rag_contents"}),
    );
    assert_eq!(contents["documents"], rag_action()["documents"]);
    assert_eq!(contents["chunks"][1]["chunk_id"], "c2");

    let edges = graph["edges"].as_array().unwrap();
    assert_eq!(edges.len(), 5);
    for (from, to, label) in [
        ("__start__", "retrieve", None),
        ("retrieve", "clean", Some("found")),
        ("retrieve", "clarify", Some("empty")),
        ("clean", "__end__", None),
        ("clarify", "__end__", None),
    ] {
        assert!(
            edges
                .iter()
                .any(|e| e["source"] == from && e["target"] == to && e["label"].as_str() == label)
        );
    }
    let fields = graph["schemas"]["state"]["fields"].as_array().unwrap();
    for key in [
        "question",
        "text",
        "length",
        "hits",
        "context_ids",
        "status",
        "citations",
        "index_version",
    ] {
        assert!(fields.iter().any(|field| field["name"] == key));
    }
    assert_eq!(
        fs::read_to_string(root.join("src/support/nodes.py")).unwrap(),
        NODES
    );
    assert_eq!(
        fs::read_to_string(root.join("src/support/graph.py")).unwrap(),
        GRAPH
    );
    error_code(apply_reviewed(root, &base, &plan), "STALE_APPLICATION");
}

#[test]
fn rag_configuration_respects_unsaved_python_and_never_imports_the_adapter() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let plan = visual(
        root,
        &base,
        &json!([]),
        named(&base, "support.audit:"),
        rag_action(),
    );
    let mut changes = draft(&plan);
    let adapter = changes
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|f| f["path"] == RAG_MODULE)
        .unwrap();
    let manual = adapter["content"]
        .as_str()
        .unwrap()
        .replace("TOP_K = 2", "TOP_K = 1");
    let sentinel = root.join("unexpected-import");
    adapter["content"] = json!(format!(
        "{manual}\nfrom pathlib import Path\nPath({}).touch()\n",
        json!(sentinel)
    ));
    let manual = success(call(
        root,
        "project-edit",
        Some(&json!({"base_revision":base["revision"], "changes":changes})),
    ));
    let graph = named(&manual["preview"], "support.audit:");
    assert_eq!(graph["rag"]["top_k"], 1);
    let docs = json!([{"name":"Новая.txt","text":"Дополнительные условия."}]);
    let configured = visual(
        root,
        &base,
        &draft(&manual),
        graph,
        json!({"kind":"configure_rag","documents":docs,"threshold":0.75}),
    );
    let updated = named(&configured["preview"], "support.audit:");
    assert_eq!(updated["rag"]["top_k"], 1);
    assert_eq!(updated["rag"]["threshold"], 0.75);
    assert_ne!(
        updated["rag"]["index_version"],
        graph["rag"]["index_version"]
    );
    let contents = visual(
        root,
        &base,
        &draft(&configured),
        updated,
        json!({"kind":"rag_contents"}),
    );
    assert_eq!(contents["documents"], docs);
    assert!(!root.join(RAG_MODULE).exists());
    error_code(
        apply_reviewed(
            root,
            &base,
            &json!({"changes":configured["changes"],"plan_id":manual["plan_id"]}),
        ),
        "STALE_PLAN",
    );
    success(apply_reviewed(root, &base, &configured));
    let saved = success(call(root, "project-inspect", None));
    assert_eq!(named(&saved, "support.audit:")["rag"], updated["rag"]);
    let saved_source = fs::read_to_string(root.join(RAG_MODULE)).unwrap();
    assert!(saved_source.contains("unexpected-import"));
    assert!(!sentinel.exists());
}

#[test]
fn rag_switches_from_lexical_to_pinned_vectors_and_back_in_a_draft() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let initial = named(&base, "support.audit:");
    let classic = visual(root, &base, &json!([]), initial, rag_action());
    let version = "Магазин@1234567890abcdef12345678";
    let vector = visual(
        root,
        &base,
        &draft(&classic),
        named(&classic["preview"], "support.audit:"),
        json!({"kind":"configure_rag","backend":"pgvector","index_version":version,
               "threshold":-0.1,"model_id":"model","dimensions":384,
               "documents":[{"name":"Возврат.md","bytes":123}]}),
    );
    let graph = named(&vector["preview"], "support.audit:");
    assert_eq!(graph["rag"]["backend"], "pgvector");
    assert_eq!(graph["rag"]["index_version"], version);
    assert_eq!(graph["rag"]["threshold"], -0.1);
    assert!(!draft(&vector).to_string().contains("PRIVATE_RAG_FIXTURE"));
    let back = visual(
        root,
        &base,
        &draft(&vector),
        graph,
        json!({"kind":"configure_rag","backend":"lexical","threshold":0.5,
               "documents":rag_action()["documents"]}),
    );
    let classic = named(&classic["preview"], "support.audit:");
    let restored = named(&back["preview"], "support.audit:");
    assert_eq!(restored["rag"], classic["rag"]);
    assert_eq!(restored["edges"], classic["edges"]);
}

#[test]
fn agentic_rag_roundtrips_tool_routes_and_renamed_callbacks() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let mut action = rag_action();
    action["strategy"] = json!("agentic");
    let plan = visual(
        root,
        &base,
        &json!([]),
        named(&base, "support.audit:"),
        action,
    );
    let graph = named(&plan["preview"], "support.audit:");
    assert_eq!(graph["architecture"]["primary"], "agentic-rag");
    assert_eq!(graph["rag"]["strategy"], "agentic");
    assert_eq!(graph["rag"]["interactive"], false);
    assert_eq!(graph["rag"]["decide"], "decide");
    assert_eq!(graph["rag"]["refine"], "refine");
    assert!(!graph.to_string().contains("PRIVATE_RAG_FIXTURE"));
    let edges = graph["edges"].as_array().unwrap();
    assert_eq!(edges.len(), 10);
    for (from, to, label) in [
        ("__start__", "decide", None),
        ("decide", "retrieve", Some("search")),
        ("decide", "clean", Some("direct")),
        ("retrieve", "clean", Some("found")),
        ("retrieve", "refine", Some("retry")),
        ("retrieve", "clarify", Some("empty")),
        ("refine", "retrieve", Some("search")),
        ("refine", "clarify", Some("empty")),
    ] {
        assert!(
            edges
                .iter()
                .any(|e| e["source"] == from && e["target"] == to && e["label"].as_str() == label)
        );
    }
    let decision = graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["id"] == "decide")
        .unwrap();
    let access = &decision["callback"]["access"];
    assert_eq!(access["reads"], json!(["question"]));
    for field in ["rag_decision", "rag_query", "rag_attempts", "rag_call_id"] {
        assert!(access["writes"].as_array().unwrap().contains(&json!(field)));
        assert!(
            graph["schemas"]["state"]["fields"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["name"] == field)
        );
    }
    let renamed = visual(
        root,
        &base,
        &draft(&plan),
        graph,
        json!({"kind":"rename_node","node":"decide","name":"pick_route"}),
    );
    let preview = named(&renamed["preview"], "support.audit:");
    assert_eq!(preview["rag"]["decide"], "pick_route");
    let configured = visual(
        root,
        &base,
        &draft(&renamed),
        preview,
        json!({"kind":"configure_rag","top_k":1}),
    );
    success(apply_reviewed(root, &base, &configured));
    let saved = success(call(root, "project-inspect", None));
    let reread = named(&saved, "support.audit:");
    assert_eq!(reread["rag"]["strategy"], "agentic");
    assert_eq!(reread["rag"]["top_k"], 1);
    assert_eq!(reread["rag"]["decide"], "pick_route");
    assert_eq!(reread["edges"], preview["edges"]);
    assert_eq!(
        fs::read_to_string(root.join(RAG_MODULE))
            .unwrap()
            .matches("def agentic_retrieve(")
            .count(),
        1
    );
}

#[test]
fn agentic_rag_upgrades_classic_once_and_preserves_user_code() {
    let tmp = fixture();
    let root = tmp.path();
    let original = NODES.replace("def clean", "async def clean");
    fs::write(root.join("src/support/nodes.py"), &original).unwrap();
    let base = success(call(root, "project-inspect", None));
    let plan = visual(
        root,
        &base,
        &json!([]),
        named(&base, "support.audit:"),
        rag_action(),
    );
    success(apply_reviewed(root, &base, &plan));
    let base = success(call(root, "project-inspect", None));
    let graph = named(&base, "support.audit:");
    let upgrade = json!({"kind":"configure_rag","strategy":"agentic","threshold":0.75});
    let prior = fs::read_to_string(root.join(RAG_MODULE)).unwrap();
    let altered = prior.replace("return retrieve_update", "return custom_search");
    error_code(
        call(
            root,
            "project-edit",
            Some(&json!({
                "base_revision":base["revision"],"changes":[{
                    "path":RAG_MODULE,"content":altered,
                    "revision":base["files"].as_array().unwrap().iter().find(|f| f["path"] == RAG_MODULE).unwrap()["revision"]
                }],"action":{"kind":"configure_rag","strategy":"agentic","graph":graph["id"]}
            })),
        ),
        "EDIT_UNSUPPORTED",
    );
    assert_eq!(fs::read_to_string(root.join(RAG_MODULE)).unwrap(), prior);
    let plan = visual(root, &base, &json!([]), graph, upgrade);
    let updated = named(&plan["preview"], "support.audit:");
    assert_eq!(updated["rag"]["strategy"], "agentic");
    assert_eq!(updated["rag"]["threshold"], 0.75);
    assert_eq!(
        updated["rag"]["index_version"],
        graph["rag"]["index_version"]
    );
    success(apply_reviewed(root, &base, &plan));
    let graph_source = fs::read_to_string(root.join("src/support/audit.py")).unwrap();
    assert!(graph_source.contains("await _rag.async_agentic_answer_update("));
    assert_eq!(
        fs::read_to_string(root.join("src/support/nodes.py")).unwrap(),
        original
    );
    assert_eq!(
        fs::read_to_string(root.join("src/support/state.py"))
            .unwrap()
            .matches("import NotRequired as _RagOptional")
            .count(),
        1
    );
}

#[test]
fn interactive_rag_roundtrips_clarification_routes_and_state_access() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let mut action = rag_action();
    action["strategy"] = json!("agentic");
    action["interactive"] = json!(true);
    let plan = visual(
        root,
        &base,
        &json!([]),
        named(&base, "support.audit:"),
        action,
    );
    let graph = named(&plan["preview"], "support.audit:");
    assert_eq!(graph["architecture"]["primary"], "agentic-rag");
    assert_eq!(graph["rag"]["interactive"], true);
    assert!(!graph.to_string().contains("PRIVATE_RAG_FIXTURE"));
    let edges = graph["edges"].as_array().unwrap();
    assert_eq!(edges.len(), 11);
    for (label, target) in [("search", "retrieve"), ("end", "__end__")] {
        assert!(edges.iter().any(|e| e["source"] == "clarify"
            && e["kind"] == "conditional"
            && e["label"] == label
            && e["target"] == target
            && e["router"]["label"] == "_rag.clarify_route"));
    }
    let callback = |id: &str| {
        &graph["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["id"] == id)
            .unwrap()["callback"]
    };
    let clarify = callback("clarify");
    assert_eq!(clarify["interrupt"], true);
    assert_eq!(clarify["access"]["partial"], false);
    for field in ["rag_original_question", "rag_clarification"] {
        assert!(
            graph["schemas"]["state"]["fields"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f["name"] == field && f["annotation"] == "_RagOptional[str]")
        );
        assert!(
            callback("decide")["access"]["writes"]
                .as_array()
                .unwrap()
                .contains(&json!(field))
        );
        assert!(
            clarify["access"]["reads"]
                .as_array()
                .unwrap()
                .contains(&json!(field))
        );
    }
    let writes = clarify["access"]["writes"].as_array().unwrap();
    for field in [
        "question",
        "text",
        "rag_clarification",
        "rag_attempts",
        "rag_query",
        "rag_call_id",
        "rag_decision",
        "status",
        "index_version",
        "hits",
        "context_ids",
        "citations",
    ] {
        assert!(writes.contains(&json!(field)));
    }
    assert!(!writes.contains(&json!("rag_original_question")));

    // The inspector must follow the actual continuation, even with both
    // interactive callback names still present in the graph.
    let search = edges
        .iter()
        .position(|edge| edge["source"] == "clarify" && edge["label"] == "search")
        .unwrap();
    let rerouted = visual(
        root,
        &base,
        &draft(&plan),
        graph,
        json!({"kind":"redirect_edge","edge":search,"target":"clean"}),
    );
    assert!(
        named(&rerouted["preview"], "support.audit:")
            .get("rag")
            .is_none()
    );

    let configured = visual(
        root,
        &base,
        &draft(&plan),
        graph,
        json!({"kind":"configure_rag","top_k":1}),
    );
    success(apply_reviewed(root, &base, &configured));
    let saved = success(call(root, "project-inspect", None));
    let fresh = named(&saved, "support.audit:");
    assert_eq!(fresh["rag"]["interactive"], true);
    assert_eq!(fresh["rag"]["top_k"], 1);
    assert_eq!(fresh["edges"], graph["edges"]);
    error_code(
        call(
            root,
            "project-edit",
            Some(&json!({
                "base_revision":saved["revision"],"changes":[],
                "action":{"kind":"configure_rag","graph":fresh["id"],"interactive":false}
            })),
        ),
        "EDIT_UNSUPPORTED",
    );
}

#[test]
fn interactive_rag_upgrades_generated_blocks_and_protects_manual_changes() {
    for strategy in ["classic", "agentic"] {
        let tmp = fixture();
        let root = tmp.path();
        let base = success(call(root, "project-inspect", None));
        let mut action = rag_action();
        action["strategy"] = json!(strategy);
        let plan = visual(
            root,
            &base,
            &json!([]),
            named(&base, "support.audit:"),
            action,
        );
        let renamed = visual(
            root,
            &base,
            &draft(&plan),
            named(&plan["preview"], "support.audit:"),
            json!({"kind":"rename_node","node":"clarify","name":"ask"}),
        );
        let graph = named(&renamed["preview"], "support.audit:");
        let mut upgrade = json!({"kind":"configure_rag","graph":graph["id"],"interactive":true});
        if strategy == "classic" {
            upgrade["strategy"] = json!("agentic");
        }
        for (path, old, new) in [
            (
                RAG_MODULE,
                "return clarify_update",
                "return custom_clarification",
            ),
            (
                "src/support/audit.py",
                r#"add_edge("ask", "__end__")"#,
                r#"add_edge("ask", "clean")"#,
            ),
            (
                "src/support/state.py",
                "    length: int",
                "    length: int\n    rag_clarification: str",
            ),
        ] {
            let mut changes = draft(&renamed);
            let file = changes
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|f| f["path"] == path)
                .unwrap();
            let source = file["content"].as_str().unwrap();
            assert!(source.contains(old));
            file["content"] = json!(source.replace(old, new));
            error_code(
                call(
                    root,
                    "project-edit",
                    Some(&json!({
                        "base_revision":base["revision"], "changes":changes,"action":upgrade
                    })),
                ),
                "EDIT_UNSUPPORTED",
            );
        }
        assert!(!root.join(RAG_MODULE).exists());
        let updated = visual(root, &base, &draft(&renamed), graph, upgrade);
        success(apply_reviewed(root, &base, &updated));
        let saved = success(call(root, "project-inspect", None));
        let fresh = named(&saved, "support.audit:");
        assert_eq!(fresh["rag"]["strategy"], "agentic");
        assert_eq!(fresh["rag"]["interactive"], true);
        assert_eq!(fresh["rag"]["clarify"], "ask");
        assert_eq!(fresh["rag"]["index_version"], graph["rag"]["index_version"]);
        let source = fs::read_to_string(root.join(RAG_MODULE)).unwrap();
        for function in [
            "def agentic_retrieve(",
            "def interactive_clarify(",
            "def interactive_decide(",
        ] {
            assert_eq!(source.matches(function).count(), 1);
        }
        assert_eq!(
            fs::read_to_string(root.join("src/support/nodes.py")).unwrap(),
            NODES
        );
    }
}

#[test]
fn rag_rejects_ambiguous_routes_invalid_fields_and_invalid_documents() {
    let tmp = fixture();
    let root = tmp.path();
    let base = success(call(root, "project-inspect", None));
    let reject = |name, overrides: Value, code| {
        let mut action = rag_action();
        action["graph"] = named(&base, name)["id"].clone();
        action
            .as_object_mut()
            .unwrap()
            .extend(overrides.as_object().unwrap().clone());
        error_code(
            call(
                root,
                "project-edit",
                Some(&json!({
                    "base_revision":base["revision"], "changes":[], "action":action
                })),
            ),
            code,
        );
    };
    // The second graph has two incoming edges to clean, including a loop.
    reject("support.graph:", json!({}), "EDIT_UNSUPPORTED");
    reject(
        "support.audit:",
        json!({"strategy":"unknown"}),
        "EDIT_UNSUPPORTED",
    );
    reject(
        "support.audit:",
        json!({"interactive":true}),
        "EDIT_UNSUPPORTED",
    );
    reject(
        "support.audit:",
        json!({"strategy":"agentic", "interactive":1}),
        "EDIT_UNSUPPORTED",
    );
    reject("support.audit:", json!({"edge":1}), "EDIT_UNSUPPORTED");
    reject(
        "support.audit:",
        json!({"answer_field":"length"}),
        "EDIT_UNSUPPORTED",
    );
    reject(
        "support.audit:",
        json!({"documents":[{"name":"../file.md","text":"x"}]}),
        "INVALID_RAG",
    );
    // A semantic binding must never serialize uploaded texts in the adapter.
    reject(
        "support.audit:",
        json!({"backend":"pgvector","index_version":"Магазин@1234567890abcdef12345678",
               "model_id":"model","dimensions":384}),
        "INVALID_RAG",
    );
    reject(
        "support.audit:",
        json!({"kind":"rag_preview","question":"test","top_k":0}),
        "INVALID_COLLECTION",
    );
    assert!(!root.join(RAG_MODULE).exists());
    assert_eq!(
        success(call(root, "project-inspect", None))["revision"],
        base["revision"]
    );
}

#[test]
fn rag_preserves_conditional_labels_and_parallel_join_barriers() {
    let tmp = fixture();
    let root = tmp.path();
    fs::write(
        root.join("src/support/audit.py"),
        r#"from langgraph.graph import StateGraph, START, END
from .nodes import clean, route
from .state import State
def noop(state):
    return {}
g = StateGraph(State)
g.add_node("start", clean)
g.add_node("prepare", clean)
g.add_node("left", noop)
g.add_node("right", noop)
g.add_node("reply", clean)
g.add_edge(START, "start")
g.add_conditional_edges("start", route, {"done": "prepare", "again": END})
g.add_edge("prepare", "left")
g.add_edge("prepare", "right")
g.add_edge(["left", "right"], "reply")
g.add_edge("reply", END)
graph = g.compile()
"#,
    )
    .unwrap();
    let base = success(call(root, "project-inspect", None));
    let graph = named(&base, "support.audit:");
    let edges = graph["edges"].as_array().unwrap();
    for target in ["prepare", "reply"] {
        let mut action = rag_action();
        action["edge"] = json!(edges.iter().position(|e| e["target"] == target).unwrap());
        let plan = visual(root, &base, &json!([]), graph, action);
        let preview = named(&plan["preview"], "support.audit:");
        let edited = preview["edges"].as_array().unwrap();
        assert_eq!(edited.len(), edges.len() + 3);
        for before in edges {
            let expected = if before["target"] == target {
                json!("retrieve")
            } else {
                before["target"].clone()
            };
            assert!(edited.iter().any(|e| e["target"] == expected
                && e["kind"] == before["kind"]
                && e["source"] == before["source"]
                && e["label"] == before["label"]));
        }
        assert!(
            edited.iter().any(|e| e["source"] == "retrieve"
                && e["label"] == "found"
                && e["target"] == target)
        );
    }
}
