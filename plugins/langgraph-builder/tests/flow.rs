use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use tempfile::tempdir;

fn sample() -> Value {
    serde_json::from_str(include_str!("../support.flow.json")).unwrap()
}

fn run(root: &Path, args: &[&str], input: &str, success: bool) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
        .args(args)
        .current_dir(root)
        .env("AI_INFRA_ROOT", root)
        .env("AI_INFRA_RESTRICT_ROOT", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // Rejected requests may close stdin as soon as the CLI checks the flags
    // and manifest, before the parent finishes writing a prospective edit.
    if let Err(e) = child.stdin.take().unwrap().write_all(input.as_bytes()) {
        assert!(
            !success && e.kind() == std::io::ErrorKind::BrokenPipe,
            "{e}"
        );
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.success(), success, "{args:?} {output:?}");
    serde_json::from_slice(if success {
        &output.stdout
    } else {
        &output.stderr
    })
    .unwrap()
}

fn plan(root: &Path, doc: &Value, success: bool) -> Value {
    run(
        root,
        &["plan", "--spec", "-", "--json"],
        &doc.to_string(),
        success,
    )
}

fn create(root: &Path, doc: &Value, plan: &Value, success: bool) -> Value {
    run(
        root,
        &[
            "create",
            "--spec",
            "-",
            "--plan-id",
            plan["plan_id"].as_str().unwrap(),
        ],
        &doc.to_string(),
        success,
    )
}

fn check(root: &Path, success: bool) -> Value {
    run(root, &["check", "--name", "support-bot"], "", success)
}

fn code(root: &Path, draft: Option<&Value>, file: Option<&str>, success: bool) -> Value {
    let mut args = vec!["flow-code", "--json"];
    let input = match draft {
        Some(doc) => {
            args.extend(["--spec", "-"]);
            doc.to_string()
        }
        None => {
            args.extend(["--name", "support-bot"]);
            String::new()
        }
    };
    if let Some(file) = file {
        args.extend(["--file", file]);
    }
    run(root, &args, &input, success)
}

fn revision(text: &str) -> String {
    use std::fmt::Write;
    let mut hex = String::new();
    for b in Sha256::digest(text) {
        write!(&mut hex, "{b:02x}").unwrap();
    }
    hex
}

fn save(root: &Path, file: &str, expected: &str, text: &str, success: bool) -> Value {
    run(
        root,
        &[
            "flow-save",
            "--name",
            "support-bot",
            "--file",
            file,
            "--revision",
            expected,
            "--bytes",
            &text.len().to_string(),
            "--json",
        ],
        text,
        success,
    )
}

fn add(doc: &mut Value, id: &str, kind: &str, config: Value) {
    doc["nodes"].as_array_mut().unwrap().push(json!({
        "id":id, "kind":kind, "label":id, "config":config
    }));
    doc["layout"][id] = json!({"x":-4.5, "y":35});
}

fn connect(doc: &mut Value, from: &str, out: &str, to: &str) {
    doc["edges"].as_array_mut().unwrap().push(json!({
        "from":from,"out":out,"to":to,"in":if matches!(out,"model"|"tool"){out}else{"flow"}
    }));
}

fn branches() -> Value {
    let mut doc = sample();
    add(
        &mut doc,
        "classify",
        "condition",
        json!({"field":"question","operator":"contains","value":"возврат"}),
    );
    add(
        &mut doc,
        "format",
        "prompt",
        json!({"template":"Ответь на {question}"}),
    );
    add(
        &mut doc,
        "judge",
        "approval",
        json!({"prompt":"Отправить?"}),
    );
    doc["edges"][0]["to"] = json!("classify");
    doc["edges"][1]["to"] = json!("judge");
    connect(&mut doc, "classify", "yes", "format");
    connect(&mut doc, "classify", "no", "agent");
    connect(&mut doc, "format", "next", "agent");
    connect(&mut doc, "judge", "approve", "end");
    connect(&mut doc, "judge", "reject", "end");
    doc
}

// Unequal paths. Only the longer path calls a model, yet both always run.
fn parallel_paths() -> Value {
    let mut doc = sample();
    add(
        &mut doc,
        "split",
        "fork",
        json!({"branches":["right","left"]}),
    );
    add(
        &mut doc,
        "caption",
        "prompt",
        json!({"template":"Title: {text}"}),
    );
    add(&mut doc, "copy", "prompt", json!({"template":"{text}"}));
    add(&mut doc, "collect", "join", json!({"merge":"join"}));
    doc["edges"][0]["to"] = json!("split");
    doc["edges"][1]["to"] = json!("collect");
    connect(&mut doc, "split", "left", "caption");
    connect(&mut doc, "caption", "next", "agent");
    connect(&mut doc, "split", "right", "copy");
    connect(&mut doc, "copy", "next", "collect");
    connect(&mut doc, "collect", "next", "end");
    doc
}

fn redirect(doc: &mut Value, from: &str, port: &str, to: &str) {
    let edge = doc["edges"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["from"] == from && e["out"] == port)
        .unwrap();
    edge["to"] = json!(to);
}

fn nested_paths() -> Value {
    let mut doc = parallel_paths();
    add(&mut doc, "inner", "fork", json!({"branches":["b","a"]}));
    add(&mut doc, "extra", "prompt", json!({"template":"{text}!"}));
    add(&mut doc, "gather", "join", json!({"merge":"last"}));
    redirect(&mut doc, "split", "right", "inner");
    connect(&mut doc, "inner", "b", "copy");
    connect(&mut doc, "inner", "a", "extra");
    redirect(&mut doc, "copy", "next", "gather");
    connect(&mut doc, "extra", "next", "gather");
    connect(&mut doc, "gather", "next", "collect");
    doc
}

fn add_decision(doc: &mut Value, after: &str, yes: &str, no: &str) {
    add(
        doc,
        "decide",
        "condition",
        json!({"field":"text","operator":"contains","value":"ok"}),
    );
    redirect(doc, after, "next", "decide");
    connect(doc, "decide", "yes", yes);
    connect(doc, "decide", "no", no);
}

#[test]
fn cli_plan_stdin_and_mcp_share_the_flow_contract() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = branches();
    fs::write(root.join("draft.json"), doc.to_string()).unwrap();
    let preview = plan(root, &doc, true);
    assert_eq!(
        preview,
        run(root, &["plan", "--spec", "draft.json"], "", true)
    );
    assert_eq!(preview["providers"], json!(["deepseek"]));
    assert_eq!(
        preview["limits"]["agents"],
        json!([{"id":"agent","max_rounds":3}])
    );
    assert!(
        preview["diagram"]
            .as_str()
            .unwrap()
            .contains("node_judge -->|reject| node_end")
    );
    assert!(
        preview["diagram"]
            .as_str()
            .unwrap()
            .contains("node_model -.->|model| node_agent")
    );

    let request = |method, params: Value| {
        let msg = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
        run(root, &["mcp"], &msg.to_string(), true)["result"].clone()
    };
    let list = request("tools/list", json!({}));
    for index in 0..2 {
        let schema = &list["tools"][index]["inputSchema"];
        assert!(schema["$defs"]["node"].is_object());
        assert_eq!(
            schema["properties"]["spec"]["oneOf"][0]["properties"]["spec_version"]["const"],
            1
        );
        assert_eq!(
            schema["properties"]["spec"]["oneOf"][1]["properties"]["flow_version"]["const"],
            1
        );
    }
    let mcp = request(
        "tools/call",
        json!({"name":"langgraph_plan","arguments":{"spec":doc}}),
    );
    assert_eq!(mcp["structuredContent"], preview);
    assert!(!root.join("agents").exists());
    let created = request(
        "tools/call",
        json!({"name":"langgraph_create","arguments":{"spec":doc,"plan_id":preview["plan_id"]}}),
    );
    assert_eq!(created["structuredContent"]["outcome"], "created");
    let hidden = request(
        "tools/call",
        json!({"name":"langgraph_flow-code","arguments":{"name":"support-bot","file":"agent/graph.py"}}),
    );
    assert_eq!(hidden["isError"], true);
    let save = request(
        "tools/call",
        json!({"name":"langgraph_flow-save","arguments":{}}),
    );
    assert_eq!(save["isError"], true);
    assert_eq!(check(root, true)["changed_files"], json!([]));
    let payload = format!("{} ", " ".repeat(1024 * 1024));
    let error = run(root, &["plan", "--spec", "-"], &payload, false);
    assert_eq!(error["code"], "INVALID_ARGUMENT");
}

#[test]
fn project_revision_tracks_only_reviewed_runtime_files_and_rejects_mismatches() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    let inspect = |source: &Value, success| {
        run(
            root,
            &["flow-project", "--json"],
            &source.to_string(),
            success,
        )
    };
    assert_eq!(inspect(&doc, true), json!({"available":false}));
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let project = inspect(&doc, true);
    assert_eq!(project["available"], true);
    assert_eq!(project["changed_files"], json!([]));
    assert_eq!(project["revision"].as_str().unwrap().len(), 64);
    doc["nodes"][1]["label"] = json!("Renamed");
    doc["layout"]["agent"]["x"] = json!(17);
    for path in [
        "README.md",
        "agent/api.py",
        "agent/extra.py",
        "agent/__main__.py",
    ] {
        fs::write(dir.join(path), "out of scope").unwrap();
    }
    assert_eq!(inspect(&doc, true), project);

    let tools = dir.join("agent/tools.py");
    fs::write(&tools, "print('private code')").unwrap();
    let edited = inspect(&doc, true);
    assert_ne!(edited["revision"], project["revision"]);
    assert_eq!(edited["changed_files"], json!(["agent/tools.py"]));
    assert!(!edited.to_string().contains("private code"));
    let config = dir.join("agent.json");
    let mut runtime: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    runtime["nodes"][0]["config"]["instructions"] = json!("Сохранённый текст");
    fs::write(&config, runtime.to_string()).unwrap();
    let prompt = inspect(&doc, true);
    assert_eq!(
        prompt["changed_files"],
        json!(["agent.json", "agent/tools.py"])
    );
    assert_ne!(prompt["revision"], edited["revision"]);
    let mut draft = doc.clone();
    draft["nodes"][1]["config"]["instructions"] = json!("Новый черновик");
    assert_eq!(inspect(&draft, false)["code"], "PROJECT_MISMATCH");
    for (field, value) in [
        ("/nodes/0/config/max_rounds", json!(5)),
        ("/nodes/0/config/instructions", json!("")),
        ("/nodes/2/config/model", json!("deepseek-v4-pro")),
        ("/nodes/0/id", json!("other")),
        ("/edges", json!([])),
        ("/timeout_seconds", json!(999)),
    ] {
        let mut bad = runtime.clone();
        *bad.pointer_mut(field).unwrap() = value;
        fs::write(&config, bad.to_string()).unwrap();
        assert_eq!(inspect(&doc, false)["code"], "PROJECT_MISMATCH");
    }
    fs::write(&config, runtime.to_string()).unwrap();
    fs::hard_link(&tools, root.join("copy")).unwrap();
    assert_eq!(inspect(&doc, false)["code"], "FILE_UNAVAILABLE");
    fs::remove_file(&tools).unwrap();
    std::os::unix::fs::symlink(root.join("copy"), &tools).unwrap();
    assert_eq!(inspect(&doc, false)["code"], "FILE_UNAVAILABLE");
}

#[test]
fn code_preview_is_the_exact_plan_and_project_view_reads_local_edits() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = branches();
    let plan = plan(root, &doc, true);
    let preview = code(root, Some(&doc), None, true);
    for key in ["files", "plan_id", "target"] {
        assert_eq!(preview[key], plan[key]);
    }
    assert_eq!(code(root, None, None, false)["code"], "TARGET_MISSING");
    let graph = "agent/graph.py";
    let original = code(root, Some(&doc), Some(graph), true);
    assert!(!root.join("agents").exists());
    create(root, &doc, &plan, true);
    let target = root.join("agents/support-bot");
    fs::write(target.join(".env"), "private").unwrap();
    assert_eq!(code(root, None, None, true), preview);
    for path in preview["files"].as_array().unwrap() {
        let file = path.as_str().unwrap();
        let content = fs::read_to_string(target.join(file)).unwrap();
        let mut expected = json!({"path":file,"content":content,"changed":false});
        assert_eq!(code(root, Some(&doc), Some(file), true), expected);
        expected["revision"] = json!(revision(&content));
        assert_eq!(code(root, None, Some(file), true), expected);
    }
    let edit = "# Новая строка\r\nraise RuntimeError('never execute')\n";
    fs::write(target.join(graph), edit).unwrap();
    assert_eq!(
        code(root, None, Some(graph), true),
        json!({"path":graph,"content":edit,"changed":true,"revision":revision(edit)})
    );
    assert_eq!(code(root, Some(&doc), Some(graph), true), original);
    assert_eq!(fs::read_to_string(target.join(graph)).unwrap(), edit);
}

#[test]
fn editor_saves_exact_text_and_reverts_without_changing_the_generation_baseline() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    let preview = plan(root, &doc, true);
    create(root, &doc, &preview, true);
    let target = root.join("agents/support-bot");
    let manifest = target.join(".langgraph-builder.json");
    let original_manifest = fs::read(&manifest).unwrap();
    let file = "agent/graph.py";
    let path = target.join(file);
    let original = fs::read_to_string(&path).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
    let initial_inode = fs::metadata(&path).unwrap().ino();
    let edit = "# Изменение 🦀\r\nraise Exception('never execute')";
    let result = save(root, file, &revision(&original), edit, true);
    assert_eq!(
        result,
        json!({"path":file,"revision":revision(edit),"changed":true})
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), edit);
    assert_ne!(fs::metadata(&path).unwrap().ino(), initial_inode);
    assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o750);
    assert_eq!(
        code(root, None, Some(file), true)["revision"],
        result["revision"]
    );
    assert_eq!(check(root, true)["changed_files"], json!([file]));
    assert_eq!(
        create(root, &doc, &preview, false)["code"],
        "TARGET_CONFLICT"
    );
    assert_eq!(fs::read(&manifest).unwrap(), original_manifest);
    assert_eq!(
        save(root, file, &revision(&original), "stale", false)["code"],
        "STALE_FILE"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), edit);
    let empty = save(root, file, &revision(edit), "", true);
    assert_eq!(empty["revision"], revision(""));
    assert_eq!(fs::read(&path).unwrap(), b"");
    assert_eq!(
        save(root, file, &revision(""), &original, true)["changed"],
        false
    );
    assert_eq!(check(root, true)["changed_files"], json!([]));
    assert_eq!(
        create(root, &doc, &preview, true)["outcome"],
        "already_created"
    );
    assert!(
        fs::read_dir(target.join("agent")).unwrap().all(|p| !p
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with('.'))
    );
}

#[test]
fn editor_keeps_disk_and_draft_separate_and_rejects_bad_input() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let target = root.join("agents/support-bot");
    let file = "agent.json";
    let previous = fs::read_to_string(target.join(file)).unwrap();
    let original = revision(&previous);
    let diagram = fs::read(target.join("source.flow.json")).unwrap();
    let invalid = save(root, file, &original, "{private", false);
    assert_eq!(invalid["code"], "INVALID_JSON");
    assert!(!invalid.to_string().contains("private"));
    let args = [
        "flow-save",
        "--name",
        "support-bot",
        "--file",
        file,
        "--revision",
        &original,
    ];
    let mut partial = args.to_vec();
    partial.extend(["--bytes", "4"]);
    assert_eq!(run(root, &partial, "{}", false)["code"], "FILE_UNAVAILABLE");
    let mut unexpected = args.to_vec();
    unexpected.extend(["--spec", "-"]);
    assert_eq!(
        run(root, &unexpected, "{}", false)["code"],
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        save(root, file, "bad", "{}", false)["code"],
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        save(root, file, &original, "a\0b", false)["code"],
        "FILE_UNAVAILABLE"
    );
    assert_eq!(
        save(root, file, &original, &"a".repeat(1536 * 1024 + 1), false)["code"],
        "FILE_UNAVAILABLE"
    );
    assert_eq!(fs::read_to_string(target.join(file)).unwrap(), previous);
    let reformatted = previous.trim();
    assert_eq!(
        run(root, &args, reformatted, true)["revision"],
        revision(reformatted)
    );
    assert_eq!(fs::read_to_string(target.join(file)).unwrap(), reformatted);
    assert_eq!(fs::read(target.join("source.flow.json")).unwrap(), diagram);
    assert_eq!(
        code(root, Some(&doc), Some(file), true)["content"],
        previous
    );
}

#[test]
fn two_concurrent_saves_based_on_one_revision_only_publish_one_edit() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let file = "tests/__init__.py";
    let path = root.join("agents/support-bot").join(file);
    let original = revision(&fs::read_to_string(&path).unwrap());
    let mut children: Vec<_> = ["first", "second"]
        .into_iter()
        .map(|text| {
            let mut child = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
                .args([
                    "flow-save",
                    "--name",
                    "support-bot",
                    "--file",
                    file,
                    "--revision",
                    &original,
                ])
                .env("AI_INFRA_ROOT", root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .as_mut()
                .unwrap()
                .write_all(text.as_bytes())
                .unwrap();
            (text, child)
        })
        .collect();
    for (_, child) in &mut children {
        drop(child.stdin.take());
    }
    let mut wins = 0;
    for (text, child) in children {
        let output = child.wait_with_output().unwrap();
        if output.status.success() {
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
            wins += 1;
        } else {
            assert_eq!(
                serde_json::from_slice::<Value>(&output.stderr).unwrap()["code"],
                "STALE_FILE"
            );
        }
    }
    assert_eq!(wins, 1);
}

#[test]
fn code_view_is_limited_to_regular_generated_text_files_in_a_visual_project() {
    use std::os::unix::fs::symlink;
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let target = root.join("agents/support-bot");
    let outside = root.join("private");
    fs::write(&outside, "private-data").unwrap();
    let manifest = ".langgraph-builder.json";
    let hash = revision(&fs::read_to_string(target.join(manifest)).unwrap());
    assert_eq!(
        save(root, manifest, &hash, "{}", false)["code"],
        "FILE_READ_ONLY"
    );
    let denied = |path| {
        let failure = code(root, None, Some(path), false);
        assert_eq!(failure["code"], "FILE_UNAVAILABLE");
        assert!(!failure.to_string().contains("private-data"));
        let failure = save(root, path, &revision("private-data"), "replacement", false);
        assert_eq!(failure["code"], "FILE_UNAVAILABLE");
        assert_eq!(fs::read_to_string(&outside).unwrap(), "private-data");
    };
    for path in [
        "../../private",
        ".env",
        "agent/../README.md",
        "agent/new.py",
    ] {
        denied(path);
        assert_eq!(
            code(root, Some(&doc), Some(path), false)["code"],
            "FILE_UNAVAILABLE"
        );
    }
    let file = "agent/nodes.py";
    let path = target.join(file);
    fs::remove_file(&path).unwrap();
    denied(file);
    assert!(!path.exists());
    symlink(&outside, &path).unwrap();
    denied(file);
    fs::remove_file(&path).unwrap();
    fs::hard_link(&outside, &path).unwrap();
    denied(file);
    fs::remove_file(&path).unwrap();
    fs::write(&path, "binary\0data").unwrap();
    denied(file);
    fs::write(&path, [0xff]).unwrap();
    denied(file);
    fs::write(&path, vec![b'x'; 1536 * 1024 + 1]).unwrap();
    denied(file);
    fs::write(target.join(".langgraph-builder.json"), "{}").unwrap();
    assert_eq!(code(root, None, None, false)["code"], "MANIFEST_INVALID");
    assert_eq!(
        save(root, file, &hash, "replacement", false)["code"],
        "MANIFEST_INVALID"
    );
}

#[test]
fn code_view_requires_a_flow_and_an_unambiguous_source() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut legacy: Value = serde_json::from_str(include_str!("../support-reply.json")).unwrap();
    legacy["name"] = json!("support-bot");
    create(root, &legacy, &plan(root, &legacy, true), true);
    assert_eq!(code(root, None, None, false)["code"], "MANIFEST_INVALID");
    assert_eq!(
        save(root, "README.md", &revision(""), "replacement", false)["code"],
        "MANIFEST_INVALID"
    );
    assert_eq!(
        code(root, Some(&legacy), None, false)["code"],
        "SPEC_INVALID"
    );
    let result = run(
        root,
        &["flow-code", "--name", "support-bot", "--spec", "-"],
        &sample().to_string(),
        false,
    );
    assert_eq!(result["code"], "INVALID_ARGUMENT");
    assert_eq!(
        run(root, &["flow-code", "--name", ".."], "", false)["code"],
        "SPEC_INVALID"
    );
}

#[test]
fn source_and_runtime_are_distinct_and_both_bound_to_the_plan() {
    let first = tempdir().unwrap();
    let second = tempdir().unwrap();
    let mut doc = sample();
    doc["nodes"][1]["config"]["instructions"] = json!("'\n__AGENT_NAME__\n$(echo user-input)");
    let preview = plan(first.path(), &doc, true);
    let mut moved = doc.clone();
    moved["layout"]["agent"]["x"] = json!(17);
    moved["nodes"][1]["label"] = json!("Помощник");
    moved["nodes"].as_array_mut().unwrap().reverse();
    moved["edges"].as_array_mut().unwrap().reverse();
    assert_ne!(
        plan(first.path(), &moved, true)["plan_id"],
        preview["plan_id"]
    );
    assert_eq!(
        create(first.path(), &moved, &preview, false)["code"],
        "STALE_PLAN"
    );
    assert_eq!(
        create(first.path(), &doc, &preview, true)["outcome"],
        "created"
    );
    assert_eq!(
        create(first.path(), &doc, &preview, true)["outcome"],
        "already_created"
    );
    create(
        second.path(),
        &moved,
        &plan(second.path(), &moved, true),
        true,
    );
    let target = first.path().join("agents/support-bot");
    let source = target.join("source.flow.json");
    let runtime = target.join("agent.json");
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&source).unwrap()).unwrap(),
        doc
    );
    let bytes = fs::read(&runtime).unwrap();
    assert_eq!(
        bytes,
        fs::read(second.path().join("agents/support-bot/agent.json")).unwrap()
    );
    let mut compiled: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(compiled["template"], "flow");
    assert_eq!(compiled["nodes"][0]["id"], "agent");
    assert!(compiled.get("layout").is_none());
    assert!(compiled["nodes"][0].get("label").is_none());
    for name in preview["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
    {
        if !matches!(name, "agent.json" | "source.flow.json") {
            assert!(
                !fs::read_to_string(target.join(name))
                    .unwrap()
                    .contains("user-input")
            );
        }
    }

    fs::write(&source, moved.to_string()).unwrap();
    assert_eq!(
        check(first.path(), true)["changed_files"],
        json!(["source.flow.json"])
    );
    assert_eq!(
        create(first.path(), &doc, &preview, false)["code"],
        "TARGET_CONFLICT"
    );
    compiled["nodes"][0]["config"]["max_rounds"] = json!(8);
    fs::write(&runtime, compiled.to_string()).unwrap();
    assert_eq!(
        check(first.path(), false)["issues"][0]["code"],
        "FLOW_MISMATCH"
    );
    fs::write(&source, "{}").unwrap();
    assert_eq!(
        check(first.path(), false)["issues"][0]["code"],
        "SPEC_INVALID"
    );
}

#[test]
fn joins_require_valid_state_on_every_path_and_complete_routes() {
    let repo = tempdir().unwrap();
    let invalid = |doc: &Value, reason: &str| {
        let failure = plan(repo.path(), doc, false);
        assert_eq!(failure["reason"], reason, "{failure}");
    };
    let mut doc = branches();
    doc["edges"][5]["to"] = json!("judge"); // Only the other path has a draft.
    invalid(&doc, "missing_text");
    doc["edges"][5]["to"] = json!("end");
    invalid(&doc, "missing_agent");
    doc["edges"][5]["to"] = json!("classify");
    // The other output still leads to an answer.
    let preview = plan(repo.path(), &doc, true);
    assert_eq!(preview["limits"]["max_iterations"], 10);
    assert!(
        preview["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w.as_str().unwrap().contains("max_iterations"))
    );
    let mut doc = branches();
    doc["edges"].as_array_mut().unwrap().pop();
    let failure = plan(repo.path(), &doc, false);
    assert_eq!(failure["reason"], "missing_output");
    assert_eq!(failure["node_id"], "judge");
    assert_eq!(failure["port"], "reject");
    let mut doc = branches();
    connect(&mut doc, "judge", "reject", "end");
    invalid(&doc, "extra_output");
    let mut doc = sample();
    add(&mut doc, "extra", "end", json!({}));
    invalid(&doc, "unreachable");
    let mut doc = sample();
    add(
        &mut doc,
        "another",
        "agent",
        json!({"instructions":"Translate","max_rounds":1}),
    );
    doc["edges"][1]["to"] = json!("another");
    connect(&mut doc, "another", "next", "end");
    invalid(&doc, "missing_model");
    connect(&mut doc, "model", "model", "another");
    connect(&mut doc, "tool", "tool", "another");
    assert_eq!(
        plan(repo.path(), &doc, true)["limits"]["agents"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    add(
        &mut doc,
        "other",
        "model",
        json!({"provider":"openai","model":"test-model"}),
    );
    invalid(&doc, "unused_resource");
    connect(&mut doc, "other", "model", "another");
    invalid(&doc, "extra_model");
    doc["edges"].as_array_mut().unwrap().remove(5);
    assert_eq!(
        plan(repo.path(), &doc, true)["providers"],
        json!(["deepseek", "openai"])
    );
    connect(&mut doc, "tool", "tool", "another");
    invalid(&doc, "duplicate_tool");
    assert!(!repo.path().join("agents").exists());
}

#[test]
fn parallel_groups_keep_declared_order_and_support_outer_feedback() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = parallel_paths();
    for merge in ["join", "first", "last"] {
        doc["nodes"][8]["config"]["merge"] = json!(merge);
        let preview = plan(root, &doc, true);
        assert!(
            preview["diagram"]
                .as_str()
                .unwrap()
                .contains("node_split -->|right| node_copy")
        );
        assert!(
            preview["warnings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|w| w.as_str().unwrap().contains("Every parallel branch runs"))
        );
        assert!(preview["limits"].get("max_iterations").is_none());
        let config = code(root, Some(&doc), Some("agent.json"), true);
        let runtime: Value = serde_json::from_str(config["content"].as_str().unwrap()).unwrap();
        let node = |id: &str| {
            runtime["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|n| n["id"] == id)
                .unwrap()
        };
        assert_eq!(
            node("split")["config"]["branches"],
            json!(["right", "left"])
        );
        assert_eq!(node("collect")["config"]["merge"], merge);
    }

    // Two groups in sequence. A router after the second can repeat the pair.
    doc["edges"][8]["to"] = json!("another");
    add(&mut doc, "another", "fork", json!({"branches":["a","b"]}));
    add(&mut doc, "gather", "join", json!({"merge":"first"}));
    for name in ["a", "b"] {
        add(&mut doc, name, "prompt", json!({"template":"{text}"}));
        connect(&mut doc, "another", name, name);
        connect(&mut doc, name, "next", "gather");
    }
    add(
        &mut doc,
        "route",
        "router",
        json!({"router":"choose","branches":["again","done"]}),
    );
    connect(&mut doc, "gather", "next", "route");
    connect(&mut doc, "route", "again", "split");
    connect(&mut doc, "route", "done", "end");
    assert_eq!(plan(root, &doc, true)["limits"]["max_iterations"], 10);
    doc["edges"].as_array_mut().unwrap().reverse();
    assert_eq!(plan(root, &doc, true)["limits"]["max_iterations"], 10);
}

#[test]
fn parallel_groups_reject_incomplete_intersecting_or_unpaired_branches() {
    let repo = tempdir().unwrap();
    let reject = |doc: &Value, reason: &str| {
        let failure = plan(repo.path(), doc, false);
        assert_eq!(failure["reason"], reason, "{failure}");
    };
    for (index, dst) in [
        (4, "collect"), // Empty path.
        (4, "copy"),    // Both branches enter the same first block.
        (5, "copy"),    // Cross-link before the barrier.
        (7, "end"),     // A branch bypasses the common barrier.
        (7, "copy"),    // A cycle with no exit cannot synchronize.
        (7, "split"),   // A branch runs the same fork again.
    ] {
        let mut doc = parallel_paths();
        doc["edges"][index]["to"] = json!(dst);
        reject(&doc, "invalid_parallel");
    }
    let mut doc = parallel_paths();
    doc["edges"][0]["to"] = json!("agent"); // Bypassing the fork leaves an unpaired join.
    reject(&doc, "invalid_join");
    doc["edges"][0]["to"] = json!("collect");
    reject(&doc, "invalid_join");
    let mut doc = parallel_paths();
    add(&mut doc, "extra", "join", json!({"merge":"join"}));
    connect(&mut doc, "extra", "next", "end");
    reject(&doc, "invalid_join");
    doc["edges"][7]["to"] = json!("extra");
    reject(&doc, "invalid_join");
    let mut doc = parallel_paths();
    doc["nodes"][7]["kind"] = json!("approval");
    doc["nodes"][7]["config"] = json!({"prompt":"Approve?"});
    doc["edges"][7]["out"] = json!("approve");
    connect(&mut doc, "copy", "reject", "end");
    reject(&doc, "invalid_parallel");
    let mut doc = parallel_paths();
    doc["edges"].as_array_mut().unwrap().remove(6);
    reject(&doc, "missing_output");
    let mut doc = parallel_paths();
    doc["nodes"][8]["config"]["merge"] = json!("fastest");
    reject(&doc, "invalid_config");
    for names in [
        json!(["left"]),
        json!(["left", "left"]),
        json!(["left", "model"]),
        json!(["left", "tool"]),
        json!(["left", "next"]),
        json!(["left", "exhausted"]),
        json!(["a", "b", "c", "d", "e", "f", "g", "h", "i"]),
    ] {
        doc["nodes"][8]["config"]["merge"] = json!("join");
        doc["nodes"][5]["config"]["branches"] = names;
        reject(&doc, "invalid_config");
    }
}

#[test]
fn parallel_nested_groups_can_span_an_entire_branch_in_port_order() {
    let repo = tempdir().unwrap();
    let mut doc = nested_paths();
    let graph = |doc: &Value| {
        let file = code(repo.path(), Some(doc), Some("agent/graph.py"), true);
        file["content"].as_str().unwrap().to_owned()
    };
    let original = graph(&doc);
    assert!(original.contains(r#"graph.add_edge(["copy", "extra"], "gather")"#));
    assert!(original.contains(r#"graph.add_edge(["gather", "agent"], "collect")"#));
    doc["edges"].as_array_mut().unwrap().reverse();
    doc["nodes"].as_array_mut().unwrap().reverse();
    assert_eq!(graph(&doc), original);
}

#[test]
fn parallel_loops_and_alternative_exits_do_not_wait_for_unselected_paths() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = nested_paths();
    add(
        &mut doc,
        "fallback",
        "prompt",
        json!({"template":"{text}?"}),
    );
    add_decision(&mut doc, "extra", "gather", "fallback");
    connect(&mut doc, "fallback", "next", "gather");
    add(
        &mut doc,
        "route",
        "router",
        json!({"router":"choose","branches":["again","done"]}),
    );
    redirect(&mut doc, "agent", "next", "route");
    connect(&mut doc, "route", "again", "caption");
    connect(&mut doc, "route", "done", "collect");
    let preview = plan(root, &doc, true);
    assert_eq!(preview["limits"]["max_iterations"], 10);
    let file = code(root, Some(&doc), Some("agent/graph.py"), true);
    let graph = file["content"].as_str().unwrap();
    assert!(!graph.contains(r#"graph.add_edge([""#));
    assert!(graph.contains(r#"graph.add_edge("fallback", "gather")"#));
    assert!(graph.contains(r#"graph.add_edge("gather", "collect")"#));
    assert!(graph.contains(
        r#"graph.add_conditional_edges("agent", choose, {"again": "caption", "done": "collect"})"#
    ));
    assert!(graph.contains(r#"graph.add_conditional_edges("decide", _builtin_route, {"yes": "gather", "no": "fallback"})"#));
    create(root, &doc, &preview, true);
    assert_eq!(sync(root, json!({}), true)["spec"], doc);
}

#[test]
fn parallel_nested_groups_check_possible_paths_without_an_action() {
    let repo = tempdir().unwrap();
    let mut doc = nested_paths();
    // Both branches can now reach the join using only prompts and decisions.
    add_decision(&mut doc, "caption", "agent", "collect");
    assert_eq!(plan(repo.path(), &doc, false)["reason"], "missing_agent");
    // An action on a mandatory inner branch covers the entire group.
    let extra = doc["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == "extra")
        .unwrap();
    extra["kind"] = json!("python");
    extra["config"] = json!({"action":"prepare"});
    plan(repo.path(), &doc, true);
    redirect(&mut doc, "decide", "no", "caption");
    plan(repo.path(), &doc, true);
}

#[test]
fn revision_edges_round_trip_without_changing_existing_approvals() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = branches();
    let preview = plan(root, &doc, true);
    create(root, &doc, &preview, true);
    let graph = || fs::read_to_string(root.join("agents/support-bot/agent/graph.py")).unwrap();
    let original = graph();
    let initial = sync(root, json!({}), true);
    connect(&mut doc, "judge", "revise", "agent");
    let result = sync(
        root,
        update(&initial, "source.flow.json", &doc.to_string()),
        true,
    );
    let modified = original.replace(
        r#"{"approve": END, "reject": END}"#,
        r#"{"approve": END, "reject": END, "revise": "agent"}"#,
    );
    assert_ne!(modified, original);
    assert_eq!(graph(), modified);
    let removed = sync(root, update(&result, "agent/graph.py", &original), true);
    assert!(
        removed["spec"]["edges"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["out"] != "revise")
    );
    let revised = sync(root, update(&removed, "agent/graph.py", &modified), true);
    assert!(
        revised["spec"]["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["from"] == "judge" && e["out"] == "revise" && e["to"] == "agent")
    );
    let back = sync(
        root,
        update(&revised, "source.flow.json", &branches().to_string()),
        true,
    );
    assert_eq!(back["spec"], branches());
    assert_eq!(graph(), original);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn revisions_stay_within_their_lane_and_can_reach_the_original_review() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = nested_paths();
    add(
        &mut doc,
        "review",
        "approval",
        json!({"prompt":"Подтвердить?"}),
    );
    add(&mut doc, "fix", "python", json!({"action":"redraft"}));
    redirect(&mut doc, "copy", "next", "fix");
    connect(&mut doc, "fix", "next", "review");
    connect(&mut doc, "review", "approve", "gather");
    connect(&mut doc, "review", "reject", "gather");
    connect(&mut doc, "review", "revise", "fix");
    let preview = plan(root, &doc, true);
    create(root, &doc, &preview, true);
    let original = fs::read_to_string(root.join("agents/support-bot/agent/graph.py")).unwrap();
    assert!(original.contains(r#"{"approve": "gather", "reject": "gather", "revise": "fix"}"#));
    doc["state_access"] =
        json!({"fix":{"reads":["text","question"], "writes":["text"], "inferred":true}});
    assert_eq!(sync(root, json!({}), true)["spec"], doc);
    for target in ["gather", "copy", "review", "end", "inner"] {
        redirect(&mut doc, "review", "revise", target);
        assert_eq!(plan(root, &doc, false)["reason"], "invalid_revision");
    }
    redirect(&mut doc, "review", "revise", "agent");
    assert_eq!(plan(root, &doc, false)["reason"], "invalid_parallel");
    let mut plain = branches();
    add(&mut plain, "skip", "python", json!({"action":"skip"}));
    connect(&mut plain, "judge", "revise", "skip");
    connect(&mut plain, "skip", "next", "end");
    assert_eq!(plan(root, &plain, false)["reason"], "invalid_revision");
    redirect(&mut plain, "skip", "next", "judge");
    plan(root, &plain, true);
}

#[test]
fn nested_approval_prompts_and_local_loops_sync_in_both_directions() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = nested_paths();
    let prompt = "Подтвердить \"текст\"?\n__AGENT_NAME__ \\ \u{2028} def _builtin_route(";
    add(&mut doc, "review", "approval", json!({"prompt":prompt}));
    add_decision(&mut doc, "copy", "review", "gather");
    connect(&mut doc, "review", "approve", "gather");
    connect(&mut doc, "review", "reject", "copy");
    add(
        &mut doc,
        "publish",
        "approval",
        json!({"prompt":"Публикуем?"}),
    );
    redirect(&mut doc, "agent", "next", "publish");
    for port in ["approve", "reject"] {
        connect(&mut doc, "publish", port, "collect");
    }

    let preview = plan(root, &doc, true);
    assert_eq!(preview["limits"]["max_iterations"], 10);
    create(root, &doc, &preview, true);
    let dir = root.join("agents/support-bot");
    let script = || fs::read_to_string(dir.join("agent/graph.py")).unwrap();
    let original = script();
    assert!(original.contains(
        r#"approval="Подтвердить \"текст\"?\n__AGENT_NAME__ \\ \u2028 def _builtin_route(""#
    ));
    assert!(original.contains(r#"graph.add_conditional_edges("review", _builtin_route, {"approve": "gather", "reject": "copy"})"#));
    assert!(original.contains(r#"graph.add_conditional_edges("publish", _builtin_route, {"approve": "collect", "reject": "collect"})"#));
    let initial = sync(root, json!({}), true);
    assert_eq!(initial["spec"], doc);
    assert!(initial.get("conflict").is_none());
    let python = original.replace("Публикуем?", "Опубликовать результат?");
    let saved = sync(root, update(&initial, "agent/graph.py", &python), true);
    let mut drawing = saved["spec"].clone();
    let publish = drawing["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == "publish")
        .unwrap();
    assert_eq!(publish["config"]["prompt"], "Опубликовать результат?");
    publish["config"]["prompt"] = json!("Подтвердить?");
    redirect(&mut drawing, "review", "reject", "gather");
    let synced = sync(
        root,
        update(&saved, "source.flow.json", &drawing.to_string()),
        true,
    );
    assert_eq!(synced["spec"], drawing);
    assert_eq!(
        script(),
        original
            .replace("Публикуем?", "Подтвердить?")
            .replace(r#""reject": "copy""#, r#""reject": "gather""#)
    );
    assert_eq!(check(root, true)["issues"], json!([]));

    // Neither outcome may skip an enclosing barrier or jump to a sibling.
    for target in ["collect", "extra", "end"] {
        redirect(&mut drawing, "review", "reject", target);
        assert_eq!(plan(root, &drawing, false)["code"], "SPEC_INVALID");
    }
}

#[test]
fn parallel_nested_groups_reject_crossings_and_traps() {
    let repo = tempdir().unwrap();
    for (from, port, to, reason) in [
        ("extra", "next", "copy", "invalid_parallel"),
        ("copy", "next", "agent", "invalid_parallel"),
        ("copy", "next", "collect", "invalid_join"),
        ("gather", "next", "copy", "invalid_parallel"),
        ("gather", "next", "gather", "invalid_join"),
        ("gather", "next", "end", "invalid_parallel"),
        ("inner", "a", "gather", "invalid_parallel"),
        ("caption", "next", "inner", "invalid_parallel"),
    ] {
        let mut doc = nested_paths();
        redirect(&mut doc, from, port, to);
        let failure = plan(repo.path(), &doc, false);
        assert_eq!(
            failure["reason"], reason,
            "{from}.{port} -> {to}: {failure}"
        );
    }
    let mut doc = nested_paths();
    add(&mut doc, "trap", "prompt", json!({"template":"{text}"}));
    add_decision(&mut doc, "copy", "gather", "trap");
    connect(&mut doc, "trap", "next", "trap");
    assert_eq!(plan(repo.path(), &doc, false)["reason"], "cycle");
}

#[test]
fn parallel_prompts_still_require_a_python_step_or_an_agent() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = json!({
        "flow_version":1,"name":"support-bot","layout":{},"nodes":[],"edges":[]
    });
    add(&mut doc, "start", "start", json!({}));
    add(
        &mut doc,
        "split",
        "fork",
        json!({"branches":["a","b","c","d","e","f","g","h"]}),
    );
    add(&mut doc, "collect", "join", json!({"merge":"last"}));
    add(&mut doc, "end", "end", json!({}));
    connect(&mut doc, "start", "next", "split");
    connect(&mut doc, "collect", "next", "end");
    for name in ["a", "b", "c", "d", "e", "f", "g", "h"] {
        add(&mut doc, name, "prompt", json!({"template":"{question}"}));
        connect(&mut doc, "split", name, name);
        connect(&mut doc, name, "next", "collect");
    }
    assert_eq!(plan(root, &doc, false)["reason"], "missing_agent");
    doc["nodes"][4]["kind"] = json!("python");
    doc["nodes"][4]["config"] = json!({"action":"prepare"});
    assert_eq!(plan(root, &doc, true)["providers"], json!([]));
}

#[test]
fn feedback_requires_an_exit_reachability_and_valid_first_visit() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = branches();
    // Reachable trap on one side of the condition, exit on the other.
    doc["edges"][6]["to"] = json!("format");
    let trapped = plan(root, &doc, false);
    assert_eq!(trapped["reason"], "cycle");
    assert_eq!(trapped["node_id"], "format");
    // A disconnected cycle has incoming edges, but none from the start.
    doc["edges"][4]["to"] = json!("agent");
    assert_eq!(plan(root, &doc, false)["reason"], "unreachable");
    let mut doc = branches();
    doc["edges"][8]["to"] = json!("classify");
    assert_eq!(plan(root, &doc, true)["limits"]["max_iterations"], 10);
    // The return wire has text, the first visit does not.
    doc["nodes"][5]["config"]["field"] = json!("text");
    assert_eq!(plan(root, &doc, false)["reason"], "missing_text");
    let mut doc = sample();
    doc["edges"][1]["to"] = json!("agent");
    assert_eq!(plan(root, &doc, false)["reason"], "cycle");
}

#[test]
fn feedback_budget_is_optional_bounded_and_synced_with_both_json_documents() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = branches();
    doc["edges"][8]["to"] = json!("agent");
    for bad in [
        json!(0),
        json!(-1),
        json!(51),
        json!(1.5),
        json!(true),
        json!("5"),
        Value::Null,
    ] {
        doc["max_iterations"] = bad;
        let failure = plan(root, &doc, false);
        assert_eq!(failure["reason"], "invalid_max_iterations");
        assert_eq!(failure["pointer"], "/max_iterations");
    }
    doc["max_iterations"] = json!(50);
    let preview = plan(root, &doc, true);
    assert_eq!(preview["limits"]["max_iterations"], 50);
    create(root, &doc, &preview, true);
    let initial = sync(root, json!({}), true);
    let dir = root.join("agents/support-bot");
    let script = || fs::read_to_string(dir.join("agent/graph.py")).unwrap();
    assert!(script().contains("MAX_ITERATIONS = 50"));
    let mut runtime: Value =
        serde_json::from_slice(&fs::read(dir.join("agent.json")).unwrap()).unwrap();
    assert_eq!(runtime["max_iterations"], 50);
    runtime["max_iterations"] = json!(0);
    let error = sync(
        root,
        update(&initial, "agent.json", &runtime.to_string()),
        false,
    );
    assert_eq!(error["reason"], "invalid_max_iterations");
    runtime["max_iterations"] = json!(1);
    let one = sync(
        root,
        update(&initial, "agent.json", &runtime.to_string()),
        true,
    );
    assert_eq!(one["spec"]["max_iterations"], 1);
    assert!(script().contains("MAX_ITERATIONS = 1"));
    runtime.as_object_mut().unwrap().remove("max_iterations");
    let reset = sync(root, update(&one, "agent.json", &runtime.to_string()), true);
    assert!(reset["spec"].get("max_iterations").is_none());
    assert!(!script().contains("MAX_ITERATIONS ="));
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn reject_invalid_structure_config_and_ports_before_planning() {
    let repo = tempdir().unwrap();
    for (pointer, value) in [
        ("/name", json!("../out")),
        ("/flow_version", json!(2)),
        ("/nodes/1/id", json!("start")),
        ("/nodes/2/id", json!("end\n")),
        ("/nodes/2/label", json!(" ")),
        ("/nodes/1/config/max_rounds", json!(11)),
        ("/nodes/3/config/provider", json!("external")),
        ("/nodes/3/config/model", json!("invalid model")),
        ("/nodes/4/config/name", json!("external")),
        ("/nodes/5/config/field", json!("messages")),
        ("/nodes/5/config/operator", json!("exec")),
        ("/nodes/6/config/template", json!("{question.__class__}")),
        ("/nodes/7/config/prompt", json!("x".repeat(2001))),
        ("/layout/tool/x", json!(-100_001)),
        ("/edges/0/to", json!("missing")),
        ("/edges/0/out", json!("yes")),
        ("/edges/1/to", json!("tool")),
        ("/edges/2/in", json!("tool")),
    ] {
        let mut doc = branches();
        *doc.pointer_mut(pointer).unwrap() = value;
        let failure = plan(repo.path(), &doc, false);
        assert_eq!(failure["code"], "SPEC_INVALID", "{pointer}");
        assert!(failure["pointer"].is_string());
    }
    let mut doc = sample();
    doc["nodes"][3]["config"]["api_key"] = json!("not-for-export");
    let failure = plan(repo.path(), &doc, false);
    assert_eq!(failure["reason"], "invalid_config");
    assert!(!failure.to_string().contains("not-for-export"));
}

#[test]
fn compound_agents_share_port_rules_but_have_separate_inner_budgets() {
    for (kind, extra, invocations, invalid) in [
        (
            "loop",
            json!({"iterations":5,"until":"готово"}),
            5,
            json!({"iterations":6,"until":"x".repeat(129)}),
        ),
        (
            "parallel",
            json!({"second_instructions":"Проверьте расчёт","merge":"join"}),
            2,
            json!({"merge":"execute","second_instructions":" "}),
        ),
        (
            "subgraph",
            json!({"second_instructions":"Отредактируйте"}),
            2,
            json!({"second_instructions":"","merge":"first"}),
        ),
    ] {
        let repo = tempdir().unwrap();
        let mut doc = branches();
        let block = &mut doc["nodes"][1];
        block["kind"] = json!(kind);
        for (field, value) in extra.as_object().unwrap() {
            block["config"][field] = value.clone();
        }
        let preview = plan(repo.path(), &doc, true);
        assert_eq!(
            preview["limits"]["agents"][0],
            json!({
                "kind":kind,"id":"agent","max_rounds":3,"max_invocations":invocations,"max_total_rounds":invocations*3
            })
        );
        create(repo.path(), &doc, &preview, true);
        assert!(
            repo.path()
                .join("agents/support-bot/agent/groups.py")
                .is_file()
        );
        assert_eq!(check(repo.path(), true)["changed_files"], json!([]));
        for (field, value) in invalid.as_object().unwrap() {
            let mut bad = doc.clone();
            bad["nodes"][1]["config"][field] = value.clone();
            assert_eq!(plan(repo.path(), &bad, false)["reason"], "invalid_config");
        }
        let mut missing = doc.clone();
        missing["edges"].as_array_mut().unwrap().remove(2);
        assert_eq!(
            plan(repo.path(), &missing, false)["reason"],
            "missing_model"
        );
        doc["nodes"][1]["config"]["max_rounds"] = json!(11);
        assert_eq!(plan(repo.path(), &doc, false)["reason"], "invalid_config");
    }
}

fn sync(root: &Path, input: Value, success: bool) -> Value {
    run(
        root,
        &["flow-sync", "--name", "support-bot", "--json"],
        &input.to_string(),
        success,
    )
}

fn update(sync: &Value, path: &str, content: &str) -> Value {
    json!({"file":path,"content":content,"revision":sync["revision"],"file_revision":sync["revisions"][path]})
}

#[test]
fn sync_roundtrips_all_three_representations_and_preserves_manual_edits() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    assert_eq!(sync(root, json!({}), true), json!({"available":false}));
    assert!(!root.join("agents").exists());
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let graph = dir.join("agent/graph.py");
    let source = dir.join("source.flow.json");
    let config = dir.join("agent.json");
    let manifest = fs::read(dir.join(".langgraph-builder.json")).unwrap();
    let extra = "# ручное изменение\nraise RuntimeError('not executed')\n";
    fs::write(
        &graph,
        format!("{extra}{}", fs::read_to_string(&graph).unwrap()),
    )
    .unwrap();
    fs::write(dir.join("agent/tools.py"), extra).unwrap();
    let current = sync(root, json!({}), true);
    assert_eq!(current["spec"], doc);
    assert_eq!(current["graph_edges"], true);
    assert_eq!(
        current["changed_files"],
        json!(["agent/graph.py", "agent/tools.py"])
    );
    let mut branched = branches();
    branched["nodes"][1]["label"] = json!("Новое название");
    branched["layout"]["agent"] = json!({"x":12,"y":456});
    let next = sync(
        root,
        update(&current, "source.flow.json", &branched.to_string()),
        true,
    );
    assert_eq!(next["spec"], branched);
    assert_eq!(next["file_revision"], revision(&branched.to_string()));
    assert_eq!(next["changed"], true);
    assert_ne!(next["revision"], current["revision"]);
    assert_eq!(fs::read_to_string(&source).unwrap(), branched.to_string());
    let script = fs::read_to_string(&graph).unwrap();
    assert!(script.starts_with(extra) && script.contains("classify"));
    let mut runtime: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert_eq!(runtime["nodes"].as_array().unwrap().len(), 8);
    runtime["nodes"][0]["config"]["instructions"] = json!("Получено из agent.json");
    runtime["nodes"].as_array_mut().unwrap().reverse();
    let raw = format!("{runtime:#}\n\n");
    let from_json = sync(root, update(&next, "agent.json", &raw), true);
    assert_eq!(from_json["spec"]["layout"], branched["layout"]);
    assert_eq!(
        from_json["spec"]["nodes"][1]["label"],
        branched["nodes"][1]["label"]
    );
    assert_eq!(
        from_json["spec"]["nodes"][1]["config"]["instructions"],
        "Получено из agent.json"
    );
    assert_eq!(fs::read_to_string(&config).unwrap(), raw);
    assert_eq!(fs::read_to_string(&graph).unwrap(), script);
    assert_eq!(check(root, true)["issues"], json!([]));
    let inspect = |doc: &Value| run(root, &["flow-project"], &doc.to_string(), true);
    let previous = inspect(&from_json["spec"]);
    let mut moved = from_json["spec"].clone();
    moved["layout"]["start"]["x"] = json!(999);
    let after_move = sync(
        root,
        update(&from_json, "source.flow.json", &moved.to_string()),
        true,
    );
    assert_eq!(inspect(&moved), previous);
    assert_eq!(fs::read_to_string(&config).unwrap(), raw);
    assert_eq!(fs::read_to_string(&graph).unwrap(), script);
    let flipped = script
        .replace("\"yes\":", "\"tmp\":")
        .replace("\"no\":", "\"yes\":")
        .replace("\"tmp\":", "\"no\":");
    assert_ne!(flipped, script);
    let result = sync(root, update(&after_move, "agent/graph.py", &flipped), true);
    assert_eq!(fs::read_to_string(&graph).unwrap(), flipped);
    assert_eq!(
        fs::read_to_string(dir.join("agent/tools.py")).unwrap(),
        extra
    );
    assert_eq!(
        fs::read(dir.join(".langgraph-builder.json")).unwrap(),
        manifest
    );
    let expected = json!({"from":"classify", "out":"yes", "to":"agent", "in":"flow"});
    assert!(
        result["spec"]["edges"]
            .as_array()
            .unwrap()
            .contains(&expected)
    );
    let runtime: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    assert!(runtime["edges"].as_array().unwrap().contains(&expected));
    assert_ne!(inspect(&result["spec"])["revision"], previous["revision"]);
    assert_eq!(check(root, true)["issues"], json!([]));
    let reread = sync(root, json!({}), true);
    assert_eq!(reread["revision"], result["revision"]);
    assert_eq!(reread["spec"], result["spec"]);
    assert!(reread.get("sync_from").is_none() && reread.get("conflict").is_none());
}

#[test]
fn sync_stages_all_files_and_rejects_stale_invalid_or_unsafe_writes() {
    use std::os::unix::fs::PermissionsExt;
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let source = dir.join("source.flow.json");
    let config = dir.join("agent.json");
    let graph = dir.join("agent/graph.py");
    let script = fs::read_to_string(&graph).unwrap();
    let original = sync(root, json!({}), true);
    for (path, text, code) in [
        ("source.flow.json", "{", "INVALID_JSON"),
        ("source.flow.json", "{}", "SPEC_INVALID"),
        ("agent.json", "{}", "SPEC_INVALID"),
        ("agent/graph.py", "", "INVALID_GRAPH_CODE"),
        (
            "agent/graph.py",
            "# BEGIN LANGGRAPH BUILDER\nprivate",
            "INVALID_GRAPH_CODE",
        ),
        ("../agent.json", "{}", "INVALID_ARGUMENT"),
    ] {
        let mut req = update(&original, path, text);
        req.as_object_mut().unwrap().remove("file_revision");
        let failure = sync(root, req, false);
        assert_eq!(failure["code"], code);
        assert!(!failure.to_string().contains("private"));
    }
    let edit = update(&original, "source.flow.json", &branches().to_string());
    let mut wrong_file = edit.clone();
    wrong_file["file_revision"] = original["revisions"]["agent.json"].clone();
    assert_eq!(sync(root, wrong_file, false)["code"], "STALE_FILE");
    fs::set_permissions(&graph, fs::Permissions::from_mode(0o444)).unwrap();
    assert_eq!(sync(root, edit.clone(), false)["code"], "FILE_READ_ONLY");
    assert_eq!(sync(root, json!({}), true), original);
    fs::set_permissions(&graph, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(&graph, format!("# concurrent edit\n{script}")).unwrap();
    assert_eq!(sync(root, edit.clone(), false)["code"], "STALE_FILE");
    assert_eq!(fs::read_to_string(&source).unwrap(), doc.to_string());
    assert_eq!(
        revision(&fs::read_to_string(&config).unwrap()),
        original["revisions"]["agent.json"]
    );
    fs::hard_link(&config, root.join("alias")).unwrap();
    assert_eq!(sync(root, edit, false)["code"], "FILE_UNAVAILABLE");
    assert!(fs::read_dir(&dir).unwrap().all(|e| {
        let name = e.unwrap().file_name();
        let name = name.to_string_lossy();
        !name.starts_with(".tmp")
    }));
}

#[test]
fn sync_inspection_recovers_unambiguous_external_edits_without_writing() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let source = dir.join("source.flow.json");
    let config = dir.join("agent.json");
    let graph = dir.join("agent/graph.py");
    let original = fs::read_to_string(&config).unwrap();
    let mut runtime: Value = serde_json::from_str(&original).unwrap();
    runtime["nodes"][0]["config"]["max_rounds"] = json!(7);
    fs::write(&config, runtime.to_string()).unwrap();
    let disk = sync(root, json!({}), true);
    assert_eq!(disk["sync_from"], "agent.json");
    assert_eq!(disk["spec"]["nodes"][1]["config"]["max_rounds"], 7);
    assert_eq!(fs::read_to_string(&source).unwrap(), doc.to_string());
    let mut draft = doc.clone();
    draft["nodes"][1]["config"]["max_rounds"] = json!(8);
    fs::write(&source, draft.to_string()).unwrap();
    let conflict = sync(root, json!({}), true);
    assert_eq!(conflict["conflict"], true);
    assert_eq!(conflict["spec"], draft);
    assert_ne!(conflict["revision"], disk["revision"]);
    fs::write(&config, original).unwrap();
    let newer = sync(root, json!({}), true);
    assert_eq!(newer["sync_from"], "source.flow.json");
    fs::write(&source, "incorrect").unwrap();
    let broken = sync(root, json!({}), true);
    assert_eq!(broken["conflict"], true);
    assert_eq!(broken["spec"], Value::Null);
    let repaired = sync(
        root,
        update(&broken, "source.flow.json", &doc.to_string()),
        true,
    );
    assert_eq!(repaired["spec"], doc);
    let legacy = "# old project without graph markers\n";
    fs::write(&graph, legacy).unwrap();
    let old = sync(root, json!({}), true);
    assert_eq!(old["graph_edges"], false);
    sync(
        root,
        update(&old, "source.flow.json", &branches().to_string()),
        true,
    );
    assert_eq!(fs::read_to_string(&graph).unwrap(), legacy);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn sync_does_not_infer_a_winner_from_two_manually_changed_files() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = branches();
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let source = dir.join("source.flow.json");
    let config = dir.join("agent.json");
    let graph = dir.join("agent/graph.py");
    let original = fs::read_to_string(&config).unwrap();
    let mut next = doc.clone();
    next["nodes"][1]["config"]["max_rounds"] = json!(9);
    sync(
        root,
        update(
            &sync(root, json!({}), true),
            "source.flow.json",
            &next.to_string(),
        ),
        true,
    );
    // A manual reversion with different formatting must not be overwritten
    // because it happens to be semantically equivalent to generation.
    let reverted = original.trim();
    fs::write(&config, reverted).unwrap();
    let conflict = sync(root, json!({}), true);
    assert_eq!(conflict["conflict"], true);
    assert!(conflict.get("sync_from").is_none());
    assert_eq!(fs::read_to_string(&config).unwrap(), reverted);
    assert_eq!(fs::read_to_string(&source).unwrap(), next.to_string());

    // A single external edit to Python can be applied without choosing sides.
    fs::write(&source, doc.to_string()).unwrap();
    fs::write(&config, original).unwrap();
    let program = fs::read_to_string(&graph).unwrap();
    let reversed = program
        .replace("\"yes\":", "\"tmp\":")
        .replace("\"no\":", "\"yes\":")
        .replace("\"tmp\":", "\"no\":");
    fs::write(&graph, &reversed).unwrap();
    let single = sync(root, json!({}), true);
    assert_eq!(single["sync_from"], "agent/graph.py");
    assert_ne!(single["spec"]["edges"], doc["edges"]);
    assert_eq!(check(root, false)["issues"][0]["path"], "agent/graph.py");
    assert_eq!(
        run(root, &["flow-project"], &doc.to_string(), false)["code"],
        "PROJECT_MISMATCH"
    );
    // Another manual edit conflicts until the caller explicitly resolves it.
    fs::write(&source, next.to_string()).unwrap();
    let both = sync(root, json!({}), true);
    assert_eq!(both["conflict"], true);
    assert!(both.get("sync_from").is_none());
    assert_eq!(fs::read_to_string(&graph).unwrap(), reversed);
    sync(root, update(&both, "agent/graph.py", &reversed), true);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn check_and_project_readers_wait_for_the_whole_drawing_publication() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    let next = branches();
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let files = ["source.flow.json", "agent.json", "agent/graph.py"];
    let contents = files.map(|name| {
        code(root, Some(&next), Some(name), true)["content"]
            .as_str()
            .unwrap()
            .to_owned()
    });
    // Simulate a pause after the first exchange of a three-file sync. A
    // reader that doesn't take the directory lock would observe a mismatch.
    let lock = fs::File::open(&dir).unwrap();
    lock.lock().unwrap();
    fs::write(dir.join(files[0]), &contents[0]).unwrap();
    let mut readers = [
        ["check", "--name", "support-bot"].as_slice(),
        &["flow-project"],
    ]
    .map(|args| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
            .args(args)
            .env("AI_INFRA_ROOT", root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if args[0] == "flow-project" {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(next.to_string().as_bytes())
                .unwrap();
        }
        child
    });
    std::thread::sleep(std::time::Duration::from_millis(40));
    for reader in &mut readers {
        assert!(reader.try_wait().unwrap().is_none());
    }
    for i in 1..3 {
        fs::write(dir.join(files[i]), &contents[i]).unwrap();
    }
    drop(lock);
    for reader in readers {
        let output = reader.wait_with_output().unwrap();
        assert!(output.status.success(), "{output:?}");
    }
}

#[test]
fn static_python_preview_round_trip_and_router_rewiring() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let sample = sample();
    create(root, &sample, &plan(root, &sample, true), true);
    let initial = sync(root, json!({}), true);
    assert_eq!(initial["graph_python"], true);
    let graph = "agent/graph.py";
    let path = root.join("agents/support-bot").join(graph);
    let original = fs::read_to_string(&path).unwrap();
    let mut broken = original.replace(
        "def configure(graph, step):",
        "def configure(graph, step):\n    graph.add_node('trim', trim)",
    );
    let draft = sync(root, json!({"preview":broken}), true);
    assert!(draft["warning"].is_string());
    assert!(
        draft["spec"]["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == "trim")
    );
    sync(root, update(&initial, graph, &broken), false);
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    broken = broken.replace(
        "graph.add_node('trim', trim)",
        "for n in operations:\n        graph.add_node(n, callback)",
    );
    assert_eq!(
        sync(root, update(&initial, graph, &broken), false)["code"],
        "INVALID_GRAPH_CODE"
    );
    assert_eq!(sync(root, json!({}), true), initial);
    let text = original
        .replace(
            "def configure(graph, step):",
            r#"raise RuntimeError('must never import the project')

async def trim(state):
    return {'text': state['question'].strip()}

def configure(graph, step):
    graph.add_node(trim)  # вручную"#,
        )
        .replace(
            "graph.add_edge(START, \"agent\")",
            r#"graph.set_entry_point('trim')
    graph.add_conditional_edges(
        source="trim", path=lambda state: 'ask' if state['text'] else 'skip',
        path_map={'ask': 'agent',  # оставить
                  'skip': END})"#,
        )
        .replace('\n', "\r\n");
    let draft = sync(root, json!({"preview":text}), true);
    assert!(draft.get("warning").is_none());
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    let saved = sync(root, update(&initial, graph, &text), true);
    assert_eq!(draft["spec"], saved["spec"]);
    assert_eq!(saved["spec"]["layout"]["agent"], sample["layout"]["agent"]);
    let mut doc = saved["spec"].clone();
    let router = doc["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["kind"] == "router")
        .unwrap();
    assert_eq!(
        router["config"],
        json!({"router":"lambda","branches":["ask","skip"]})
    );
    let id = router["id"].clone();
    for e in doc["edges"].as_array_mut().unwrap() {
        if e["from"] == id {
            e["to"] = if e["out"] == "ask" {
                json!("end")
            } else {
                json!("agent")
            };
        }
    }
    let next = sync(
        root,
        update(&saved, "source.flow.json", &doc.to_string()),
        true,
    );
    let updated = fs::read_to_string(&path).unwrap();
    assert_eq!(
        updated,
        text.replace("'ask': 'agent'", "'ask': END")
            .replace("'skip': END", "'skip': \"agent\"")
    );
    assert_eq!(sync(root, json!({}), true)["spec"], next["spec"]);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn python_feedback_roundtrips_with_router_body_comments_and_limit() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let initial = sync(root, json!({}), true);
    let graph = "agent/graph.py";
    let dir = root.join("agents/support-bot");
    let script = || fs::read_to_string(dir.join(graph)).unwrap();
    let original = script();
    let text = original
        .replace(
            "def configure(graph, step):",
            r#"MAX_ITERATIONS: int = 4  # общий предел

def revise(state):
    return {'text': state['text'] + '!'}

def choose(state):
    return 'again' if state.get('iteration', 1) < 3 else 'done'

def configure(graph, step):
    graph.add_node('revise', revise)"#,
        )
        .replace(
            r#"graph.add_edge("agent", END)"#,
            r#"graph.add_edge('agent', 'revise')
    graph.add_conditional_edges('revise', choose, {
        'again': 'revise',  # обратная связь
        'done': END,
    })"#,
        )
        .replace('\n', "\r\n");
    let preview = sync(root, json!({"preview":text}), true);
    assert!(preview.get("warning").is_none());
    assert_eq!(preview["spec"]["max_iterations"], 4);
    assert_eq!(script(), original);
    let saved = sync(root, update(&initial, graph, &text), true);
    assert_eq!(preview["spec"], saved["spec"]);
    let mut drawing = saved["spec"].clone();
    let back = drawing["edges"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["out"] == "again")
        .unwrap();
    assert_eq!(back["from"], "route_revise");
    assert_eq!(back["to"], "revise");
    back["to"] = json!("agent");
    drawing["max_iterations"] = json!(7);
    let next = sync(
        root,
        update(&saved, "source.flow.json", &drawing.to_string()),
        true,
    );
    let rewired = text
        .replace("'again': 'revise'", r#"'again': "agent""#)
        .replace("int = 4", "int = 7");
    assert_eq!(script(), rewired);
    let runtime: Value =
        serde_json::from_slice(&fs::read(dir.join("agent.json")).unwrap()).unwrap();
    assert_eq!(runtime["max_iterations"], 7);
    assert!(
        runtime["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["out"] == "again" && e["to"] == "agent")
    );
    let bad = rewired.replace("'done': END", "'done': 'revise'");
    let failure = sync(root, update(&next, graph, &bad), false);
    assert_eq!(failure["reason"], "cycle");
    for bad_limit in ["0", "51", "True", "get_limit()"] {
        let bad = rewired.replace("int = 7", &format!("int = {bad_limit}"));
        assert_eq!(
            sync(root, update(&next, graph, &bad), false)["code"],
            "INVALID_GRAPH_CODE"
        );
    }
    assert_eq!(script(), rewired);
    assert_eq!(sync(root, json!({}), true)["spec"], drawing);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn canvas_generates_python_functions_once_and_keeps_user_bodies_on_removal() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let current = sync(root, json!({}), true);
    let mut more = doc.clone();
    add(
        &mut more,
        "normalize",
        "python",
        json!({"action":"normalize"}),
    );
    add(
        &mut more,
        "pick",
        "router",
        json!({"router":"choose","branches":["fast","lookup","ask"]}),
    );
    more["edges"][0]["to"] = json!("normalize");
    connect(&mut more, "normalize", "next", "pick");
    connect(&mut more, "pick", "fast", "end");
    connect(&mut more, "pick", "lookup", "agent");
    connect(&mut more, "pick", "ask", "agent");
    let saved = sync(
        root,
        update(&current, "source.flow.json", &more.to_string()),
        true,
    );
    let graph = "agent/graph.py";
    let file = root.join("agents/support-bot").join(graph);
    let output = fs::read_to_string(&file).unwrap();
    assert_eq!(output.matches("def normalize(state):").count(), 1);
    assert_eq!(output.matches("def choose(state):").count(), 1);
    assert!(output.contains("graph.add_conditional_edges(\"normalize\", choose,"));
    let custom = output.replace("return \"fast\"", "return 'ask'  # ручной выбор");
    let latest = sync(root, update(&saved, graph, &custom), true);
    assert_eq!(check(root, true)["issues"], json!([]));
    let removed = sync(
        root,
        update(&latest, "source.flow.json", &doc.to_string()),
        true,
    );
    let output = fs::read_to_string(&file).unwrap();
    assert!(!output.contains("graph.add_node(\"normalize\""));
    assert!(output.contains("return 'ask'  # ручной выбор"));
    sync(
        root,
        update(&removed, "source.flow.json", &more.to_string()),
        true,
    );
    let restored = fs::read_to_string(&file).unwrap();
    assert!(restored.contains("return 'ask'  # ручной выбор"));
    assert_eq!(restored.matches("def choose(state):").count(), 1);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn standalone_stategraph_keeps_the_builder_and_custom_functions() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let current = sync(root, json!({}), true);
    let raw = r#"from langgraph.graph import START, END, StateGraph

def clean(state):
    return {'text': state['question'].strip()}

builder = StateGraph(dict)
builder.add_node('clean', clean)
builder.add_edge(START, 'clean')
builder.set_finish_point('clean')
app = builder.compile()
"#;
    let saved = sync(root, update(&current, "agent/graph.py", raw), true);
    let mut doc = saved["spec"].clone();
    assert_eq!(doc["nodes"].as_array().unwrap().len(), 3);
    add(
        &mut doc,
        "check",
        "python",
        json!({"action":"inspect_text"}),
    );
    doc["edges"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|e| e["from"] == "clean")
        .unwrap()["to"] = json!("check");
    connect(&mut doc, "check", "next", "end");
    sync(
        root,
        update(&saved, "source.flow.json", &doc.to_string()),
        true,
    );
    let text = fs::read_to_string(root.join("agents/support-bot/agent/graph.py")).unwrap();
    assert!(text.contains("builder.add_node(\"check\", inspect_text)"));
    assert!(text.contains("builder.add_edge(\"clean\", \"check\")"));
    assert!(text.ends_with("app = builder.compile()\n"));
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn validate_typed_state_before_generation_and_runtime_projection() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    let row = |name: &str, kind: &str, reducer: &str| json!({"name":name, "type":kind, "reducer":reducer});
    for fields in [
        json!([]),
        json!(null),
        json!([row("count", "int", "replace"), row("count", "int", "add")]),
        json!([row("text", "str", "replace")]),
        json!([row("async", "int", "add")]),
        json!([row("_updates", "dict", "merge")]),
        json!([row("apiKey", "str", "replace")]),
        json!([row("a\nb", "str", "add")]),
        json!([row("ok", "bool", "add")]),
        json!([row("color", "dict", "add")]),
        json!([row("color", "int", "merge")]),
        json!([row("history", "list[AnyMessage]", "add")]),
        json!([row("history", "list[str]", "add_messages")]),
        json!([row("ok", "int", "custom()")]),
        json!([row("ok", "str()", "replace")]),
        json!([{"name":"amount","type":"int","reducer":"add","extra":1}]),
        Value::Array(
            (0..65)
                .map(|i| row(&format!("field_{i}"), "int", "add"))
                .collect(),
        ),
    ] {
        doc["state_fields"] = fields;
        let err = plan(root, &doc, false);
        assert_eq!(err["code"], "SPEC_INVALID");
        assert!(
            err["pointer"]
                .as_str()
                .unwrap()
                .starts_with("/state_fields")
        );
    }
    assert!(!root.join("agents").exists());
}

#[test]
fn state_sync_pins_four_files_preserves_custom_python_and_guards_against_partial_edits() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    doc["state_fields"] = json!([
        {"name":"messages","type":"list[AnyMessage]","reducer":"add_messages"},
        {"name":"names","type":"list[str]","reducer":"add"}
    ]);
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let file = "agent/state.py";
    let read = |path: &str| fs::read_to_string(dir.join(path)).unwrap();
    let original = read(file);
    let graph = read("agent/graph.py");
    assert!(original.contains("messages: Annotated[list[AnyMessage], add_messages]"));
    let first = sync(root, json!({}), true);
    assert_eq!(first["revisions"].as_object().unwrap().len(), 4);
    let revised = format!(
        "{}    priority: int\n    other: dict[str, list[str]]\n\nraise AssertionError('no imports')\n",
        original.replace("names: Annotated[list[str], add]", "names: str  # manual")
    );
    let preview = sync(root, json!({"preview_state":revised}), true);
    assert_eq!(preview["spec"]["state_fields"][2]["name"], "priority");
    assert_eq!(preview["state_extra"], json!(["other"]));
    assert_eq!(read(file), original);
    let source = read("source.flow.json");
    for broken in [
        original.replace("text: str", "text: bool"),
        format!("{original}    names: int\n"),
        format!("{original}    broken: list[\n"),
    ] {
        assert_eq!(
            sync(root, update(&first, file, &broken), false)["code"],
            "INVALID_GRAPH_CODE"
        );
        assert_eq!(read(file), original);
        assert_eq!(read("source.flow.json"), source);
    }
    fs::write(dir.join(file), &revised).unwrap();
    let stale = update(&first, "source.flow.json", &doc.to_string());
    assert_eq!(sync(root, stale, false)["code"], "STALE_FILE");
    assert_eq!(check(root, false)["issues"][0]["path"], file);
    assert_eq!(
        run(root, &["flow-project"], &doc.to_string(), false)["code"],
        "PROJECT_MISMATCH"
    );
    let changed = sync(root, json!({}), true);
    assert_eq!(changed["sync_from"], file);
    assert_eq!(changed["spec"], preview["spec"]);
    assert_eq!(read("source.flow.json"), source);
    let current = sync(root, update(&changed, file, &revised), true);
    let mut runtime: Value = serde_json::from_str(&read("agent.json")).unwrap();
    assert_eq!(runtime["state_fields"], preview["spec"]["state_fields"]);
    runtime["state_fields"][2] = json!({"name":"ranks","type":"dict[str, int]","reducer":"merge"});
    let next = sync(
        root,
        update(&current, "agent.json", &runtime.to_string()),
        true,
    );
    assert_eq!(next["spec"]["state_fields"], runtime["state_fields"]);
    assert_eq!(next["spec"]["layout"], doc["layout"]);
    assert_eq!(read("agent/graph.py"), graph);
    assert_eq!(
        read(file),
        revised.replace("priority: int", "ranks: Annotated[dict[str, int], or_]")
    );
    let mut collision = next["spec"].clone();
    collision["state_fields"][2]["name"] = json!("other");
    assert_eq!(
        sync(
            root,
            update(&next, "source.flow.json", &collision.to_string()),
            false
        )["code"],
        "INVALID_GRAPH_CODE"
    );
    assert_eq!(sync(root, json!({}), true)["revision"], next["revision"]);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn configured_input_can_supply_the_first_prompt_before_text_exists() {
    let repo = tempdir().unwrap();
    let mut doc = sample();
    add(
        &mut doc,
        "intro",
        "prompt",
        json!({"template":"Тема {text}"}),
    );
    doc["edges"][0]["to"] = json!("intro");
    connect(&mut doc, "intro", "next", "agent");
    assert_eq!(plan(repo.path(), &doc, false)["reason"], "missing_text");
    doc["state_access"] = json!({"intro":{"reads":["text"],"writes":[]}});
    assert_eq!(plan(repo.path(), &doc, false)["reason"], "missing_text");
    doc["state_access"]["intro"]["reads"] = json!(["question"]);
    plan(repo.path(), &doc, true);
}

#[test]
fn state_access_validates_fields_and_permissions_before_generation() {
    let repo = tempdir().unwrap();
    let mut doc = sample();
    let root = repo.path();
    add(
        &mut doc,
        "normalize",
        "python",
        json!({"action":"normalize"}),
    );
    add(
        &mut doc,
        "pick",
        "router",
        json!({"router":"choose","branches":["skip","ask"]}),
    );
    doc["edges"][0]["to"] = json!("normalize");
    connect(&mut doc, "normalize", "next", "pick");
    connect(&mut doc, "pick", "skip", "end");
    connect(&mut doc, "pick", "ask", "agent");
    doc["state_fields"] = json!([{"name":"history","type":"list[str]","reducer":"add"}]);
    doc["state_access"] = json!({
        "normalize":{"reads":[],"writes":["question","text","history"]},
        "pick":{"reads":["text","history"],"writes":[]},
        "agent":{"reads":["question","history"],"writes":["history"]}
    });
    let script = code(root, Some(&doc), Some("agent/graph.py"), true);
    let text = script["content"].as_str().unwrap();
    assert!(text.contains("STATE_ACCESS = {"));
    assert!(text.contains(
        "def normalize(state):\n    # TODO: замените пример своей логикой.\n    return {}"
    ));
    for bad in [
        json!({}),
        json!([]),
        json!(null),
        json!({"start":{"reads":[],"writes":[]}}),
        json!({"end":{"reads":[],"writes":[]}}),
        json!({"tool":{"reads":[],"writes":[]}}),
        json!({"model":{"reads":[],"writes":[]}}),
        json!({"missing":{"reads":[],"writes":[]}}),
        json!({"agent":{"reads":["question"]}}),
        json!({"agent":{"reads":[],"writes":[],"other":true}}),
        json!({"agent":{"reads":"question","writes":[]}}),
        json!({"agent":{"reads":[null],"writes":[]}}),
        json!({"agent":{"reads":["history","history"],"writes":[]}}),
        json!({"agent":{"reads":["api_key"],"writes":[]}}),
        json!({"agent":{"reads":["undeclared"],"writes":[]}}),
        json!({"agent":{"reads":[],"writes":["text"]}}),
        json!({"normalize":{"reads":["revision"],"writes":[]}}),
        json!({"normalize":{"reads":[],"writes":["review"]}}),
        json!({"pick":{"reads":[],"writes":["history"]}}),
    ] {
        doc["state_access"] = bad;
        let failure = plan(root, &doc, false);
        assert_eq!(failure["reason"], "invalid_state_access");
        assert!(
            failure["pointer"]
                .as_str()
                .unwrap()
                .starts_with("/state_access")
        );
    }
    assert!(!root.join("agents").exists());
}

#[test]
fn node_state_access_sync_handles_manual_comments_renames_and_reset() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    doc["state_fields"] = json!([{"name":"history","type":"list[str]","reducer":"add"}]);
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let file = "agent/graph.py";
    let read = |path: &str| fs::read_to_string(dir.join(path)).unwrap();
    let script = || read(file);
    let original = script();
    let initial = sync(root, json!({}), true);
    doc["state_access"] = json!({"agent":{"reads":["question"],"writes":["history"]}});
    let configured = sync(
        root,
        update(&initial, "source.flow.json", &doc.to_string()),
        true,
    );
    let generated = script();
    assert_eq!(
        generated,
        code(root, Some(&doc), Some(file), true)["content"]
    );
    assert_eq!(configured["spec"], doc);
    assert_eq!(check(root, true)["issues"], json!([]));
    let without = sync(root, update(&configured, file, &original), true);
    assert!(without["spec"].get("state_access").is_none());
    let custom = original
        .replace(
            "def configure(graph, step):",
            r#"raise RuntimeError("never import")
STATE_ACCESS: dict = {
    'agent': {
        'writes': ['history'],  # дописываем
        'reads': [
            'history',  # хронология
            'question',
        ],
    },
}  # сохранить
def configure(graph, step):"#,
        )
        .replace('\n', "\r\n");
    let draft = sync(root, json!({"preview":custom}), true);
    assert_eq!(
        draft["spec"]["state_access"]["agent"]["reads"],
        json!(["history", "question"])
    );
    assert_eq!(script(), original);
    let manual = sync(root, update(&without, file, &custom), true);
    assert_eq!(manual["spec"], draft["spec"]);
    assert_eq!(script(), custom);
    let state = read("agent/state.py");
    let renamed = state.replace("history:", "events:");
    let invalid = sync(root, update(&manual, "agent/state.py", &renamed), false);
    assert_eq!(invalid["reason"], "invalid_state_access");
    assert_eq!(read("agent/state.py"), state);
    let mut runtime: Value = serde_json::from_str(&read("agent.json")).unwrap();
    assert_eq!(runtime["state_access"], manual["spec"]["state_access"]);
    runtime["state_fields"][0]["name"] = json!("events");
    runtime["state_access"]["agent"] = json!({"reads":["events","question"], "writes":["events"]});
    let changed = sync(
        root,
        update(&manual, "agent.json", &runtime.to_string()),
        true,
    );
    assert_eq!(script(), custom.replace("'history'", "\"events\""));
    assert_eq!(read("agent/state.py"), renamed);
    assert_eq!(changed["spec"]["layout"], doc["layout"]);
    assert_eq!(check(root, true)["issues"], json!([]));
    let mut next = changed["spec"].clone();
    next["state_access"]["agent"]["reads"] = json!(["question"]);
    let changed = sync(
        root,
        update(&changed, "source.flow.json", &next.to_string()),
        true,
    );
    assert!(script().contains("# хронология\r\n"));
    next.as_object_mut().unwrap().remove("state_access");
    sync(
        root,
        update(&changed, "source.flow.json", &next.to_string()),
        true,
    );
    assert!(script().contains("# дописываем\r\n"));
    assert!(script().contains("# сохранить\r\n"));
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn state_access_rejects_dynamic_rules_and_stale_or_legacy_projects() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    doc["state_access"] = json!({"agent":{"reads":["question"],"writes":[]}});
    create(root, &doc, &plan(root, &doc, true), true);
    let dir = root.join("agents/support-bot");
    let file = "agent/graph.py";
    let script = || fs::read_to_string(dir.join(file)).unwrap();
    let original = script();
    let initial = sync(root, json!({}), true);
    let pos = original.find("STATE_ACCESS = {").unwrap();
    let end = original.find("def configure(").unwrap();
    for expression in [
        "dict()",
        "{**rules}",
        "{fn(): {}}",
        "{'agent': dict(reads=[],writes=[])}",
        "{'agent': {'reads':get(), 'writes':[]}}",
        "{'agent': {'reads':['question', 'question'], 'writes':[]}}",
        "{'agent': {'reads':[], 'reads':[], 'writes':[]}}",
        "{'agent': {'reads':[], 'writes':[]},'agent': {'reads':[], 'writes':[]}}",
        "{}\nSTATE_ACCESS = {}",
        "{}\nSTATE_ACCESS.update({})",
        "{}\nSTATE_ACCESS['agent'] = {}",
        "{}\nif True:\n    STATE_ACCESS = {}",
    ] {
        let broken = format!(
            "{}STATE_ACCESS = {expression}\n{}",
            &original[..pos],
            &original[end..]
        );
        assert_eq!(
            sync(root, update(&initial, file, &broken), false)["code"],
            "INVALID_GRAPH_CODE"
        );
    }
    assert_eq!(script(), original);
    let external = original.replace("\"question\"], \"writes\": []", "\"text\"], \"writes\": []");
    assert_ne!(external, original);
    fs::write(dir.join(file), &external).unwrap();
    let from_disk = sync(root, json!({}), true);
    assert_eq!(from_disk["sync_from"], file);
    assert_eq!(
        from_disk["spec"]["state_access"]["agent"]["reads"],
        json!(["text"])
    );
    assert_eq!(
        run(root, &["flow-project"], &doc.to_string(), false)["code"],
        "PROJECT_MISMATCH"
    );
    assert_eq!(
        sync(root, update(&initial, file, &original), false)["code"],
        "STALE_FILE"
    );
    let latest = sync(root, update(&from_disk, file, &external), true);
    run(root, &["flow-project"], &latest["spec"].to_string(), true);
    let legacy = external.replace("def _state_input(", "def _no_state_input(");
    fs::write(dir.join(file), legacy).unwrap();
    assert_eq!(
        run(root, &["flow-project"], &latest["spec"].to_string(), false)["code"],
        "STATE_ACCESS_UPGRADE"
    );
}

#[test]
fn infer_state_access_from_python_and_rewrite_only_field_sites() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let mut doc = sample();
    doc["state_fields"] = json!([
        {"name":"hits","type":"int","reducer":"add"},
        {"name":"history","type":"list[str]","reducer":"add"},
        {"name":"flag","type":"bool","reducer":"replace"}
    ]);
    doc["state_access"] = json!({"agent":{"reads":["question"], "writes":[]}});
    create(root, &doc, &plan(root, &doc, true), true);
    let initial = sync(root, json!({}), true);
    let path = "agent/graph.py";
    let dir = root.join("agents/support-bot");
    let script = || fs::read_to_string(dir.join(path)).unwrap();
    let original = script();
    let custom = original.replace("def configure(graph, step):", r#"raise RuntimeError('do not import')

async def transform(data: State):
    # hits and question are mentioned in this comment
    note = "keep 'hits'"
    phrase = data["question"].strip()
    return {'text': phrase, 'hits': 1}  # счётчик

def configure(graph, step):
    graph.add_node("prepare", transform)"#)
        .replace("graph.add_edge(START, \"agent\")",r#"graph.add_edge(START, "prepare")
    graph.add_conditional_edges("prepare", lambda s: "more" if s.get("hits", 0) < s["iteration"] else "end",
                                {"more": "agent", "end": END})"#)
        .replace('\n', "\r\n");
    let preview = sync(root, json!({"preview":custom}), true);
    assert_eq!(script(), original);
    let node = json!({"reads":["question"],"writes":["text","hits"],"inferred":true});
    assert_eq!(preview["spec"]["state_access"]["prepare"], node);
    assert_eq!(preview["state_analysis"]["prepare"]["param"], "data");
    assert_eq!(
        preview["state_analysis"]["route_prepare"]["internal_reads"],
        json!(["iteration"])
    );
    assert_eq!(
        preview["spec"]["state_access"]["route_prepare"],
        json!({"reads":["hits"],"writes":[],"inferred":true})
    );
    let saved = sync(root, update(&initial, path, &custom), true);
    assert_eq!(saved["state_analysis"], preview["state_analysis"]);
    assert_eq!(saved["spec"], preview["spec"]);
    assert_eq!(script(), custom);
    let mut draw = saved["spec"].clone();
    draw["state_access"]["prepare"]["reads"] = json!(["text"]);
    draw["state_access"]["prepare"]["writes"] = json!(["text", "hits", "history"]);
    let next = sync(
        root,
        update(&saved, "source.flow.json", &draw.to_string()),
        true,
    );
    let patched = custom
        .replace("data[\"question\"]", "data[\"text\"]")
        .replace("'hits': 1}", "'hits': 1, \"history\": []}");
    assert_eq!(script(), patched);
    assert_eq!(next["spec"], draw);
    draw["state_fields"][0]["name"] = json!("passes");
    draw["state_access"]["prepare"]["writes"][1] = json!("passes");
    draw["state_access"]["route_prepare"]["reads"] = json!(["passes"]);
    let renamed = sync(
        root,
        update(&next, "source.flow.json", &draw.to_string()),
        true,
    );
    let python = patched
        .replace("'hits': 1", "'passes': 1")
        .replace("s.get(\"hits\"", "s.get(\"passes\"");
    assert_eq!(script(), python);
    assert_eq!(renamed["spec"], draw);
    assert!(
        fs::read_to_string(dir.join("agent/state.py"))
            .unwrap()
            .contains("passes: Annotated[int, add]")
    );
    assert_eq!(check(root, true)["issues"], json!([]));
    let mut runtime: Value =
        serde_json::from_slice(&fs::read(dir.join("agent.json")).unwrap()).unwrap();
    runtime["state_access"]["prepare"]["reads"] = json!(["text", "flag"]);
    let more = sync(
        root,
        update(&renamed, "agent.json", &runtime.to_string()),
        true,
    );
    assert!(script().contains("data.get(\"flag\")  # State · чтение\r\n"));
    assert_eq!(
        more["spec"]["state_access"]["prepare"]["reads"],
        json!(["flag", "text"])
    );
    assert_eq!(
        more["normalized_content"],
        fs::read_to_string(dir.join("agent.json")).unwrap()
    );
    let back = sync(
        root,
        update(&more, "source.flow.json", &draw.to_string()),
        true,
    );
    assert_eq!(script(), python);
    draw["state_access"]["prepare"]["reads"] = json!([]);
    let error = sync(
        root,
        update(&back, "source.flow.json", &draw.to_string()),
        false,
    );
    assert_eq!(error["code"], "INVALID_GRAPH_CODE");
    assert_eq!(script(), python);
    assert_eq!(sync(root, json!({}), true)["revision"], back["revision"]);
    let external = python.replace("data[\"text\"]", "data[\"question\"]");
    fs::write(dir.join(path), &external).unwrap();
    let changed = sync(root, json!({}), true);
    assert_eq!(changed["sync_from"], path);
    assert_eq!(
        changed["spec"]["state_access"]["prepare"]["reads"],
        json!(["question"])
    );
    let external = sync(root, update(&changed, path, &external), true);
    assert_eq!(external["spec"], changed["spec"]);
    assert_eq!(
        sync(root, json!({}), true)["revision"],
        external["revision"]
    );
    // At poll time the external editor has already changed the source file.
    // agent.json still describes the fields before the remap.
    let mut desired = external["spec"].clone();
    desired["state_access"]["prepare"]["reads"] = json!(["text"]);
    fs::write(dir.join("source.flow.json"), desired.to_string()).unwrap();
    let inspected = sync(root, json!({}), true);
    let reapplied = sync(
        root,
        update(&inspected, "source.flow.json", &desired.to_string()),
        true,
    );
    assert_eq!(script(), python);
    assert_eq!(reapplied["spec"], desired);
    assert_eq!(check(root, true)["issues"], json!([]));
}

#[test]
fn partial_manual_and_shared_callback_rules_keep_their_meaning() {
    let repo = tempdir().unwrap();
    let root = repo.path();
    let doc = sample();
    create(root, &doc, &plan(root, &doc, true), true);
    let initial = sync(root, json!({}), true);
    let path = "agent/graph.py";
    let script = || fs::read_to_string(root.join("agents/support-bot").join(path)).unwrap();
    let code = script()
        .replace(
            "def configure(graph, step):",
            r#"def shared(s):
    return {"text": s.get("question", "")}

def configure(graph, step):
    graph.add_node("one", shared)
    graph.add_node("two", shared)
    graph.add_edge("one", "two")
    graph.add_edge("two", "agent")"#,
        )
        .replace(
            "graph.add_edge(START, \"agent\")",
            "graph.add_edge(START, \"one\")",
        );
    let saved = sync(root, update(&initial, path, &code), true);
    let mut draw = saved["spec"].clone();
    assert_eq!(draw["state_access"]["one"], draw["state_access"]["two"]);
    draw["state_access"]["one"]["reads"] = json!(["text"]);
    let failure = sync(
        root,
        update(&saved, "source.flow.json", &draw.to_string()),
        false,
    );
    assert_eq!(failure["code"], "INVALID_GRAPH_CODE");
    assert_eq!(script(), code);
    let manual = code.replace(
        "def shared",
        "STATE_ACCESS = {'one': {'reads': [], 'writes': ['text']}}\n\ndef shared",
    );
    let saved = sync(root, update(&saved, path, &manual), true);
    assert_eq!(saved["state_analysis"]["one"]["manual"], true);
    assert_eq!(saved["state_analysis"]["one"]["reads"], json!(["question"]));
    assert_eq!(saved["spec"]["state_access"]["one"]["reads"], json!([]));
    let mut automatic = saved["spec"].clone();
    automatic["state_access"]
        .as_object_mut()
        .unwrap()
        .remove("one");
    let automatic = sync(
        root,
        update(&saved, "source.flow.json", &automatic.to_string()),
        true,
    );
    assert_eq!(
        automatic["spec"]["state_access"]["one"],
        draw["state_access"]["two"]
    );
    assert!(!script().contains("STATE_ACCESS = "));
    let dynamic = script().replace("s.get(\"question\", \"\")", "s.get(key()) + s['question']");
    let saved = sync(root, update(&automatic, path, &dynamic), true);
    assert_eq!(saved["state_analysis"]["one"]["partial"], true);
    assert_eq!(
        saved["spec"]["state_access"]["one"]["reads"],
        json!(["question"])
    );
    assert_eq!(script(), dynamic);
    assert_eq!(check(root, true)["issues"], json!([]));
}
