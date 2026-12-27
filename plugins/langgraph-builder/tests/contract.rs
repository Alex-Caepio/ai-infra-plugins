use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use tempfile::{TempDir, tempdir};

fn builder() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"));
    cmd.env_remove("AI_INFRA_ROOT")
        .env_remove("ROOT_DIR")
        .env_remove("AI_INFRA_RESTRICT_ROOT");
    cmd
}

fn result(output: Output, success: bool) -> Value {
    assert_eq!(output.status.success(), success, "{output:?}");
    let bytes = if success {
        output.stdout
    } else {
        output.stderr
    };
    serde_json::from_slice(&bytes).unwrap()
}

fn example() -> Value {
    serde_json::from_str(include_str!("../support-reply.json")).unwrap()
}

struct Repo(TempDir);

impl Repo {
    fn new() -> Self {
        let repo = Repo(tempdir().unwrap());
        repo.spec(&example());
        repo
    }
    fn root(&self) -> &Path {
        self.0.path()
    }
    fn target(&self) -> PathBuf {
        self.root().join("agents/support-reply")
    }
    fn spec(&self, spec: &Value) {
        fs::write(self.root().join("spec.json"), spec.to_string()).unwrap();
    }
    fn cmd(&self, op: &str) -> Command {
        let mut cmd = builder();
        cmd.arg(op).arg("--project").arg(self.root()).arg("--json");
        if op == "check" {
            cmd.args(["--name", "support-reply"]);
        } else {
            cmd.arg("--spec").arg(self.root().join("spec.json"));
        }
        cmd
    }
    fn plan(&self) -> Value {
        result(self.cmd("plan").output().unwrap(), true)
    }
    fn create(&self, plan: &Value) -> Command {
        let mut cmd = self.cmd("create");
        cmd.args(["--plan-id", plan["plan_id"].as_str().unwrap()]);
        cmd
    }
}

#[test]
fn no_write_until_matching_plan_and_no_code_interpolation() {
    let repo = Repo::new();
    let mut spec = example();
    let first = repo.plan();
    assert_eq!(first, repo.plan());
    let other = Repo::new();
    assert_ne!(other.plan()["plan_id"], first["plan_id"]);
    spec["goal"] = json!("'''\"\n__AGENT_NAME__\n$(echo user-input)");
    repo.spec(&spec);
    let stale = result(repo.create(&first).output().unwrap(), false);
    assert_eq!(stale["code"], "STALE_PLAN");
    assert!(!repo.root().join("agents").exists());
    let plan = repo.plan();
    assert!(plan["diagram"].as_str().unwrap().contains("approval"));
    let created = result(repo.create(&plan).output().unwrap(), true);
    assert_eq!(created["files"], plan["files"]);
    for path in created["files"].as_array().unwrap() {
        let path = path.as_str().unwrap();
        let data = fs::read_to_string(repo.target().join(path)).unwrap();
        if path == "agent.json" {
            assert_eq!(serde_json::from_str::<Value>(&data).unwrap(), spec);
        } else {
            assert!(!data.contains("user-input"));
            assert!(!data.contains("__AGENT_NAME__"));
        }
    }
}

#[test]
fn both_templates_are_self_contained() {
    for (template, specific) in [("tool-loop", "tools"), ("review-team", "reviewers")] {
        let repo = Repo::new();
        let mut spec = example();
        spec["template"] = json!(template);
        spec["model"] = json!("deepseek");
        repo.spec(&spec);
        let plan = repo.plan();
        let warnings = plan["warnings"].to_string();
        assert!(warnings.contains("DEEPSEEK_API_KEY"));
        assert!(!warnings.contains("OPENAI_API_KEY"));
        let out = result(repo.create(&plan).output().unwrap(), true);
        assert_eq!(out["outcome"], "created");
        for file in [
            "agent/graph.py",
            "agent/state.py",
            "agent/nodes.py",
            "agent/__main__.py",
            "agent/api.py",
            "agent/worker.py",
            "agent/queue.py",
            "agent/adapters.py",
            "README.md",
            "SERVER.md",
            "server.lock",
            "tests/test_api.py",
            "pyproject.toml",
            "requirements.lock",
            ".gitignore",
        ] {
            assert!(
                repo.target().join(file).is_file(),
                "{template} missing {file}"
            );
        }
        assert!(repo.target().join(format!("agent/{specific}.py")).is_file());
        assert!(fs::read_dir(repo.target().join("tests")).unwrap().count() > 0);
        let checked = result(repo.cmd("check").output().unwrap(), true);
        assert_eq!(checked["issues"], json!([]));
        assert_eq!(checked["changed_files"], json!([]));
    }
}

#[test]
fn edit_missing_file_and_damaged_manifest_are_distinct() {
    let repo = Repo::new();
    let plan = repo.plan();
    result(repo.create(&plan).output().unwrap(), true);
    let graph = repo.target().join("agent/graph.py");
    fs::write(&graph, "raise RuntimeError('must never be imported')").unwrap();
    let check = result(repo.cmd("check").output().unwrap(), true);
    assert_eq!(check["changed_files"], json!(["agent/graph.py"]));
    assert_eq!(
        result(repo.create(&plan).output().unwrap(), false)["code"],
        "TARGET_CONFLICT"
    );
    assert!(fs::read_to_string(&graph).unwrap().starts_with("raise"));
    fs::remove_file(&graph).unwrap();
    let missing = result(repo.cmd("check").output().unwrap(), false);
    assert_eq!(missing["issues"][0]["path"], "agent/graph.py");
    fs::write(repo.target().join(".langgraph-builder.json"), "{}").unwrap();
    assert_eq!(
        result(repo.cmd("check").output().unwrap(), false)["code"],
        "MANIFEST_INVALID"
    );
}

#[test]
fn concurrent_create_publishes_one_complete_directory() {
    let repo = Repo::new();
    let plan = repo.plan();
    let children: Vec<_> = (0..8)
        .map(|_| {
            repo.create(&plan)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    let mut counts = [0, 0];
    for child in children {
        let out = result(child.wait_with_output().unwrap(), true);
        match out["outcome"].as_str().unwrap() {
            "created" => counts[0] += 1,
            "already_created" => counts[1] += 1,
            _ => panic!("{out}"),
        }
    }
    assert_eq!(counts, [1, 7]);
    assert_eq!(fs::read_dir(repo.root().join("agents")).unwrap().count(), 1);
    result(repo.cmd("check").output().unwrap(), true);
}

#[test]
fn invalid_inputs_return_the_field_pointer() {
    let repo = Repo::new();
    for (field, val) in [
        ("spec_version", json!(2)),
        ("name", json!("../out")),
        ("name", json!("a--b")),
        ("name", json!("a-")),
        ("name", json!("X")),
        ("goal", json!("   ")),
        ("goal", json!("x".repeat(1001))),
        ("model", json!("remote")),
        ("api_key", json!("must-never-be-a-spec-field")),
        ("deepseek_api_key", json!("must-never-be-a-spec-field")),
        ("template", json!("unknown")),
        ("max_rounds", json!(0)),
        ("max_attempts", json!(6)),
        ("timeout_seconds", json!(301)),
        ("timeout_seconds", json!(true)),
        ("extra", json!(false)),
    ] {
        let mut spec = example();
        spec[field] = val;
        repo.spec(&spec);
        let res = result(repo.cmd("plan").output().unwrap(), false);
        assert_eq!(res["code"], "SPEC_INVALID");
        assert_eq!(res["pointer"], format!("/{field}"));
    }
    assert!(!repo.root().join("agents").exists());
}

#[test]
fn refuses_symlinks_and_restricted_roots() {
    let repo = Repo::new();
    let other = Repo::new();
    let plan = repo.plan();
    let denied = result(
        repo.cmd("plan")
            .env("AI_INFRA_ROOT", other.root())
            .env("AI_INFRA_RESTRICT_ROOT", "1")
            .output()
            .unwrap(),
        false,
    );
    assert_eq!(denied["code"], "OUTSIDE_ROOT");
    symlink(other.root(), repo.root().join("agents")).unwrap();
    assert_eq!(
        result(repo.create(&plan).output().unwrap(), false)["code"],
        "TARGET_CONFLICT"
    );
    assert!(!other.root().join("support-reply").exists());
    let plan = other.plan();
    fs::create_dir_all(other.target()).unwrap();
    assert_eq!(
        result(other.create(&plan).output().unwrap(), false)["code"],
        "TARGET_CONFLICT"
    );
}

#[test]
fn check_does_not_follow_links_inside_an_existing_project() {
    let repo = Repo::new();
    let plan = repo.plan();
    result(repo.create(&plan).output().unwrap(), true);
    let agent = repo.target().join("agent");
    fs::rename(&agent, repo.root().join("real")).unwrap();
    symlink(repo.root().join("real"), agent).unwrap();
    let checked = result(repo.cmd("check").output().unwrap(), false);
    assert!(
        checked["issues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|issue| issue["path"] == "agent/graph.py")
    );
    assert_eq!(
        result(repo.create(&plan).output().unwrap(), false)["code"],
        "TARGET_CONFLICT"
    );
}

#[test]
fn stdio_handshake_errors_and_negotiated_root() {
    let repo = Repo::new();
    let mut server = builder()
        .arg("mcp")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = server.stdin.take().unwrap();
    let plan = |id, args: Value| {
        json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
        "params":{"name":"langgraph_plan","arguments":args}})
    };
    for msg in [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{"roots":{}}}}),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        plan(3, json!({"project":"./.","spec":example()})),
        json!({"jsonrpc":"2.0","id":"langgraph-roots-1","result":{"roots":[{"uri":format!("file://{}",repo.root().display())}]}}),
        plan(4, json!({"spec":example()})),
        plan(5, json!({"spec":example(),"unused":true})),
        json!({"jsonrpc":"2.0","id":6,"method":"ping"}),
    ] {
        writeln!(input, "{msg}").unwrap();
    }
    drop(input);
    let out = server.wait_with_output().unwrap();
    assert!(out.status.success());
    let lines: Vec<Value> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines[0]["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(lines[1]["method"], "roots/list");
    let tools = lines[2]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 6);
    assert_eq!(tools[1]["annotations"]["idempotentHint"], true);
    assert_eq!(lines[3]["result"]["isError"], true);
    assert_eq!(
        lines[3]["result"]["structuredContent"]["code"],
        "ROOT_REQUIRED"
    );
    assert_eq!(lines[4]["result"]["structuredContent"], repo.plan());
    assert_eq!(lines[5]["result"]["isError"], true);
    assert_eq!(lines[6]["result"], json!({}));
}

#[test]
fn lab_examples_and_progress_are_offline_and_scoped_to_project() {
    let store = tempdir().unwrap();
    let first = Repo::new();
    let other = Repo::new();
    let call = |project: &Repo, request: Value, ok| {
        let mut child = builder()
            .args(["lab", "--project"])
            .arg(project.root())
            .env("XDG_STATE_HOME", store.path())
            .env("HOME", store.path())
            .env_remove("AI_INFRA_LAB_PYTHON")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{request}").unwrap();
        result(child.wait_with_output().unwrap(), ok)
    };
    let lesson = json!({"template":"tool-loop","action":"lesson"});
    let example = call(&first, lesson.clone(), true);
    assert_eq!(example["live"], false);
    assert_eq!(example["completed"], json!([]));
    assert_eq!(example["demo"]["normal"][1]["next"], json!(["tools"]));
    assert_eq!(
        example["source"]["agent/graph.py"],
        include_str!("../templates/tool-loop/agent/graph.py")
    );
    assert_eq!(fs::read_dir(store.path()).unwrap().count(), 0);
    let mark = json!({"template":"tool-loop","action":"complete","lesson":1});
    call(&first, mark.clone(), true);
    call(&first, mark, true);
    let team = call(
        &first,
        json!({"template":"review-team","action":"lesson"}),
        true,
    );
    assert_eq!(team["completed"], json!([1]));
    assert_eq!(
        team["demo"]["normal"][6]["interrupt"]["value"]["revision"],
        2
    );
    assert_eq!(call(&other, lesson, true)["completed"], json!([]));
    for input in [
        json!({"template":"../other","action":"lesson"}),
        json!({"template":"tool-loop","action":"complete","lesson":8}),
        json!({"template":"tool-loop","action":"start","thread":"t","question":"hours"}),
    ] {
        call(&first, input, false);
    }
    assert_eq!(fs::read_dir(first.root()).unwrap().count(), 1);
}
