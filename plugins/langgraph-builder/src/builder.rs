use crate::{Error, Result, VERSION, error, flow, project, spec};
use rustix::fs::{Mode, mkdirat};
use rustix::io::Errno;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};

const MANIFEST: &str = ".langgraph-builder.json";
const MAX_CODE_BYTES: usize = 1536 * 1024;
#[path = "sync.rs"]
mod sync;
pub use sync::flow_sync;
// Embed only the published inventory. Local Python caches and developer
// configuration in a template directory must never enter a distribution.
macro_rules! templates {
    ($group:literal, $($path:literal),+ $(,)?) => {
        &[$(($path, include_str!(concat!("../templates/", $group, "/", $path)))),+]
    };
}
const COMMON: &[(&str, &str)] = templates!(
    "common",
    ".gitignore",
    "agent/__init__.py",
    "agent/__main__.py",
    "agent/model.py",
    "agent/runtime.py",
    "pyproject.toml",
    "requirements.lock",
    "tests/__init__.py",
    "tests/test_runtime.py",
);
const SERVER: &[(&str, &str)] = templates!(
    "common",
    "agent/api.py",
    "agent/queue.py",
    "agent/worker.py",
    "server.lock",
    "SERVER.md",
    "tests/test_api.py",
);
const TEAM: &[(&str, &str)] = templates!(
    "review-team",
    "README.md",
    "agent/adapters.py",
    "agent/graph.py",
    "agent/nodes.py",
    "agent/reviewers.py",
    "agent/state.py",
    "tests/test_team.py",
);
const TOOL_LOOP: &[(&str, &str)] = templates!(
    "tool-loop",
    "README.md",
    "agent/adapters.py",
    "agent/graph.py",
    "agent/nodes.py",
    "agent/state.py",
    "agent/tools.py",
    "tests/test_loop.py",
);

const FLOW: &[(&str, &str)] = templates!(
    "flow",
    "README.md",
    "agent/adapters.py",
    "agent/graph.py",
    "agent/groups.py",
    "agent/nodes.py",
    "agent/state.py",
    "agent/tools.py",
    "pyproject.toml",
    "requirements.lock",
    "tests/test_runtime.py",
);

pub(crate) fn digest(bytes: impl AsRef<[u8]>) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for b in Sha256::digest(bytes) {
        write!(hex, "{b:02x}").unwrap();
    }
    hex
}

pub(crate) fn render(template: &str, name: &str, version: &str) -> BTreeMap<String, String> {
    let specific = match template {
        "review-team" => TEAM,
        "tool-loop" => TOOL_LOOP,
        "flow" => FLOW,
        _ => unreachable!("only validated templates are rendered"),
    };
    // Keep checking projects created with the original local-only templates.
    let server = if version == "0.1.0" { &[][..] } else { SERVER };
    COMMON
        .iter()
        .chain(server)
        .chain(specific)
        .map(|&(rel, body)| (rel.to_owned(), body.replace("__AGENT_NAME__", name)))
        .collect()
}

fn fingerprint(root: &Path, manifest: &Value) -> String {
    digest(
        json!([
            root,
            manifest["builder_version"],
            manifest["name"],
            manifest["template"],
            manifest["files"]
        ])
        .to_string(),
    )
}

pub struct Plan<'a> {
    root: &'a Path,
    name: &'a str,
    runtime: Value,
    files: BTreeMap<String, String>,
    id: String,
}

impl<'a> Plan<'a> {
    pub fn new(root: &'a Path, source: &'a Value) -> Self {
        let name = source["name"].as_str().unwrap();
        let runtime = if source.get("flow_version").is_some() {
            flow::runtime(source)
        } else {
            source.clone()
        };
        let template = runtime["template"].as_str().unwrap();
        let mut files = render(template, name, VERSION);
        if template == "flow" {
            let graph = flow::python::generate(&files["agent/graph.py"], &runtime);
            files.insert("agent/graph.py".into(), graph);
            generate_state(&mut files, &runtime);
            // Keep the downloadable document within the same byte limit as
            // the editor. Its digest participates in plan_id, not runtime state.
            files.insert(flow::SOURCE.into(), source.to_string());
        }
        files.insert("agent.json".into(), format!("{runtime:#}\n"));
        let sums: BTreeMap<_, _> = files
            .iter()
            .map(|(path, text)| (path, digest(text)))
            .collect();
        let mut manifest =
            json!({"builder_version":VERSION,"template":template,"name":name,"files":sums});
        let id = fingerprint(root, &manifest);
        manifest["plan_id"] = json!(id);
        files.insert(MANIFEST.into(), format!("{manifest:#}\n"));
        Self {
            root,
            name,
            runtime,
            files,
            id,
        }
    }

    fn target(&self) -> PathBuf {
        self.root.join("agents").join(self.name)
    }

    fn matches(&self, dir: &File) -> bool {
        self.files.iter().all(|(path, body)| {
            project::read(dir, path).is_ok_and(|bytes| bytes == body.as_bytes())
        })
    }

    pub fn code(&self, file: Option<&str>) -> Result<Value> {
        if let Some(path) = file {
            let text = self.files.get(path).ok_or_else(unavailable)?;
            let content = code_text(text.as_bytes())?;
            return Ok(json!({"path": path, "content": content, "changed": false}));
        }
        Ok(
            json!({"target": self.target(), "plan_id": self.id, "files": self.files.keys().collect::<Vec<_>>()}),
        )
    }

    pub fn preview(&self) -> Result<Value> {
        let spec = &self.runtime;
        let parent = File::open(self.root)?;
        let mut warnings = Vec::new();
        if let Some(agents) = project::directory(&parent, "agents")?
            && let Some(target) = project::directory(&agents, self.name)?
        {
            if self.matches(&target) {
                warnings.push("This plan has already been created.");
            } else {
                warnings
                    .push("TARGET_CONFLICT: target exists. Creation will preserve it and fail.");
            }
        }
        let mut providers = BTreeSet::new();
        let mut limits = json!({
            "max_attempts":spec["max_attempts"],"timeout_seconds":spec["timeout_seconds"]
        });
        let visual = spec["template"] == "flow";
        let diagram = if visual {
            let mut agents = Vec::new();
            let nodes = spec["nodes"].as_array().unwrap();
            for node in nodes {
                match node["kind"].as_str().unwrap() {
                    kind if flow::is_agent(kind) => agents.push(flow::budget(node)),
                    "model" => {
                        providers.insert(node["config"]["provider"].as_str().unwrap());
                    }
                    _ => (),
                }
            }
            if agents.iter().any(|a| a.get("max_invocations").is_some()) {
                warnings.push("For compound blocks max_rounds applies to each inner agent. max_total_rounds includes all iterations or branches before retries.");
            }
            if flow::has_feedback(spec) {
                limits["max_iterations"] = json!(spec["max_iterations"].as_u64().unwrap_or(10));
                warnings.push("Feedback loops can repeat model calls. Agent budgets apply per visit. max_iterations limits visits to each block in one run.");
            }
            if agents.len() > 1 {
                warnings.push("Each agent has a separate model call budget and private history.");
            }
            if nodes.iter().any(|n| n["kind"] == "fork") {
                warnings.push("Every parallel branch runs. The join waits for all branches, including when it selects only the first or last result. Model calls in each branch can incur charges.");
            }
            if nodes.iter().any(|n| n["kind"] == "approval") {
                warnings
                    .push("An approval node pauses the thread until an explicit human decision.");
            }
            limits["agents"] = json!(agents);
            flow::diagram(spec)
        } else {
            limits["max_rounds"] = spec["max_rounds"].clone();
            providers.insert(spec["model"].as_str().unwrap());
            if spec["template"] == "review-team" {
                warnings.push("Delivery requires human approval. The sample inbox uses SQLite locally or PostgreSQL in server mode.");
                "flowchart TD\n START --> draft\n draft --> facts & policy\n facts & policy --> judge\n judge -->|revise| draft\n judge -->|exhausted| END\n judge -->|pass| approval\n approval -->|reject| END\n approval -->|approve| deliver --> END".to_owned()
            } else {
                "flowchart TD\n START --> model\n model -->|tools within budget| tools --> model\n model -->|answer or exhausted| END".to_owned()
            }
        };
        warnings.push("Optional server mode requires PostgreSQL, an authenticated HTTP API and a separate worker. See SERVER.md.");
        for provider in &providers {
            match *provider {
                "deepseek" => warnings.push("Install the deepseek extra. LangGraph Builder can reuse the shared DeepSeek key or a key for this agent. DEEPSEEK_API_KEY on the worker takes priority. Requests go to DeepSeek."),
                "openai" => warnings.push("Install the openai extra. Save the provider API key in the LangGraph Builder tab or set OPENAI_API_KEY on the worker. Requests go to OpenAI."),
                "chat" => warnings.push("Install the chat extra and configure a model before starting the agent."),
                "fake" if providers.len() == 1 => warnings.push("Deterministic fake model. No model service is contacted."),
                _ => (),
            }
        }
        let mut report = json!({"plan_id":self.id,"target":self.target(),"files":self.files.keys().collect::<Vec<_>>(),
            "diagram":diagram,"warnings":warnings,"limits":limits});
        if visual {
            report["providers"] = json!(providers);
        }
        Ok(report)
    }

    pub fn create(&self, plan_id: &str) -> Result<Value> {
        if self.id != plan_id {
            return Err(error(
                "STALE_PLAN",
                "Plan does not match project, spec or templates. Run plan again.",
            ));
        }
        let root = File::open(self.root)?;
        match mkdirat(&root, "agents", Mode::from_bits_truncate(0o755)) {
            Ok(()) | Err(Errno::EXIST) => (),
            Err(e) => return Err(std::io::Error::from(e).into()),
        }
        let conflict = || {
            error(
                "TARGET_CONFLICT",
                "Existing target differs from the plan. No files replaced.",
            )
        };
        let parent = project::directory(&root, "agents")?.ok_or_else(conflict)?;
        let outcome = project::publish_tree(&parent, self.name, &self.files)?;
        Ok(
            json!({"target":self.target(),"files":self.files.keys().collect::<Vec<_>>(),"outcome":outcome,"plan_id":self.id}),
        )
    }
}

struct Generated {
    dir: File,
    manifest: Value,
    manifest_text: String,
    paths: BTreeSet<String>,
}

fn generated(root: &Path, name: &str) -> Result<Generated> {
    let missing = || error("TARGET_MISSING", "Expected an existing generated project");
    let agents = project::directory(&File::open(root)?, "agents")?.ok_or_else(missing)?;
    let dir = project::directory(&agents, name)?.ok_or_else(missing)?;
    let bad_manifest = || {
        error(
            "MANIFEST_INVALID",
            "Missing, invalid or incompatible .langgraph-builder.json",
        )
    };
    let manifest_text = project::read(&dir, MANIFEST)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or_else(bad_manifest)?;
    let manifest: Value = serde_json::from_str(&manifest_text).map_err(|_| bad_manifest())?;
    let template = manifest["template"].as_str().ok_or_else(bad_manifest)?;
    let version = manifest["builder_version"]
        .as_str()
        .ok_or_else(bad_manifest)?;
    if !matches!(version, "0.1.0" | VERSION)
        || manifest["name"] != name
        || !matches!(template, "review-team" | "tool-loop" | "flow")
        || (template == "flow" && version == "0.1.0")
        || manifest["plan_id"] != fingerprint(root, &manifest)
    {
        return Err(bad_manifest());
    }
    // Only inspect the trusted inventory embedded in this release.
    let mut paths: BTreeSet<_> = render(template, name, version).into_keys().collect();
    paths.insert("agent.json".into());
    if template == "flow" {
        paths.insert(flow::SOURCE.into());
    }
    let hashes = manifest["files"].as_object().ok_or_else(bad_manifest)?;
    if hashes.len() != paths.len()
        || paths.iter().any(|path| {
            !hashes
                .get(path)
                .and_then(Value::as_str)
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        })
    {
        return Err(bad_manifest());
    }
    Ok(Generated {
        dir,
        manifest,
        manifest_text,
        paths,
    })
}

fn unavailable() -> Error {
    error(
        "FILE_UNAVAILABLE",
        "Expected a generated UTF-8 text file up to 1.5 MiB",
    )
}

fn code_text(bytes: &[u8]) -> Result<&str> {
    // Text may double in size when escaped for the host's 4 MiB JSON channel.
    let content = std::str::from_utf8(bytes).map_err(|_| unavailable())?;
    if content.len() > MAX_CODE_BYTES
        || content
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
    {
        return Err(unavailable());
    }
    Ok(content)
}

fn visual_project(root: &Path, name: &str) -> Result<Generated> {
    let project = generated(root, name)?;
    if project.manifest["template"] != "flow" {
        return Err(error("MANIFEST_INVALID", "Expected a visual flow project"));
    }
    Ok(project)
}

pub fn runtime_sources(template: &str) -> BTreeMap<String, String> {
    let mut files = render(template, "lab", VERSION);
    files.retain(|name, _| {
        name.starts_with("agent/")
            && !matches!(
                name.as_str(),
                "agent/__main__.py" | "agent/api.py" | "agent/queue.py" | "agent/worker.py"
            )
    });
    files
}

/// Only call on a fresh template and a validated visual specification.
/// A saved project always stages the exact bytes that the user reviewed.
pub fn generate_state(files: &mut BTreeMap<String, String>, spec: &Value) {
    if spec.get("state_fields").is_some() {
        let path = "agent/state.py";
        let module = flow::state::generate(&files[path], spec);
        files.insert(path.into(), module);
    }
}

pub struct FlowSnapshot {
    pub files: BTreeMap<String, String>,
    pub runtime: Value,
    pub revision: String,
    changed_files: Vec<String>,
}

/// Read only the runner's compiled-in inventory. The exact bytes checked
/// here are staged privately, so subsequent project edits cannot be imported.
pub fn flow_snapshot(root: &Path, runtime: &Value, expected: Option<&str>) -> Result<FlowSnapshot> {
    let stale = || error("STALE_PROJECT", "Project changed since it was reviewed");
    let project = match visual_project(root, runtime["name"].as_str().unwrap()) {
        Err(e) if expected.is_some() && e.0["code"] == "TARGET_MISSING" => return Err(stale()),
        result => result?,
    };
    project.dir.lock_shared()?;
    let mut files = runtime_sources("flow");
    files.insert("agent.json".into(), String::new());
    let mut hashes = BTreeMap::new();
    let mut changed_files = Vec::new();
    for (path, body) in &mut files {
        let bytes = project::read(&project.dir, path).map_err(|_| unavailable())?;
        *body = code_text(&bytes)?.to_owned();
        let hash = digest(&bytes);
        if hash != project.manifest["files"][path] {
            changed_files.push(path.clone());
        }
        hashes.insert(path, hash);
    }
    let revision = digest(serde_json::to_vec(&hashes).unwrap());
    if expected.is_some_and(|id| id != revision) {
        return Err(stale());
    }
    let mismatch = || {
        error(
            "PROJECT_MISMATCH",
            "Project agent.json does not match the canvas",
        )
    };
    let saved: Value = serde_json::from_str(&files["agent.json"]).map_err(|_| mismatch())?;
    let rules = runtime["state_access"].as_object();
    if rules.is_some_and(|access| {
        !files["agent/graph.py"]
            .lines()
            .any(|line| line.starts_with("def _state_input("))
            || (access.values().any(|rule| rule["inferred"] == true)
                && !files["agent/graph.py"].contains("access.get(\"inferred\")"))
    }) {
        return Err(error(
            "STATE_ACCESS_UPGRADE",
            "Обновите agent/graph.py для выполнения узлов с настройками State.",
        ));
    }
    let current_graph = files["agent/graph.py"]
        .lines()
        .any(|line| line.starts_with("def _apply_review("));
    let current_runtime = files["agent/runtime.py"]
        .lines()
        .any(|line| line.starts_with("def valid_decision("));
    if (flow::has_revisions(runtime) && !current_graph)
        || (current_graph
            && !current_runtime
            && runtime["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["kind"] == "approval"))
    {
        return Err(error(
            "REVIEW_UPGRADE",
            "Update agent/graph.py and agent/runtime.py to edit reviews",
        ));
    }
    if flow::python::needs_upgrade(runtime, &files["agent/graph.py"]) {
        return Err(error(
            "PARALLEL_UPGRADE",
            "Update agent/graph.py to run parallel branches",
        ));
    }
    if flow::has_branch_approvals(runtime)
        && !files["agent/runtime.py"].contains("def _approval_requests(")
    {
        return Err(error(
            "APPROVAL_UPGRADE",
            "Update agent/runtime.py to resume individual branches",
        ));
    }
    if !flow::python::agrees(runtime, &files["agent/graph.py"]).map_err(|_| mismatch())?
        || !flow::state::agrees(runtime, &files["agent/state.py"]).map_err(|_| mismatch())?
    {
        return Err(mismatch());
    }
    // Never let an old project's prompts silently replace a new canvas draft.
    // The original agent.json hash ignores layout and labels.
    if !flow::same_runtime(runtime, &saved)
        && (digest(format!("{runtime:#}\n")) != project.manifest["files"]["agent.json"]
            || !flow::prompt_edits_only(runtime, &saved))
    {
        return Err(mismatch());
    }
    Ok(FlowSnapshot {
        files,
        runtime: saved,
        revision,
        changed_files,
    })
}

pub fn flow_project(root: &Path, runtime: &Value) -> Result<Value> {
    match flow_snapshot(root, runtime, None) {
        Ok(snapshot) => Ok(json!({
            "available":true, "revision":snapshot.revision, "changed_files":snapshot.changed_files,
        })),
        Err(e) if e.0["code"] == "TARGET_MISSING" => Ok(json!({"available":false})),
        Err(e) => Err(e),
    }
}

pub fn flow_code(root: &Path, name: &str, file: Option<&str>) -> Result<Value> {
    let Generated {
        dir,
        manifest,
        manifest_text,
        mut paths,
    } = visual_project(root, name)?;
    dir.lock_shared()?;
    let Some(file) = file else {
        paths.insert(MANIFEST.into());
        return Ok(
            json!({"target": root.join("agents").join(name), "plan_id": manifest["plan_id"], "files": paths}),
        );
    };
    let (bytes, original) = if file == MANIFEST {
        // The manifest itself has no stored digest. Reuse the validated bytes.
        (
            manifest_text.into_bytes(),
            digest(format!("{manifest:#}\n")),
        )
    } else {
        let path = paths.get(file).ok_or_else(unavailable)?;
        let bytes = project::read(&dir, path).map_err(|_| unavailable())?;
        (bytes, manifest["files"][path].as_str().unwrap().to_owned())
    };
    let content = code_text(&bytes)?;
    let revision = digest(&bytes);
    let mut result = json!({"path":file, "content":content, "revision":revision, "changed":revision != original});
    // Only propose replacing a whole support file for a known, unedited
    // release. The normal editor still checks the exact revision on save.
    let draft = match file {
        "agent/graph.py" => flow::python::upgrade_configured(content),
        "agent/runtime.py" | "agent/queue.py" | "agent/api.py" | "agent/__main__.py" => {
            let previous: &[&str] = match file {
                "agent/runtime.py" => &[
                    "23771dce7941d58268b3c49a31887f87cbdde0fda325f1182a59199644d9bda0",
                    "abeedac55ba74ded3ed2f8edd26bc5829dae43f3d752419a671908e901f77bbe",
                ],
                "agent/queue.py" => &[
                    "ed86f463d7e0dbc37631b20d6395988f0ff0de2198fc0468b933cb851e709d53",
                    "9c6249ce53bfedf76604536a84a9e0fbfd193e5f5641f31e03e935a452b1a577",
                ],
                "agent/api.py" => &[
                    "f862378a3e05c43d0354a6085d4e4b2544a1d12c10120ff1e2cb5194549ddb2b",
                    "25772a3863cb035ed9bcca4cc1a667d6c86d45d5a5227728bf3c174f5132dbe1",
                ],
                _ => &["86932ef6c417be3ce9df823482a81a8763fdc68f256e2c15dfd36ad7551d4671"],
            };
            let normalized = content
                .replace("\r\n", "\n")
                .replace(
                    &format!("FastAPI(title=\"{name}\")"),
                    "FastAPI(title=\"__AGENT_NAME__\")",
                )
                .replace(
                    &format!("description=\"Run {name}\""),
                    "description=\"Run __AGENT_NAME__\"",
                );
            previous
                .contains(&digest(normalized).as_str())
                .then(|| render("flow", name, VERSION).remove(file).unwrap())
        }
        _ => None,
    };
    if let Some(draft) = draft
        && result.to_string().len() + json!(&draft).to_string().len() < 4 * 1024 * 1024 - 64
        && draft.len() <= MAX_CODE_BYTES
    {
        result["upgrade_content"] = draft.into();
    }
    Ok(result)
}

pub fn flow_save(
    root: &Path,
    name: &str,
    file: &str,
    revision: &str,
    size: Option<usize>,
    input: impl Read,
) -> Result<Value> {
    let project = visual_project(root, name)?;
    if file == MANIFEST {
        return Err(error(
            "FILE_READ_ONLY",
            "The generation manifest is read-only",
        ));
    }
    // Use only compiled-in paths. The original manifest continues to describe
    // the generation baseline even after multiple edits and reversions.
    let path = project.paths.get(file).ok_or_else(unavailable)?;
    let mut bytes = Vec::new();
    input
        .take(MAX_CODE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| unavailable())?;
    if size.is_some_and(|expected| bytes.len() != expected) {
        return Err(unavailable());
    }
    let text = code_text(&bytes)?;
    if path.ends_with(".json") && serde_json::from_str::<Value>(text).is_err() {
        return Err(error("INVALID_JSON", "Expected valid JSON"));
    }
    project::replace(&project.dir, path, &bytes, |old| {
        code_text(old)?;
        if digest(old) != revision {
            return Err(error("STALE_FILE", "The file changed since it was opened"));
        }
        Ok(())
    })?;
    let revision = digest(bytes);
    let changed = revision != project.manifest["files"][path];
    Ok(json!({"path":path, "revision":revision, "changed":changed}))
}

pub fn check(root: &Path, name: &str) -> Result<Value> {
    let Generated {
        dir,
        manifest,
        paths,
        ..
    } = generated(root, name)?;
    dir.lock_shared()?;
    let template = &manifest["template"];
    let mut issues = Vec::new();
    let mut changed = Vec::new();
    let mut compiled = None;
    let mut runtime = None;
    let mut graph = None;
    let mut state = None;
    for path in &paths {
        let Ok(bytes) = project::read(&dir, path) else {
            issues.push(json!({"code":"FILE_UNAVAILABLE","path":path}));
            continue;
        };
        if digest(&bytes) != manifest["files"][path] {
            changed.push(path);
        }
        if template == "flow" && matches!(path.as_str(), "agent/graph.py" | "agent/state.py") {
            match code_text(&bytes) {
                Ok(text) if path == "agent/state.py" => state = Some(text.to_owned()),
                Ok(text) => graph = Some(text.to_owned()),
                Err(_) => issues.push(json!({"code":"INVALID_GRAPH_CODE","path":path})),
            }
        } else if path == flow::SOURCE {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(doc) if doc["name"] == name && flow::validate(&doc).is_ok() => {
                    compiled = Some(flow::runtime(&doc));
                }
                _ => issues.push(json!({"code":"SPEC_INVALID","path":path})),
            }
        } else if path == "agent.json" {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(spec)
                    if spec["name"] == name
                        && &spec["template"] == template
                        && (template == "flow" || spec::validate(&spec).is_ok()) =>
                {
                    runtime = Some(spec);
                }
                _ => issues.push(json!({"code":"SPEC_INVALID","path":path})),
            }
        }
    }
    if let Some(expected) = compiled {
        if runtime.is_some_and(|actual| !flow::same_runtime(&expected, &actual)) {
            issues.push(json!({"code":"FLOW_MISMATCH","path":"agent.json"}));
        }
        if state.is_some_and(|text| !flow::state::agrees(&expected, &text).unwrap_or(false)) {
            issues.push(json!({"code":"FLOW_MISMATCH","path":"agent/state.py"}));
        }
        if graph.is_some_and(|text| !flow::python::agrees(&expected, &text).unwrap_or(false)) {
            issues.push(json!({"code":"FLOW_MISMATCH","path":"agent/graph.py"}));
        }
    }
    let mut report = json!({"target":root.join("agents").join(name),"issues":issues,
        "changed_files":changed,"test_command":"python -B -m unittest discover -s tests -v"});
    if !issues.is_empty() {
        report["code"] = json!("CHECK_FAILED");
        report["message"] = json!("Project is incomplete or invalid");
        return Err(Error(report));
    }
    Ok(report)
}
