//! Read an ordinary Python package into a private, bounded snapshot.
//! Only the embedded analyzer and the configured code indexer see the copy.
use crate::{Result, error, invalid, project};
use serde_json::{Value, json};
use std::{
    env, fs,
    fs::File,
    io::Read,
    os::fd::AsRawFd,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

const MAX_FILES: usize = 1200;
const MAX_BYTES: usize = 24 * 1024 * 1024;
const MAX_FILE: usize = 512 * 1024;
const MAX_LOCKFILE: usize = 4 * 1024 * 1024;
// The inspector and the draft preview must run the same detection rules.
// Put the bundled source outside the project snapshot. A single -c argument
// can exceed the platform's argument length limit when including the editor.
fn analyzer(tmp: &Path, edit: bool) -> Result<Command> {
    let path = tmp.join("inspect_project.py");
    // This is the bundled search implementation, outside both source snapshots.
    // Never import a project's (possibly edited) adapter to inspect or preview it.
    fs::write(
        tmp.join("rag_runtime.py"),
        include_str!("../templates/application/rag_runtime.py"),
    )?;
    fs::write(
        tmp.join("agentic_runtime.py"),
        include_str!("../templates/application/agentic_runtime.py"),
    )?;
    fs::write(
        tmp.join("interactive_runtime.py"),
        include_str!("../templates/application/interactive_runtime.py"),
    )?;
    let mut script = [
        include_str!("flow/access_reader.py"),
        include_str!("application.py"),
        include_str!("architecture_discovery.py"),
        include_str!("architecture_detector.py"),
        r#"import runpy
_rag_template = Path(__file__).with_name("rag_runtime.py")
RAG_RUNTIME_SOURCE = _rag_template.read_text(encoding="utf-8")
AGENTIC_RUNTIME_SOURCE = _rag_template.with_name("agentic_runtime.py").read_text(encoding="utf-8")
INTERACTIVE_RUNTIME_SOURCE = _rag_template.with_name("interactive_runtime.py").read_text(encoding="utf-8")
RAG_RUNTIME = runpy.run_path(str(_rag_template))"#,
        include_str!("application_rag.py"),
    ]
    .join("\n");
    if edit {
        script.push('\n');
        script.push_str(include_str!("application_edit.py"));
        script.push_str("\nedit_main()\n");
    } else {
        script.push_str("\nmain()\n");
    }
    fs::write(&path, script)?;
    let mut cmd = Command::new("/usr/bin/python3");
    cmd.args(["-I", "-S"])
        .arg(path)
        .arg(tmp)
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::null());
    Ok(cmd)
}

fn source_name(name: &str) -> bool {
    !name.starts_with('.')
        && !matches!(name, "secrets.py" | "credentials.py" | "private_keys.py")
        && (name.ends_with(".py")
            || matches!(
                name,
                "pyproject.toml"
                    | "langgraph.json"
                    | "requirements.txt"
                    | "README.md"
                    | "uv.lock"
                    | "poetry.lock"
                    | "Pipfile"
            ))
}

fn ignored(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "venv"
                | "env"
                | "__pycache__"
                | "node_modules"
                | "target"
                | "dist"
                | "build"
                | "site-packages"
                | "graphify-out"
                | "secrets"
                | "credentials"
                | "data"
                | "logs"
                | "vendor"
        )
}

fn resource_name(path: &str) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    let Some(name) = parts.last() else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.')
        && ![
            "secret",
            "credential",
            "private_key",
            "api_key",
            "password",
            "token",
        ]
        .iter()
        .any(|part| lower.contains(part))
        && parts[..parts.len() - 1]
            .iter()
            .any(|part| matches!(*part, "prompts" | "resources" | "templates"))
        && [
            ".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".jinja", ".jinja2", ".j2", ".csv",
        ]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn safe_source(path: &str) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    !parts.is_empty()
        && parts.len() <= 32
        && !path.contains(['\\', '\0', '\n', '\r'])
        && parts
            .iter()
            .all(|p| !p.is_empty() && *p != "." && *p != "..")
        && (source_name(parts.last().unwrap()) || resource_name(path))
        && parts[..parts.len() - 1].iter().all(|p| !ignored(p))
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}

fn revision(content: &[u8]) -> String {
    crate::builder::digest(content)
}

struct Snapshot {
    root: File,
    dest: PathBuf,
    files: usize,
    bytes: usize,
    visited: usize,
    skipped: Vec<Value>,
    limited: bool,
}

impl Snapshot {
    fn skip(&mut self, path: &str, reason: &str) {
        if self.skipped.len() < 200 {
            self.skipped.push(json!({"path":path,"reason":reason}));
        }
    }

    fn walk(&mut self, dir: &File, prefix: &str, depth: usize) -> Result<()> {
        if depth > 30 {
            self.skip(prefix, "directory depth limit");
            return Ok(());
        }
        let entries = fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))?;
        let mut names = Vec::new();
        for entry in entries {
            self.visited += 1;
            if self.visited > 40_000 {
                self.limited = true;
                break;
            }
            if let Ok(entry) = entry
                && let Ok(name) = entry.file_name().into_string()
            {
                names.push(name);
            }
        }
        names.sort();
        for name in names {
            if self.files >= MAX_FILES || self.bytes >= MAX_BYTES || self.limited {
                self.limited = true;
                break;
            }
            if ignored(&name) || name.contains(['\\', '\0', '\n', '\r']) {
                continue;
            }
            let path = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if let Ok(Some(child)) = project::directory(dir, &name) {
                fs::create_dir_all(self.dest.join(&path))?;
                self.walk(&child, &path, depth + 1)?;
                continue;
            }
            if !source_name(&name) && !resource_name(&path) {
                continue;
            }
            let Ok(bytes) = project::read(&self.root, &path) else {
                self.skip(&path, "unreadable or unsupported file");
                continue;
            };
            let limit = if matches!(name.as_str(), "uv.lock" | "poetry.lock") {
                MAX_LOCKFILE
            } else {
                MAX_FILE
            };
            if bytes.len() > limit || self.bytes + bytes.len() > MAX_BYTES {
                self.skip(&path, "file size limit");
                continue;
            }
            let target = self.dest.join(&path);
            fs::create_dir_all(target.parent().unwrap())?;
            fs::write(target, &bytes)?;
            self.files += 1;
            self.bytes += bytes.len();
        }
        Ok(())
    }
}

fn snapshot(dir: &File, dest: &Path) -> Result<Snapshot> {
    fs::create_dir(dest)?;
    let mut snapshot = Snapshot {
        root: dir.try_clone()?,
        dest: dest.to_path_buf(),
        files: 0,
        bytes: 0,
        visited: 0,
        skipped: vec![],
        limited: false,
    };
    snapshot.walk(dir, "", 0)?;
    Ok(snapshot)
}

fn snapshot_metadata(snapshot: &Snapshot) -> Value {
    json!({"skipped":snapshot.skipped,"limited":snapshot.limited})
}

pub fn inspect(root: &Path, backend: &str) -> Result<Value> {
    if !matches!(backend, "auto" | "graphify" | "ast" | "import") {
        return Err(invalid("Expected backend auto, graphify, ast or import"));
    }
    let tmp = tempfile::tempdir()?;
    let dir = File::open(root)?;
    let snapshot = snapshot(&dir, &tmp.path().join("source"))?;
    if backend == "import" {
        let bytes = project::read(&dir, "graphify-out/graph.json").map_err(|_| {
            error(
                "GRAPHIFY_IMPORT",
                "Expected graphify-out/graph.json (regular file up to 4 MiB)",
            )
        })?;
        fs::write(tmp.path().join("import.json"), bytes)?;
    }
    let metadata = snapshot_metadata(&snapshot);
    fs::write(tmp.path().join("metadata.json"), metadata.to_string())?;
    // Only the tool configuration from the owner environment is inherited.
    // The analyzer uses absolute paths, an isolated Python interpreter and a private home.
    let mut cmd = analyzer(tmp.path(), false)?;
    cmd.arg(backend)
        .arg(env::current_exe()?.with_file_name("graph-map"))
        .env("PATH", "/usr/local/bin:/usr/bin:/bin");
    for name in ["HOME", "GRAPH_MAP_GRAPHIFY"] {
        if let Some(value) = env::var_os(name) {
            cmd.env(name, value);
        }
    }
    let output = cmd.output().map_err(|_| {
        error(
            "PYTHON_PARSER",
            "Application inspection requires /usr/bin/python3",
        )
    })?;
    if !output.status.success() {
        return Err(error(
            "APPLICATION_ANALYSIS",
            "The static Python analyzer could not finish",
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| error("APPLICATION_ANALYSIS", "Invalid static analyzer result"))
}

pub fn read_source(root: &Path, path: &str) -> Result<Value> {
    if !safe_source(path) {
        return Err(invalid("Expected a supported project-relative source file"));
    }
    let dir = File::open(root)?;
    let bytes = project::read(&dir, path)?;
    if bytes.len() > MAX_FILE {
        return Err(error("FILE_LIMIT", "Source exceeds 512 KiB"));
    }
    let text =
        std::str::from_utf8(&bytes).map_err(|_| error("FILE_ENCODING", "Expected UTF-8 source"))?;
    Ok(json!({"path":path,"revision":revision(&bytes),"content":text}))
}

const MAX_EDIT_REQUEST: usize = 4 * 1024 * 1024;

fn valid_digest(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn validate_edit(request: &Value) -> Result<()> {
    let object = request
        .as_object()
        .ok_or_else(|| invalid("Expected an edit object"))?;
    if object
        .keys()
        .any(|key| !["base_revision", "changes", "action", "plan_id"].contains(&key.as_str()))
        || !valid_digest(&request["base_revision"])
        || request.get("plan_id").is_some_and(|v| !valid_digest(v))
        || (request.get("plan_id").is_some() && request.get("action").is_some_and(|v| !v.is_null()))
    {
        return Err(invalid(
            "Expected revision, drafts and optional edit or reviewed plan ID",
        ));
    }
    let changes = request["changes"]
        .as_array()
        .ok_or_else(|| invalid("Expected file drafts"))?;
    if changes.len() > 40 {
        return Err(invalid("Too many draft files"));
    }
    let mut paths = std::collections::BTreeSet::new();
    let mut total = 0;
    for change in changes {
        let path = change["path"]
            .as_str()
            .filter(|s| safe_source(s))
            .ok_or_else(|| invalid("Unsupported draft path"))?;
        let text = change["content"]
            .as_str()
            .ok_or_else(|| invalid("Expected file text"))?;
        if !change.is_object()
            || change
                .as_object()
                .unwrap()
                .keys()
                .any(|k| !["path", "revision", "content"].contains(&k.as_str()))
            || !paths.insert(path)
            || text.contains('\0')
            || text.len() > MAX_FILE
            || (!change["revision"].is_null() && !valid_digest(&change["revision"]))
            || (change["revision"].is_null() && !path.ends_with(".py"))
        {
            return Err(invalid("Invalid file draft"));
        }
        total += text.len();
    }
    if total > 2 * 1024 * 1024 {
        return Err(invalid("Drafts exceed 2 MiB"));
    }
    if let Some(action) = request.get("action").filter(|v| !v.is_null()) {
        // A 64 KiB collection can expand when encoded as a JSON string.
        let action_limit = match action["kind"].as_str() {
            Some("insert_rag" | "configure_rag" | "rag_preview") => 448 * 1024,
            _ => 32768,
        };
        if !action.is_object()
            || !action["kind"].is_string()
            || !action["graph"].is_string()
            || serde_json::to_string(action)
                .map_err(|_| invalid("Invalid visual edit"))?
                .len()
                > action_limit
        {
            return Err(invalid("Invalid visual edit"));
        }
        if action["kind"] == "add_node"
            && action
                .get("symbol")
                .is_none_or(|v| v.is_null() || v.as_str() == Some(""))
            && !action["path"]
                .as_str()
                .is_some_and(|s| safe_source(s) && s.ends_with(".py"))
        {
            return Err(invalid("Expected a Python module path"));
        }
    }
    Ok(())
}

fn analyze_edit(tmp: &Path, request: &Value, snapshot: &Snapshot) -> Result<Value> {
    fs::write(tmp.join("request.json"), request.to_string())?;
    fs::write(
        tmp.join("metadata.json"),
        snapshot_metadata(snapshot).to_string(),
    )?;
    let output = analyzer(tmp, true)?.output().map_err(|_| {
        error(
            "PYTHON_PARSER",
            "Application editing requires /usr/bin/python3",
        )
    })?;
    if !output.status.success() || output.stdout.len() > 12 * 1024 * 1024 {
        return Err(error(
            "APPLICATION_ANALYSIS",
            "The edit preview could not finish",
        ));
    }
    let result: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| error("APPLICATION_ANALYSIS", "Invalid edit preview"))?;
    if let Some(detail) = result.get("error") {
        return Err(crate::Error(detail.clone()));
    }
    Ok(result)
}

fn inventory(dest: &Path) -> Result<Vec<(String, String)>> {
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, String)>) -> Result<()> {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            if path.is_dir() {
                walk(base, &path, out)?;
            } else {
                let relative = path.strip_prefix(base).unwrap().to_str().unwrap();
                out.push((relative.to_owned(), revision(&fs::read(path)?)));
            }
        }
        Ok(())
    }
    let mut result = Vec::new();
    walk(dest, dest, &mut result)?;
    result.sort();
    Ok(result)
}

fn snapshot_revision(dest: &Path) -> Result<String> {
    let mut bytes = Vec::new();
    for (path, hash) in inventory(dest)? {
        bytes.extend(path.as_bytes());
        bytes.push(0);
        bytes.extend(hash.as_bytes());
    }
    Ok(revision(&bytes))
}

pub fn current_revision(root: &Path) -> Result<Value> {
    let dir = File::open(root)?;
    let tmp = tempfile::tempdir()?;
    let snap = snapshot(&dir, &tmp.path().join("source"))?;
    Ok(json!({"revision":snapshot_revision(&snap.dest)?}))
}

/// The launch uses exactly the reviewed inventory, never live Python files.
pub fn execution_snapshot(root: &Path, expected: &str) -> Result<tempfile::TempDir> {
    let dir = File::open(root)?;
    let tmp = tempfile::Builder::new()
        .prefix("langgraph-application-")
        .tempdir()?;
    let snap = snapshot(&dir, &tmp.path().join("source"))?;
    if snapshot_revision(&snap.dest)? != expected {
        return Err(error(
            "STALE_APPLICATION",
            "Project revision changed before execution",
        ));
    }
    if snap.limited || !snap.skipped.is_empty() {
        return Err(error(
            "APPLICATION_INCOMPLETE",
            "Project snapshot is incomplete. Inspect the skipped files or choose a smaller package.",
        ));
    }
    Ok(tmp)
}

pub fn edit(root: &Path, input: impl Read) -> Result<Value> {
    let mut bytes = Vec::new();
    input
        .take(MAX_EDIT_REQUEST as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_EDIT_REQUEST {
        return Err(invalid("Edit request too large"));
    }
    let request: Value =
        serde_json::from_slice(&bytes).map_err(|_| invalid("Invalid edit JSON"))?;
    validate_edit(&request)?;
    let dir = File::open(root)?;
    let applying = request.get("plan_id").is_some();
    if applying {
        dir.lock()?;
    }
    let tmp = tempfile::tempdir()?;
    let base = snapshot(&dir, &tmp.path().join("source"))?;
    let mut result = analyze_edit(tmp.path(), &request, &base)?;
    if applying {
        if result["plan_id"] != request["plan_id"] {
            return Err(error(
                "STALE_PLAN",
                "Preview this exact set of changes before applying",
            ));
        }
        // Confirm the read set as well as the write set. The second snapshot
        // detects new/deleted modules and unrelated edits since planning.
        let current = snapshot(&dir, &tmp.path().join("current"))?;
        if inventory(&base.dest)? != inventory(&current.dest)? {
            return Err(error(
                "STALE_APPLICATION",
                "Project files changed while planning",
            ));
        }
        let mut files = Vec::new();
        for change in result["changes"]
            .as_array()
            .ok_or_else(|| invalid("Invalid edit result"))?
        {
            let name = change["path"]
                .as_str()
                .filter(|s| safe_source(s))
                .ok_or_else(|| invalid("Unsupported changed file"))?;
            let content = change["content"]
                .as_str()
                .filter(|s| s.len() <= MAX_FILE && !s.contains('\0'))
                .ok_or_else(|| invalid("Invalid updated source"))?;
            let old = if change["revision"].is_null() {
                None
            } else {
                Some(fs::read_to_string(base.dest.join(name))?)
            };
            files.push((name, old, content));
        }
        project::replace_application_set(
            &dir,
            files
                .iter()
                .map(|(name, old, new)| (*name, old.as_deref(), *new)),
        )?;
        result["applied"] = json!(true);
    }
    Ok(result)
}
