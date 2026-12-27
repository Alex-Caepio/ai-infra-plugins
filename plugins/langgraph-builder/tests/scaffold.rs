use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

fn call(root: &Path, op: &str, spec: &Value, id: Option<&str>) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"));
    command
        .args([op, "--project"])
        .arg(root)
        .args(["--spec", "-", "--json"])
        .env_remove("AI_INFRA_ROOT")
        .env_remove("AI_INFRA_RESTRICT_ROOT");
    if let Some(id) = id {
        command.args(["--plan-id", id]);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(spec.to_string().as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}
fn success(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
fn code(output: Output, expected: &str) {
    assert!(!output.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stderr).unwrap()["code"],
        expected
    );
}

#[test]
fn plans_real_package_structure_and_creates_exact_reviewed_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    for kind in ["workflow", "parallel", "chain", "agent"] {
        let name = format!("sample-{kind}");
        let mut spec = json!({"name":name,"kind":kind,"provider":"deepseek","goal":"Answer \"quoted\" questions.\nUse {the tool} safely.","http":kind=="parallel"});
        if kind == "workflow" {
            spec["steps"] = json!([{"id":"intake","kind":"normalize"},{"id":"ref","kind":"lookup"},{"id":"reply","kind":"model"},{"id":"custom","kind":"passthrough"}]);
        }
        let plan = success(call(root, "project-plan", &spec, None));
        assert_eq!(plan["state"], "available");
        assert!(!root.join(&name).exists());
        assert_eq!(plan["package"], format!("app_sample_{kind}"));
        let files = plan["files"].as_array().unwrap();
        assert!(files.iter().any(|f| f["path"] == "pyproject.toml"));
        assert!(files.iter().any(|f| f["path"] == "requirements.txt"));
        assert!(
            files
                .iter()
                .any(|f| f["path"] == "tests/test_application.py"
                    && f["content"].as_str().unwrap().contains("APP_PROVIDER"))
        );
        assert!(
            plan["dependencies"]
                .as_array()
                .unwrap()
                .contains(&json!("langchain-deepseek==1.2.1"))
        );
        let graphs = plan["analysis"]["graphs"].as_array().unwrap();
        assert!(graphs.iter().any(|g| g["kind"]
            == match kind {
                "chain" => "RunnableSequence",
                "agent" => "LangChain agent",
                _ => "StateGraph",
            }));
        if kind == "workflow" {
            let graph = graphs.iter().find(|g| g["kind"] == "StateGraph").unwrap();
            assert_eq!(
                graph["nodes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|n| n["id"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                vec!["intake", "ref", "reply", "custom"]
            );
            assert!(
                graph["nodes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|n| n["id"] == "custom" && n["callback"]["label"] == "custom_custom")
            );
            assert!(
                graph["edges"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["source"] == "ref" && e["target"] == "reply")
            );
        }
        let id = plan["plan_id"].as_str().unwrap();
        let mut changed = spec.clone();
        changed["goal"] = json!("Another goal");
        code(
            call(root, "project-create", &changed, Some(id)),
            "STALE_PLAN",
        );
        assert!(!root.join(&name).exists());
        let created = success(call(root, "project-create", &spec, Some(id)));
        assert_eq!(created["outcome"], "created");
        for file in files {
            assert_eq!(
                fs::read_to_string(root.join(&name).join(file["path"].as_str().unwrap())).unwrap(),
                file["content"].as_str().unwrap()
            );
        }
        assert_eq!(
            success(call(root, "project-create", &spec, Some(id)))["outcome"],
            "already_created"
        );
        fs::write(root.join(&name).join("README.md"), "User content").unwrap();
        code(
            call(root, "project-create", &spec, Some(id)),
            "TARGET_CONFLICT",
        );
        assert_eq!(
            fs::read_to_string(root.join(&name).join("README.md")).unwrap(),
            "User content"
        );
    }
}

#[test]
fn rejects_unsafe_plans_and_publishes_only_one_complete_tree() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let other = tempfile::tempdir().unwrap();
    let mut spec =
        json!({"name":"parallel-create","kind":"workflow","provider":"fake","goal":"test"});
    let plan = success(call(root, "project-plan", &spec, None));
    let id = plan["plan_id"].as_str().unwrap();
    std::os::unix::fs::symlink(other.path(), root.join("parallel-create")).unwrap();
    code(
        call(root, "project-create", &spec, Some(id)),
        "TARGET_CONFLICT",
    );
    assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    fs::remove_file(root.join("parallel-create")).unwrap();
    std::thread::scope(|scope| {
        let first = scope.spawn(|| success(call(root, "project-create", &spec, Some(id))));
        let second = scope.spawn(|| success(call(root, "project-create", &spec, Some(id))));
        let result = [first.join().unwrap(), second.join().unwrap()];
        assert_eq!(
            result.iter().filter(|r| r["outcome"] == "created").count(),
            1
        );
        assert!(
            result
                .iter()
                .all(|r| r["outcome"] == "created" || r["outcome"] == "already_created")
        );
    });
    let paths = plan["files"].as_array().unwrap();
    for file in paths {
        assert_eq!(
            fs::read_to_string(
                root.join("parallel-create")
                    .join(file["path"].as_str().unwrap())
            )
            .unwrap(),
            file["content"].as_str().unwrap()
        );
    }
    spec["name"] = json!("../escaped");
    code(call(root, "project-plan", &spec, None), "SPEC_INVALID");
    spec["name"] = json!("invalid-block");
    spec["steps"] = json!([{"id":"text","kind":"model"}]);
    code(call(root, "project-plan", &spec, None), "APPLICATION_SPEC");
    assert!(!root.join("invalid-block").exists());
    spec["steps"] = json!([{"id":"a","kind":"normalize"},{"id":"a","kind":"model"}]);
    code(call(root, "project-plan", &spec, None), "APPLICATION_SPEC");
}
