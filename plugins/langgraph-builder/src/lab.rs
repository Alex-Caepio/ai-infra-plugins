//! Offline Lab and an explicit DeepSeek CLI, outside MCP. Streaming actions
//! optionally run a user-reviewed snapshot of a generated visual project.
use crate::{Result, builder, error, flow, invalid, project};
use rustix::process::{Pid, PidfdFlags, Signal, pidfd_open, pidfd_send_signal};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
};

const HELP: &str = r#"langgraph-builder lab --project DIR
Read one JSON request from stdin. Start with:
  {"action":"lesson","template":"tool-loop"}
  {"action":"start","template":"tool-loop","thread":"demo","question":"hours","rounds":3,"fault":"none"}
Pass template and thread for status. For step, run, approve, reject, recover or fork
also pass head (last frame ID). A fork takes checkpoint and value.
For a visual graph pass template "flow", spec (the full flow document),
action threads/start/status/resume/recover/fork and thread_id (except threads).
Start takes question. Resume takes interrupt_id, revision and decision.
For flow reviews, approve can include edited_text. A revise route requires
a comment and accepts edited_text. Reject accepts neither field.
Fork takes parent_id and a new question, and branches at START into a new thread.
The lab always replaces model connections with offline models.
Use lab --requirements to print the dependency lock for a dedicated environment.
Use lab --postgres-requirements for optional native PostgreSQL execution.
Use lab --knowledge-requirements for PostgreSQL and local E5 embeddings.
Set AI_INFRA_LAB_PYTHON to its absolute Python path or install it under
~/.local/share/ai-infra-langgraph/venv."#;

fn absolute_env(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn store(root: &Path, template: &str) -> Result<PathBuf> {
    let base = absolute_env("XDG_STATE_HOME")
        .or_else(|| absolute_env("HOME").map(|h| h.join(".local/state")))
        .ok_or_else(|| invalid("Set HOME or XDG_STATE_HOME"))?;
    let key = builder::digest(root.as_os_str().as_encoded_bytes());
    Ok(base.join("ai-infra-langgraph").join(key).join(template))
}

fn init_store(path: &Path, project: &Path) -> Result<()> {
    // All three lab-owned levels are private. Never load a checkpoint from
    // an agents/ tree, a project-local state directory or a symlink.
    let base = path.ancestors().nth(3).unwrap();
    let mut mkdir = fs::DirBuilder::new();
    mkdir.mode(0o700).recursive(true);
    if path.starts_with(project) {
        return Err(invalid("Choose an XDG_STATE_HOME outside the project"));
    }
    mkdir.create(base)?;
    if base.canonicalize()?.starts_with(project) {
        return Err(invalid("Choose an XDG_STATE_HOME outside the project"));
    }
    for dir in path
        .ancestors()
        .take(3)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        mkdir.create(dir)?;
        let meta = dir.symlink_metadata()?;
        if !meta.is_dir()
            || meta.mode() & 0o077 != 0
            || meta.uid() != rustix::process::getuid().as_raw()
        {
            return Err(invalid("Expected a private lab data directory"));
        }
    }
    Ok(())
}

fn threads(dir: &Path, root: &Path) -> Result<Vec<String>> {
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    init_store(dir, root)?;
    let mut rows = vec![];
    for item in fs::read_dir(dir)? {
        let item = item?;
        if item.file_type()?.is_dir()
            && let Ok(meta) = item.path().join("state.db").symlink_metadata()
            && meta.is_file()
        {
            rows.push((
                meta.modified()?,
                item.file_name().to_string_lossy().to_string(),
            ));
        }
    }
    rows.sort_unstable_by(|a, b| b.cmp(a));
    Ok(rows.into_iter().take(100).map(|row| row.1).collect())
}

const MAX_PATCH_BYTES: usize = 512 * 1024;

pub(crate) fn request(cancel_stdin: bool) -> Result<(Value, Vec<u8>)> {
    let mut bytes = vec![];
    // The payload contains either a State patch or a review with an edited
    // draft and comment (including up to six bytes per escaped character).
    const LIMIT: u64 = (flow::MAX_BYTES + 16384 + MAX_PATCH_BYTES) as u64;
    let mut input = io::stdin().lock().take(LIMIT + 1);
    if cancel_stdin {
        input.read_until(b'\n', &mut bytes)?;
        if !bytes.ends_with(b"\n") {
            return Err(invalid(
                "Expected one line followed by an open cancellation channel",
            ));
        }
    } else {
        input.read_to_end(&mut bytes)?;
    }
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("Lab request too large"));
    }
    let req: Value =
        serde_json::from_slice(&bytes).map_err(|_| invalid("Expected JSON on stdin"))?;
    Ok((req, bytes))
}

fn lab_config(mut runtime: Value) -> String {
    for node in runtime["nodes"].as_array_mut().unwrap() {
        if node["kind"] == "model" {
            node["config"] = json!({"provider":"fake","model":"fake"});
        }
    }
    runtime.to_string()
}

pub(crate) fn interpreter(project: &Path) -> Option<PathBuf> {
    let python = absolute_env("AI_INFRA_LAB_PYTHON").or_else(|| {
        absolute_env("HOME").map(|h| h.join(".local/share/ai-infra-langgraph/venv/bin/python"))
    });
    python.filter(|p| p.is_file() && !p.starts_with(project))
}

fn missing() -> crate::Error {
    error(
        "LAB_PYTHON",
        "Install the LangGraph Lab Python environment first",
    )
}

// Keep this directory alive until the child has stopped. Python -I avoids
// accidental imports from the workspace. It does not sandbox trusted code.
fn runner(
    project: &Path,
    data: &Path,
    template: &str,
    files: BTreeMap<String, String>,
    interpreter: Option<PathBuf>,
) -> Result<(tempfile::TempDir, Command)> {
    let python = interpreter.ok_or_else(missing)?;
    init_store(data, project)?;
    let stage = tempfile::Builder::new()
        .prefix("langgraph-lab-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")?;
    fs::create_dir(stage.path().join("agent"))?;
    for (name, body) in files {
        fs::write(stage.path().join(name), body)?;
    }
    let runner = if template == "flow" {
        fs::write(
            stage.path().join("flow_debug.py"),
            include_str!("../lab/flow_debug.py"),
        )?;
        fs::write(
            stage.path().join("flow_debug_state.py"),
            include_str!("../lab/flow_debug_state.py"),
        )?;
        include_str!("../lab/flow_runner.py")
    } else {
        include_str!("../lab/runner.py")
    };
    fs::write(stage.path().join("runner.py"), runner)?;
    let mut command = Command::new(python);
    command
        .env_clear()
        .env("LANG", "C.UTF-8")
        .current_dir(stage.path())
        .args(["-I", "-B", "runner.py"])
        .arg(data)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok((stage, command))
}

pub fn cli(args: Vec<String>) -> Result<Value> {
    match args.as_slice() {
        [flag] if flag == "--requirements" => {
            print!(
                "{}{}",
                include_str!("../templates/flow/requirements.lock"),
                include_str!("../lab/deepseek.lock")
            );
            return Ok(Value::Null);
        }
        [flag] if flag == "--postgres-requirements" => {
            print!("{}", include_str!("../lab/postgres.lock"));
            return Ok(Value::Null);
        }
        [flag] if flag == "--knowledge-requirements" => {
            print!(
                "{}{}",
                include_str!("../lab/postgres.lock"),
                include_str!("../lab/knowledge.lock")
            );
            return Ok(Value::Null);
        }
        [flag] if flag == "--help" || flag == "-h" => {
            println!("{HELP}");
            return Ok(Value::Null);
        }
        _ => (),
    }
    let project = match args.as_slice() {
        [] => project::root(None, None)?,
        [flag, path] if flag == "--project" => project::root(Some(&json!(path)), None)?,
        _ => return Err(invalid(HELP)),
    };
    let (mut req, mut bytes) = request(false)?;
    let template = match req["template"].as_str() {
        Some("flow") => "flow",
        _ if bytes.len() > 16384 => return Err(invalid("Lab request too large")),
        Some("tool-loop") => "tool-loop",
        Some("review-team") => "review-team",
        _ => return Err(invalid("Unknown lab template")),
    };
    let mut files = builder::runtime_sources(template);
    if template == "flow" && req == json!({"template": "flow", "action": "source"}) {
        return Ok(json!({"source": files}));
    }
    let interpreter = interpreter(&project);
    let data = if template == "flow" {
        let fields = req.as_object_mut().unwrap();
        let spec = fields
            .remove("spec")
            .ok_or_else(|| invalid("Missing flow spec"))?;
        if !matches!(
            fields.get("action").and_then(Value::as_str),
            Some("threads" | "start" | "status" | "resume" | "recover" | "fork")
        ) || !valid_review_fields(fields)
            || fields.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "template"
                        | "action"
                        | "thread_id"
                        | "parent_id"
                        | "question"
                        | "interrupt_id"
                        | "revision"
                        | "decision"
                        | "edited_text"
                        | "comment"
                )
            })
        {
            return Err(invalid("Unknown flow lab action or field"));
        }
        flow::validate(&spec)?;
        let runtime = flow::runtime(&spec);
        if flow::python::has_actions(&runtime) {
            return Err(invalid("Python nodes need a reviewed project revision"));
        }
        // Separate histories by the original execution plan. Layout changes
        // retain checkpoints, changing a provider or instruction starts anew.
        let key = builder::digest(runtime.to_string());
        let data = store(&project, &format!("flow-v1-{key}"))?;
        if req["action"] == "threads" {
            return Ok(json!({"threads":threads(&data, &project)?, "live":interpreter.is_some()}));
        }
        builder::generate_state(&mut files, &runtime);
        files.insert("agent.json".into(), lab_config(runtime));
        bytes = req.to_string().into_bytes();
        data
    } else {
        store(&project, template)?
    };
    // Workbench ports (and hence localStorage origins) change on restart.
    // Keep eight independent markers shared by both templates and hosts.
    let progress = data.with_file_name("progress-v1");
    if req["action"] == "complete" {
        let Some(index @ 0..=7) = req["lesson"].as_u64() else {
            return Err(invalid("Invalid lesson"));
        };
        init_store(&progress, &project)?;
        let path = progress.join(index.to_string());
        match fs::File::create_new(path) {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        return Ok(json!({"lesson": index}));
    }
    if req["action"] == "lesson" {
        let demo: Value = serde_json::from_str(include_str!("../lab/recordings.json"))
            .map_err(|_| invalid("Invalid lab recording"))?;
        let completed: Vec<_> = (0..8)
            .filter(|i| progress.join(i.to_string()).is_file())
            .collect();
        return Ok(json!({
            "source": files, "runner": include_str!("../lab/runner.py"),
            "demo": demo[template], "live": interpreter.is_some(),
            "completed": completed,
            "threads": threads(&data, &project)?,
        }));
    }
    let (_stage, mut command) = runner(&project, &data, template, files, interpreter)?;
    let mut child = command.spawn().map_err(|_| missing())?;
    let sent = child.stdin.take().unwrap().write_all(&bytes);
    let output = child.wait_with_output()?;
    if sent.is_err() || !output.status.success() {
        return Err(error(
            "LAB_RUNTIME",
            "Check Python and the LangGraph Lab dependencies",
        ));
    }
    let result: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| error("LAB_RUNTIME", "Missing lab response"))?;
    if let Some(message) = result["error"].as_str() {
        return Err(error("LAB_ACTION", message));
    }
    Ok(result)
}

const LIVE_HELP: &str = r#"langgraph-builder (flow-live | flow-lab-live) --project DIR [--cancel-stdin]
Read one JSON document from stdin (template: flow, spec: visual flow).
Actions: threads, status, start, resume, recover, edit. All except threads require
thread_id. Only flow-live start, resume and recover accept and require api_key.
They can make paid requests to DeepSeek. Never put credentials in the drawing.
flow-lab-live uses fake models and also supports fork (parent_id, question).
Both live modes accept branch-state (thread_id, step = number of committed
trace rows, optional before=true for calls inside a parallel step) and
branch (new thread_id, parent_id, step, checkpoint_id, patch,
optional scope). Only branch can call the model, branch-state reads a snapshot.
Start takes question. Resume takes interrupt_id, revision and decision.
For flow reviews, approve can include edited_text. A revise route requires
a comment and accepts edited_text. Reject accepts neither field.
Use "debug":{} on threads and status to access separate debugger histories.
For start add "debug":{"mode":"pause","breakpoints":["agent"]}. Use mode
"continue" to run to the first breakpoint. For recover and resume use "step"
or "continue" with breakpoints and the latest checkpoint_id inside debug.
An edit requires a debugger thread and "debug":{"checkpoint_id":"…",
"patch":{"text":"…"}} with optional scope (node ID). Debugger threads cannot fork.
Editing does not run the next node or require a provider credential.
By default the built-in agent runs. Pass project_revision from flow-project
ONLY for trusted local Python. All actions except threads may run that code
with your user permissions and access to any supplied DeepSeek credential.
Output is NDJSON. With --cancel-stdin send one line and leave stdin open
until completion. Closing it cancels the Python process."#;

pub(crate) fn contains_key(value: &Value, key: &str) -> bool {
    match value {
        Value::String(s) => s.contains(key),
        Value::Array(values) => values.iter().any(|v| contains_key(v, key)),
        Value::Object(fields) => fields
            .iter()
            .any(|(name, v)| name.contains(key) || contains_key(v, key)),
        _ => false,
    }
}

// Validation precedes both staging and diagnostics that could mention a node
// ID. Never accept a key from the document or any command-line flag.
fn valid_thread(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|id| {
        id.len() <= 128
            && id.starts_with(|c: char| c.is_ascii_alphanumeric())
            && id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
    })
}

fn valid_review_fields(fields: &serde_json::Map<String, Value>) -> bool {
    let edited = fields.contains_key("edited_text");
    let comment = fields.contains_key("comment");
    if fields["action"] != "resume" {
        return !edited && !comment;
    }
    let text = |key: &str, max| {
        fields[key]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0') && s.chars().count() <= max)
    };
    if edited && !text("edited_text", 65536) {
        return false;
    }
    match fields.get("decision").and_then(Value::as_str) {
        Some("approve") => !comment,
        Some("reject") => !edited && !comment,
        Some("revise") => comment && text("comment", 2000),
        _ => false,
    }
}

fn valid_checkpoint(id: &Value) -> bool {
    id.as_str().is_some_and(|s| {
        s.len() == 36
            && s.bytes().enumerate().all(|(i, b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                _ => b.is_ascii_hexdigit(),
            })
    })
}

// A breakpoint is a public execution node, never an internal LangGraph
// task or a resource attached to a node. Python checks the active scope,
// checkpoint freshness and the project's editable State fields under lock.
fn valid_debug(action: &str, debug: &Value, spec: &Value) -> bool {
    let Some(fields) = debug.as_object() else {
        return false;
    };
    if matches!(action, "threads" | "status" | "branch-state" | "branch") {
        return fields.is_empty();
    }
    let nodes: BTreeSet<_> = spec["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| !matches!(n["kind"].as_str(), Some("model" | "tool" | "start" | "end")))
        .filter_map(|n| n["id"].as_str())
        .collect();
    let executable = |node: &Value| node.as_str().is_some_and(|id| nodes.contains(id));
    if action == "edit" {
        return fields
            .keys()
            .all(|k| matches!(k.as_str(), "checkpoint_id" | "scope" | "patch"))
            && valid_checkpoint(&debug["checkpoint_id"])
            && fields.get("scope").is_none_or(executable)
            && debug["patch"].as_object().is_some_and(|patch| {
                (1..=32).contains(&patch.len())
                    && patch.keys().all(|key| {
                        key.starts_with(|c: char| c.is_ascii_alphabetic())
                            && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    })
                    && debug["patch"].to_string().len() <= MAX_PATCH_BYTES
            });
    }
    let mode = debug["mode"].as_str();
    let valid_mode = match action {
        "start" => fields.len() == 2 && matches!(mode, Some("pause" | "continue")),
        "recover" | "resume" => {
            fields.len() == 3
                && matches!(mode, Some("step" | "continue"))
                && valid_checkpoint(&debug["checkpoint_id"])
        }
        _ => false,
    };
    valid_mode
        && debug["breakpoints"].as_array().is_some_and(|ids| {
            let mut seen = BTreeSet::new();
            ids.len() <= nodes.len()
                && ids
                    .iter()
                    .all(|id| executable(id) && seen.insert(id.as_str()))
        })
}

fn live_spec(request: &mut Value, deepseek: bool) -> Result<Value> {
    let bad = || invalid("Invalid flow-live request");
    let fields = request.as_object_mut().ok_or_else(bad)?;
    let spec = fields.remove("spec").ok_or_else(bad)?;
    let action = fields
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(bad)?;
    let allowed: &[&str] = match action {
        "threads" | "status" | "recover" => &[],
        "edit" if fields.contains_key("debug") => &[],
        "start" => &["question"],
        "resume" => &["interrupt_id", "revision", "decision"],
        "branch-state" => &["step"],
        "branch"
            if valid_thread(fields.get("parent_id"))
                && fields.get("thread_id") != fields.get("parent_id") =>
        {
            &["parent_id", "step", "checkpoint_id", "patch"]
        }
        "fork" if !deepseek && valid_thread(fields.get("parent_id")) => &["parent_id", "question"],
        _ => return Err(bad()),
    };
    let paid = deepseek && matches!(action, "start" | "resume" | "recover" | "branch");
    if !fields.get("template").is_some_and(|v| v == "flow")
        || (action != "threads" && !valid_thread(fields.get("thread_id")))
        || fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "template"
                    | "action"
                    | "thread_id"
                    | "api_key"
                    | "edited_text"
                    | "comment"
                    | "debug"
            ) && !(action == "branch" && k == "scope")
                && !(action == "branch-state" && k == "before" && fields[k].is_boolean())
                && !allowed.contains(&k.as_str())
        })
        || !valid_review_fields(fields)
        || fields.contains_key("api_key") != paid
        || allowed.iter().any(|k| !fields.contains_key(*k))
    {
        return Err(bad());
    }
    if matches!(action, "start" | "fork")
        && !fields["question"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0') && s.chars().count() <= 512)
    {
        return Err(bad());
    }
    if action == "resume"
        && (!fields["revision"].is_u64()
            || !fields["interrupt_id"]
                .as_str()
                .is_some_and(|s| (1..=128).contains(&s.len())))
    {
        return Err(bad());
    }
    if paid {
        let key = fields["api_key"].as_str().ok_or_else(bad)?;
        if !(1..=4096).contains(&key.len())
            || !key.bytes().all(|c| c.is_ascii_graphic())
            || contains_key(&spec, key)
            || fields
                .iter()
                .any(|(k, v)| k != "api_key" && contains_key(v, key))
        {
            return Err(bad());
        }
    }
    flow::validate(&spec)?;
    if matches!(action, "branch-state" | "branch") && !fields["step"].is_u64() {
        return Err(bad());
    }
    if action == "branch" {
        let mut edit = json!({"checkpoint_id": fields["checkpoint_id"], "patch": fields["patch"]});
        if let Some(scope) = fields.get("scope") {
            edit["scope"] = scope.clone();
        }
        if !valid_debug("edit", &edit, &spec) {
            return Err(bad());
        }
    }
    if fields
        .get("debug")
        .is_some_and(|debug| !valid_debug(action, debug, &spec))
    {
        return Err(bad());
    }
    let runtime = flow::runtime(&spec);
    for node in runtime["nodes"].as_array().unwrap() {
        if deepseek
            && node["kind"] == "model"
            && (node["config"]["provider"] != "deepseek"
                || !matches!(
                    node["config"]["model"].as_str(),
                    Some("deepseek-flash" | "deepseek-v4-pro")
                ))
        {
            return Err(invalid("Expected only supported DeepSeek models"));
        }
    }
    Ok(runtime)
}

// A pidfd identifies this exact runner even if its process ID is reused.
// The parent stays alive to reap it and remove the temporary directory.
// No child mutex is held while waiting for Python output or termination.
fn watch_cancel(child: &Child) -> io::Result<()> {
    let pidfd = pidfd_open(Pid::from_child(child), PidfdFlags::empty())?;
    thread::Builder::new().spawn(move || {
        let _ = io::stdin().read(&mut [0]);
        let _ = pidfd_send_signal(pidfd, Signal::KILL);
    })?;
    Ok(())
}

pub(crate) fn stream_events(
    child: &mut Child,
    request: &Value,
    cancel_stdin: bool,
    extra_events: &[&str],
) -> io::Result<()> {
    if cancel_stdin {
        watch_cancel(child)?;
    }
    serde_json::to_writer(child.stdin.take().unwrap(), request)?;
    let key = request["api_key"].as_str();
    let mut input = BufReader::new(child.stdout.take().unwrap());
    let mut output = io::stdout().lock();
    let mut terminal = false;
    let mut line = Vec::new();
    loop {
        line.clear();
        let size = (&mut input)
            .take(4 * 1024 * 1024)
            .read_until(b'\n', &mut line)?;
        if size == 0 && terminal {
            return Ok(());
        }
        if terminal || !line.ends_with(b"\n") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let event: Value = serde_json::from_slice(&line)?;
        terminal = match event["type"].as_str() {
            Some("result" | "error") => true,
            Some(
                "node_start" | "node_end" | "branch_wait" | "approval_draft" | "call_start"
                | "token" | "call_end",
            ) => false,
            Some(kind) if extra_events.contains(&kind) => false,
            _ => return Err(io::ErrorKind::InvalidData.into()),
        };
        if key.is_some_and(|k| contains_key(&event, k)) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&line)?;
        output.flush()?;
    }
}

pub fn live(args: Vec<String>, deepseek: bool) -> Result<Value> {
    let (path, cancel_stdin) = match args.as_slice() {
        [flag] if flag == "-h" || flag == "--help" => {
            println!("{LIVE_HELP}");
            return Ok(Value::Null);
        }
        [flag, path] if flag == "--project" => (path, false),
        [flag, path, cancel] if flag == "--project" && cancel == "--cancel-stdin" => (path, true),
        [cancel, flag, path] if flag == "--project" && cancel == "--cancel-stdin" => (path, true),
        _ => return Err(invalid(LIVE_HELP)),
    };
    let project = project::root(Some(&json!(path)), None)?;
    let (mut req, _) = request(cancel_stdin)?;
    let revision = req
        .as_object_mut()
        .and_then(|r| r.remove("project_revision"));
    let runtime = live_spec(&mut req, deepseek)?;
    let (mut files, runtime, key) = if let Some(value) = revision {
        let id = value
            .as_str()
            .filter(|s| {
                s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            })
            .ok_or_else(|| invalid("Expected project_revision from flow-project"))?;
        let snapshot = builder::flow_snapshot(&project, &runtime, Some(id))?;
        if let Some(key) = req["api_key"].as_str()
            && (contains_key(&snapshot.runtime, key)
                || snapshot.files.values().any(|text| text.contains(key)))
        {
            return Err(invalid("Remove the API key from the generated project"));
        }
        (
            snapshot.files,
            snapshot.runtime,
            format!("project-{}", snapshot.revision),
        )
    } else {
        if flow::python::has_actions(&runtime) {
            return Err(invalid("Python nodes need a reviewed project revision"));
        }
        let key = builder::digest(runtime.to_string());
        let mut files = builder::runtime_sources("flow");
        builder::generate_state(&mut files, &runtime);
        (files, runtime, key)
    };
    let prefix = match (deepseek, req.get("debug").is_some()) {
        (true, true) => "flow-deepseek-debug-v1",
        (true, false) => "flow-deepseek-v1",
        (false, true) => "flow-debug-v1",
        (false, false) => "flow-v1",
    };
    let data = store(&project, &format!("{prefix}-{key}"))?;
    let python = interpreter(&project);
    if req["action"] == "threads" {
        let result = json!({"type":"result","data":{"threads":threads(&data,&project)?,"live":python.is_some()}});
        writeln!(io::stdout().lock(), "{result}")?;
        return Ok(Value::Null);
    }
    if deepseek {
        files
            .entry("agent.json".into())
            .or_insert_with(|| runtime.to_string());
    } else {
        files.insert("agent.json".into(), lab_config(runtime));
    }
    let (_stage, mut command) = runner(&project, &data, "flow", files, python)?;
    let mode = if deepseek { "deepseek" } else { "lab-live" };
    let mut child = command.arg(mode).spawn().map_err(|_| missing())?;
    let result = stream_events(&mut child, &req, cancel_stdin, &[]);
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if result.is_err() || !status.success() {
        return Err(error(
            "LAB_RUNTIME",
            "Flow execution interrupted or failed. Check project code and Lab dependencies.",
        ));
    }
    Ok(Value::Null)
}
