//! Exercise the real transport without credentials, a model SDK or a network.
//! A stand-in executable verifies the child process boundary and streams events.
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::Duration;
use tempfile::{TempDir, tempdir};

struct Work(TempDir);

impl Work {
    fn new() -> Self {
        let home = tempdir().unwrap();
        fs::create_dir(home.path().join("project")).unwrap();
        let executable = home.path().join("standin");
        fs::write(
            &executable,
            r#"#!/usr/bin/python3 -I
import json, os, sys, time
from pathlib import Path
assert sys.argv[1:4] == ['-I', '-B', 'runner.py']
assert sys.argv[5:] in (['deepseek'], ['lab-live'])
lab = sys.argv[5] == 'lab-live'
assert Path.cwd().stat().st_mode & 0o077 == 0
req = json.load(sys.stdin)
debug = 'debug' in req
prefix = 'flow' if lab else 'flow-deepseek'
assert Path(sys.argv[4]).name.startswith(prefix + ('-debug-v1-' if debug else '-v1-'))
if debug:
    assert Path('flow_debug.py').is_file() and Path('flow_debug_state.py').is_file()
assert req['template'] == 'flow' and 'spec' not in req and 'project_revision' not in req
assert 'DEEPSEEK_API_KEY' not in os.environ
if lab or req['action'] in ('status', 'edit', 'branch-state'):
    assert 'api_key' not in req
else:
    key = req['api_key']
    assert key not in str(os.environ) and key not in str(sys.argv)
    assert all(key not in p.read_text() for p in Path.cwd().rglob('*') if p.is_file())
    print(key, file=sys.stderr, flush=True)
config = json.loads(Path('agent.json').read_text())
assert config['nodes'][2]['config']['model'] == ('fake' if lab else 'deepseek-flash')
if req['thread_id'] == 'saved':
    assert 'project-' in Path(sys.argv[4]).name
    assert Path('agent/tools.py').read_text() == '# from editor'
    assert config['nodes'][0]['config']['instructions'] == 'from disk'
    assert not Path('agent/extra.py').exists()
    thread = Path(sys.argv[4], 'saved')
    thread.mkdir(exist_ok=True)
    (thread / 'state.db').touch()
else:
    assert Path('agent/tools.py').read_text() != '# from editor'
if req['thread_id'] == 'echo':
    print(json.dumps({'type':'error','error':key}))
else:
    print(json.dumps({'type':'node_start','id':'agent','kind':'agent'}),flush=True)
    if req['thread_id'] == 'delay':
        print(json.dumps({'type':'token','text':str(Path.cwd())}),flush=True)
        time.sleep(20)
    print(json.dumps({'type':'result','data':{'status':'completed'}}),flush=True)
"#,
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        Self(home)
    }

    fn spawn(&self, args: &[&str], req: &Value, leave_open: bool) -> Child {
        let home = self.0.path();
        let mut child = Command::new(env!("CARGO_BIN_EXE_langgraph-builder"))
            .env_clear()
            .env("HOME", home)
            .env("XDG_STATE_HOME", home)
            .env("DEEPSEEK_API_KEY", "must-not-be-inherited")
            .env("AI_INFRA_LAB_PYTHON", home.join("standin"))
            .args(args)
            .arg("--project")
            .arg(home.join("project"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.as_mut().unwrap(), "{req}").unwrap();
        if !leave_open {
            drop(child.stdin.take());
        }
        child
    }

    fn result(&self, op: &str, req: &Value, expected: bool) -> Vec<Value> {
        let output = self.spawn(&[op], req, false).wait_with_output().unwrap();
        assert_eq!(output.status.success(), expected, "{output:?}");
        for bytes in [&output.stdout, &output.stderr] {
            assert!(!String::from_utf8_lossy(bytes).contains("fake-test-value"));
        }
        let bytes = if expected {
            output.stdout
        } else {
            output.stderr
        };
        String::from_utf8(bytes)
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }

    fn json(&self, args: &[&str], input: &Value) -> Value {
        let output = self.spawn(args, input, false).wait_with_output().unwrap();
        assert!(output.status.success(), "{output:?}");
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

fn request(action: &str) -> Value {
    let doc: Value = serde_json::from_str(include_str!("../support.flow.json")).unwrap();
    let mut req = json!({"template":"flow","spec":doc,"action":action,"thread_id":"test"});
    if matches!(action, "start" | "resume" | "recover") {
        req["api_key"] = json!("fake-test-value");
    }
    if action == "start" {
        req["question"] = json!("Hello");
    }
    if action == "resume" {
        req["revision"] = json!(1);
        req["decision"] = json!("approve");
        req["interrupt_id"] = json!("pause");
    }
    req
}

#[test]
fn both_live_modes_pin_the_selected_project_and_isolate_threads() {
    let home = Work::new();
    let mut req = request("start");
    let spec = &req["spec"];
    let plan = home.json(&["plan", "--spec", "-"], spec);
    home.json(
        &[
            "create",
            "--spec",
            "-",
            "--plan-id",
            plan["plan_id"].as_str().unwrap(),
        ],
        spec,
    );
    let dir = home.0.path().join("project/agents/support-bot");
    fs::write(dir.join("agent/extra.py"), "extra").unwrap();
    fs::write(dir.join("agent/tools.py"), "# from editor").unwrap();
    let config = dir.join("agent.json");
    let mut runtime: Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
    runtime["nodes"][0]["config"]["instructions"] = json!("from disk");
    fs::write(config, runtime.to_string()).unwrap();
    let meta = home.json(&["flow-project", "--json"], spec);
    let mut threads = request("threads");
    threads["project_revision"] = meta["revision"].clone();
    req["thread_id"] = json!("saved");
    req["project_revision"] = meta["revision"].clone();

    // Neither preflight nor the thread listings can invoke the stand-in.
    for op in ["flow-live", "flow-lab-live"] {
        assert_eq!(
            home.result(op, &threads, true)[0]["data"]["threads"],
            json!([])
        );
        if op == "flow-lab-live" {
            home.result(op, &req, false); // a credential must never reach Lab
            req.as_object_mut().unwrap().remove("api_key");
        }
        assert_eq!(home.result(op, &req, true)[0]["type"], "node_start");
        assert_eq!(
            home.result(op, &threads, true)[0]["data"]["threads"],
            json!(["saved"])
        );
        assert_eq!(
            home.result(op, &request("threads"), true)[0]["data"]["threads"],
            json!([])
        );
        let mut history = threads.clone();
        history["debug"] = json!({});
        assert_eq!(
            home.result(op, &history, true)[0]["data"]["threads"],
            json!([])
        );
        let mut debug = req.clone();
        debug["debug"] = json!({"mode":"pause", "breakpoints":["agent"]});
        home.result(op, &debug, true);
        assert_eq!(
            home.result(op, &history, true)[0]["data"]["threads"],
            json!(["saved"])
        );
    }
    let mut fork = req.clone();
    fork["action"] = json!("fork");
    fork["parent_id"] = json!("original");
    home.result("flow-lab-live", &fork, true);
    fork["debug"] = json!({});
    home.result("flow-lab-live", &fork, false);
    fork.as_object_mut().unwrap().remove("debug");
    fork["parent_id"] = json!("../bad");
    home.result("flow-lab-live", &fork, false);

    fs::write(dir.join("agent/tools.py"), "# subsequent save").unwrap();
    for op in ["flow-lab-live", "flow-live"] {
        if op == "flow-live" {
            req["api_key"] = json!("fake-test-value");
        }
        assert_eq!(home.result(op, &req, false)[0]["code"], "STALE_PROJECT");
        assert_eq!(home.result(op, &threads, false)[0]["code"], "STALE_PROJECT");
        let mut fresh = threads.clone();
        fresh["project_revision"] = home.json(&["flow-project"], &req["spec"])["revision"].clone();
        assert_eq!(
            home.result(op, &fresh, true)[0]["data"]["threads"],
            json!([])
        );
    }
    home.result("flow-live", &request("start"), true); // no project opt-in
}

#[test]
fn live_debugger_checks_actions_breakpoints_and_edits_before_staging() {
    let home = Work::new();
    let head = "1f0a9399-7822-68de-a6bc-1234567890ab";
    let run = |action: &str, debug: Value, accepted| {
        let mut req = request(action);
        req["debug"] = debug;
        home.result("flow-live", &req, accepted);
        req.as_object_mut().unwrap().remove("api_key");
        home.result("flow-lab-live", &req, accepted);
    };
    run("status", json!({}), true);
    run("threads", json!(null), false);
    run(
        "start",
        json!({"mode":"continue","breakpoints":["agent"]}),
        true,
    );
    for ids in [
        json!(["start"]),
        json!(["end"]),
        json!(["tool"]),
        json!(["model"]),
        json!(["unknown"]),
        json!(["agent", "agent"]),
        json!("agent"),
        json!([null]),
    ] {
        run("start", json!({"mode":"pause","breakpoints":ids}), false);
    }
    for action in ["resume", "recover"] {
        run(
            action,
            json!({"mode":"step","checkpoint_id":head,"breakpoints":[]}),
            true,
        );
        run(
            action,
            json!({"mode":"continue","breakpoints":["agent"]}),
            false,
        );
        run(
            action,
            json!({"mode":"pause","checkpoint_id":head,"breakpoints":[]}),
            false,
        );
    }
    run(
        "edit",
        json!({"checkpoint_id":head,"patch":{"text":"new","notes":[null, 1, true]}}),
        true,
    );
    run(
        "edit",
        json!({"checkpoint_id":head,"scope":"agent","patch":{"text":"x".repeat(512 * 1024 - 11)}}),
        true,
    );
    for debug in [
        json!({}),
        json!({"checkpoint_id":head,"patch":{}}),
        json!({"checkpoint_id":"bad","patch":{"text":"new"}}),
        json!({"checkpoint_id":head,"scope":"tool","patch":{"text":"new"}}),
        json!({"checkpoint_id":head,"patch":{"_updates":{}}}),
        json!({"checkpoint_id":head,"patch":{"9bad":1}}),
        json!({"checkpoint_id":head,"patch":{"text":"x".repeat(512 * 1024)}}),
        json!({"checkpoint_id":head,"patch":{"text":"new"},"mode":"step"}),
    ] {
        run("edit", debug, false);
    }
    let mut invalid = request("edit");
    home.result("flow-live", &invalid, false);
    invalid["debug"] = json!({"checkpoint_id":head,"patch":{"text":"new"}});
    invalid["api_key"] = json!("fake-test-value");
    home.result("flow-live", &invalid, false);
}

#[test]
fn branching_requires_a_fresh_thread_and_validated_edit_at_a_pinned_checkpoint() {
    let home = Work::new();
    let mut point = request("branch-state");
    point["step"] = json!(1);
    for op in ["flow-lab-live", "flow-live"] {
        home.result(op, &point, true);
        for value in [json!(-1), json!(1.5), json!(null)] {
            let mut invalid = point.clone();
            invalid["step"] = value;
            home.result(op, &invalid, false);
        }
        let mut branch = point.clone();
        branch["action"] = json!("branch");
        branch["parent_id"] = json!("original");
        branch["checkpoint_id"] = json!("00000000-0000-0000-0000-000000000001");
        branch["patch"] = json!({"question":"Updated"});
        if op == "flow-live" {
            home.result(op, &branch, false);
            branch["api_key"] = json!("fake-test-value");
        }
        home.result(op, &branch, true);
        branch["debug"] = json!({});
        home.result(op, &branch, true);
        for (field, invalid) in [
            ("parent_id", json!("test")),
            ("parent_id", json!("../bad")),
            ("scope", json!("missing-node")),
            ("checkpoint_id", json!("bad")),
            ("patch", json!({})),
            ("patch", json!({"_updates":{}})),
        ] {
            let mut req = branch.clone();
            req[field] = invalid;
            home.result(op, &req, false);
        }
    }
    point["api_key"] = json!("fake-test-value");
    home.result("flow-live", &point, false);
}

#[test]
fn review_fields_require_the_matching_decision() {
    let home = Work::new();
    let mut vote = request("resume");
    vote["edited_text"] = json!("Редакция человека");
    home.result("flow-live", &vote, true);
    vote["comment"] = json!("Приведи пример");
    home.result("flow-live", &vote, false);
    vote["decision"] = json!("revise");
    home.result("flow-live", &vote, true);
    for value in [
        json!(" "),
        json!("x".repeat(2001)),
        json!("fake-test-value"),
        json!(null),
    ] {
        vote["comment"] = value;
        home.result("flow-live", &vote, false);
    }
    vote.as_object_mut().unwrap().remove("comment");
    home.result("flow-live", &vote, false);
    vote["decision"] = json!("reject");
    home.result("flow-live", &vote, false);
    vote["decision"] = json!("approve");
    vote["edited_text"] = json!("x".repeat(65537));
    home.result("flow-live", &vote, false);
    let mut status = request("status");
    status["comment"] = json!("hello");
    home.result("flow-live", &status, false);
}

#[test]
fn live_is_a_separate_operation_with_strict_fields_and_ephemeral_credentials() {
    let home = Work::new();
    for action in ["start", "resume", "recover", "status"] {
        let output = home.result("flow-live", &request(action), true);
        assert_eq!(output.len(), 2);
        assert_eq!(output[0]["type"], "node_start");
        assert_eq!(output[1]["type"], "result");
    }
    let mut invalid = request("start");
    assert_eq!(
        home.result("lab", &invalid, false)[0]["code"],
        "INVALID_ARGUMENT"
    );
    invalid["thread_id"] = json!("echo");
    assert_eq!(
        home.result("flow-live", &invalid, false)[0]["code"],
        "LAB_RUNTIME"
    );
    for (field, value) in [
        ("/question", json!("  ")),
        ("/question", json!("x".repeat(513))),
        ("/thread_id", json!("../bad")),
        ("/api_key", json!(null)),
        ("/api_key", json!("")),
        ("/api_key", json!("\n")),
        ("/api_key", json!("x".repeat(4097))),
        ("/question", json!("contains fake-test-value")),
        ("/thread_id", json!("fake-test-value")),
        (
            "/spec/nodes/1/config/instructions",
            json!("fake-test-value"),
        ),
        ("/spec/nodes/3/config/provider", json!("fake")),
        ("/spec/nodes/3/config/model", json!("other")),
        ("/action", json!("status")),
        ("/action", json!("fork")),
    ] {
        let mut req = request("start");
        *req.pointer_mut(field).unwrap() = value;
        assert_eq!(
            home.result("flow-live", &req, false)[0]["code"],
            "INVALID_ARGUMENT"
        );
    }
    let mut req = request("threads");
    req["api_key"] = json!("fake-test-value");
    home.result("flow-live", &req, false);
}

fn wait(child: &mut Child) -> bool {
    for _ in 0..200 {
        if let Some(status) = child.try_wait().unwrap() {
            return status.success();
        }
        thread::sleep(Duration::from_millis(20));
    }
    let _ = child.kill();
    let _ = child.wait();
    panic!("process was blocked after the last event");
}

#[test]
fn live_cancellation_reaps_the_runner_and_cleans_the_stage() {
    let home = Work::new();
    let args = ["flow-live", "--cancel-stdin"];
    let mut start = request("start");
    start["thread_id"] = json!("delay");
    let mut child = home.spawn(&args, &start, true);
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let parse = |line: String| serde_json::from_str::<Value>(&line).unwrap();
    assert_eq!(parse(lines.next().unwrap().unwrap())["type"], "node_start");
    let token = parse(lines.next().unwrap().unwrap());
    let path = std::path::Path::new(token["text"].as_str().unwrap());
    assert!(path.join("runner.py").is_file());
    drop(child.stdin.take());
    assert!(!wait(&mut child));
    assert!(!path.exists());

    // Successful completion never depends on closing the cancellation pipe.
    for action in ["threads", "start"] {
        let mut child = home.spawn(&args, &request(action), true);
        assert!(wait(&mut child));
        let out: Vec<_> = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map(|line| parse(line.unwrap()))
            .collect();
        assert_eq!(out.last().unwrap()["type"], "result");
        if action == "threads" {
            assert_eq!(out.len(), 1);
            assert_eq!(out[0]["data"], json!({"threads":[],"live":true}));
        }
    }
}
