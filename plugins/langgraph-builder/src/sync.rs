//! Local synchronization of the visual source, runtime JSON and the declarations
//! in graph.py and state.py. Inspection never imports project code.
use super::{
    Generated, MAX_CODE_BYTES, code_text, digest, runtime_sources, unavailable, visual_project,
};
use crate::{
    Result, error,
    flow::{self, python, state},
    invalid, project,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io::Read, path::Path};

const SOURCE: &str = flow::SOURCE;
const CONFIG: &str = "agent.json";
const GRAPH: &str = "agent/graph.py";
const STATE: &str = "agent/state.py";
const FILES: [&str; 4] = [SOURCE, CONFIG, GRAPH, STATE];

type Files = BTreeMap<&'static str, String>;

fn parse(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|_| error("INVALID_JSON", "Expected valid JSON"))
}

fn drawing(name: &str, content: &str) -> Result<Value> {
    let source = parse(content)?;
    flow::validate(&source)?;
    if source["name"] != name {
        return Err(error(
            "SPEC_INVALID",
            "Cannot rename a project by editing the drawing",
        ));
    }
    Ok(source)
}

fn revisions(files: &Files) -> Value {
    Value::Object(
        files
            .iter()
            .map(|(name, body)| (name.to_string(), digest(body).into()))
            .collect(),
    )
}

fn revision(hashes: &Value) -> String {
    digest(hashes.to_string())
}

fn report(project: &Generated, files: &Files, spec: &Value) -> Result<Value> {
    let hashes = revisions(files);
    let mut runtime = runtime_sources("flow");
    runtime.insert(CONFIG.into(), String::new());
    let mut changed = Vec::new();
    for path in runtime.keys() {
        let hash = match hashes.get(path) {
            Some(hash) => hash.clone(),
            None => digest(project::read(&project.dir, path).map_err(|_| unavailable())?).into(),
        };
        if hash != project.manifest["files"][path] {
            changed.push(path);
        }
    }
    Ok(json!({
        "available":true, "spec":spec, "revision":revision(&hashes), "revisions":hashes,
        "changed_files":changed, "graph_edges":python::controlled(&files[GRAPH]),
        "graph_python":python::explicit(&files[GRAPH]), "upgrade":python::can_upgrade(&files[GRAPH])
    }))
}

// On first opening a project we only know the generator's baseline. If
// two files have changed, a canonical comparison alone could mistake a
// deliberate manual reversion for an untouched file. Let the caller compare
// with its own last synchronized revisions or ask which version to use.
fn reconcile(
    source: &Value,
    files: &Files,
    manifest: &Value,
    from_state: Value,
    graph: Option<&Value>,
) -> Result<(Value, Option<&'static str>)> {
    let saved = parse(&files[CONFIG])?;
    let compiled = flow::runtime(source);
    let conflict = || error("SYNC_CONFLICT", "Choose which version to use");
    let json_agrees = flow::same_runtime(&saved, &compiled);
    let python_agrees = match graph {
        Some(data) => &data["spec"] == source,
        None => python::agrees(&compiled, &files[GRAPH]).unwrap_or(false),
    };
    let state_agrees = &from_state == source;
    if json_agrees && python_agrees && state_agrees {
        return Ok((source.clone(), None));
    }
    // The function itself owns the inferred fields. A body-only edit or
    // an older project can refresh this cache even after prior saves. All
    // other settings, including manual rules, must still agree.
    if json_agrees
        && state_agrees
        && let Some(data) = graph
        && data.get("warning").is_none()
        && python::without_inference(source) == python::without_inference(&data["spec"])
    {
        return Ok((data["spec"].clone(), Some(GRAPH)));
    }
    let mut edits = FILES
        .into_iter()
        .filter(|&file| digest(&files[file]) != manifest["files"][file]);
    let edited = edits.next().ok_or_else(conflict)?;
    if edits.next().is_some() {
        return Err(conflict());
    }
    let next = match edited {
        STATE if json_agrees && python_agrees => from_state,
        CONFIG if python_agrees && state_agrees => flow::from_runtime(source, &saved)?,
        GRAPH if json_agrees && state_agrees => python::read(source, &files[GRAPH])?,
        SOURCE => source.clone(),
        _ => return Err(conflict()),
    };
    flow::validate(&next)?;
    Ok((next, Some(edited)))
}

fn inspect(project: &Generated, files: &Files, name: &str) -> Result<Value> {
    let drawing = drawing(name, &files[SOURCE]);
    let mut result = report(project, files, drawing.as_ref().unwrap_or(&Value::Null))?;
    match drawing.and_then(|doc| {
        let (from_state, extra) = state::read_with_extra(&doc, &files[STATE])?;
        result["state_extra"] = extra;
        let graph = if python::explicit(&files[GRAPH]) {
            python::preview(&doc, &files[GRAPH]).ok()
        } else {
            None
        };
        if let Some(data) = &graph {
            result["state_analysis"] = data["state_analysis"].clone();
        }
        reconcile(&doc, files, &project.manifest, from_state, graph.as_ref())
    }) {
        Ok((spec, from)) => {
            result["spec"] = spec;
            if let Some(file) = from {
                result["sync_from"] = json!(file);
            }
        }
        Err(_) => result["conflict"] = json!(true),
    }
    Ok(result)
}

fn apply(name: &str, old: &Files, path: &'static str, content: &str) -> Result<(Files, Value)> {
    let mut source = match path {
        SOURCE => drawing(name, content)?,
        CONFIG => flow::from_runtime(&drawing(name, &old[SOURCE])?, &parse(content)?)?,
        // Validate Python as a pair. An external editor can rename an
        // annotation and its STATE_ACCESS references before either is polled.
        // The declarations in both modules remain byte-for-byte intact.
        GRAPH | STATE => {
            let graph = if path == GRAPH { content } else { &old[GRAPH] };
            let state_text = if path == STATE { content } else { &old[STATE] };
            if python::controlled(&old[GRAPH]) && !python::controlled(graph) {
                return Err(error(
                    "INVALID_GRAPH_CODE",
                    "В graph.py нужна функция configure(graph, step) с объявлениями графа.",
                ));
            }
            let base = drawing(name, &old[SOURCE])?;
            let mut projected = state::read(&base, state_text)?;
            // These references describe the previous schema. Read their
            // current values from graph.py before validating the new names.
            if python::explicit(graph) {
                projected.as_object_mut().unwrap().remove("state_access");
            }
            python::read(&projected, graph)?
        }
        _ => return Err(invalid("Expected a synchronized file")),
    };
    let mut files = old.clone();
    files.insert(path, content.to_owned());
    if matches!(path, SOURCE | CONFIG) {
        // When an external editor already wrote source.flow.json, only
        // agent.json still carries the old inferred bindings for a remap.
        let previous = if path == SOURCE && old[SOURCE] == content {
            parse(&old[CONFIG]).and_then(|saved| flow::from_runtime(&source, &saved))
        } else {
            drawing(name, &old[SOURCE])
        }
        .unwrap_or_else(|_| json!({}));
        let code = python::update_project(&old[GRAPH], &mut source, &previous)?;
        files.insert(GRAPH, code);
        files.insert(STATE, state::update(&old[STATE], &source)?);
    }
    flow::validate(&source)?;
    let runtime = flow::runtime(&source);
    if parse(&files[SOURCE]).ok().as_ref() != Some(&source) {
        files.insert(SOURCE, source.to_string());
    }
    if !parse(&files[CONFIG]).is_ok_and(|v| flow::same_runtime(&runtime, &v)) {
        files.insert(CONFIG, format!("{runtime:#}\n"));
    }
    for text in files.values() {
        code_text(text.as_bytes())?;
    }
    Ok((files, source))
}

pub fn flow_sync(root: &Path, name: &str, input: impl Read) -> Result<Value> {
    let bad = || invalid("Expected {} or a revision, file and UTF-8 content");
    let mut bytes = vec![];
    const LIMIT: usize = 2 * MAX_CODE_BYTES + 4096;
    input.take(LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT {
        return Err(bad());
    }
    let request: Value = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    let fields = request.as_object().ok_or_else(bad)?;
    let hash = |v: &Value| {
        v.as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    };
    let edit = if fields.is_empty() {
        None
    } else {
        if fields.len() == 1
            && (fields.contains_key("preview") || fields.contains_key("preview_state"))
        {
            let preview_state = fields.contains_key("preview_state");
            let code = request[if preview_state {
                "preview_state"
            } else {
                "preview"
            }]
            .as_str()
            .ok_or_else(bad)?;
            code_text(code.as_bytes())?;
            let project = visual_project(root, name)?;
            project.dir.lock_shared()?;
            let data = project::read(&project.dir, SOURCE).map_err(|_| unavailable())?;
            let source = drawing(name, code_text(&data)?)?;
            if preview_state {
                let (spec, extra) = state::read_with_extra(&source, code)?;
                flow::validate(&spec)?;
                return Ok(json!({"spec":spec,"state_extra":extra}));
            }
            if !python::explicit(code) {
                return Err(error(
                    "INVALID_GRAPH_CODE",
                    "Объявите узлы и связи в configure.",
                ));
            }
            return python::preview(&source, code);
        }
        if !hash(&request["revision"])
            || fields.get("file_revision").is_some_and(|v| !hash(v))
            || fields.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "revision" | "file" | "content" | "file_revision"
                )
            })
        {
            return Err(bad());
        }
        let path = FILES
            .into_iter()
            .find(|&s| request["file"] == s)
            .ok_or_else(bad)?;
        let text = request["content"].as_str().ok_or_else(bad)?;
        code_text(text.as_bytes())?;
        Some((path, text))
    };
    let project = match visual_project(root, name) {
        Err(e) if edit.is_none() && e.0["code"] == "TARGET_MISSING" => {
            return Ok(json!({"available":false}));
        }
        result => result?,
    };
    if edit.is_some() {
        project.dir.lock()?;
    } else {
        project.dir.lock_shared()?;
    }
    let mut files = Files::new();
    for path in FILES {
        let bytes = project::read(&project.dir, path).map_err(|_| unavailable())?;
        files.insert(path, code_text(&bytes)?.to_owned());
    }
    let Some((path, content)) = edit else {
        return inspect(&project, &files, name);
    };
    let hashes = revisions(&files);
    if revision(&hashes) != request["revision"]
        || fields
            .get("file_revision")
            .is_some_and(|v| v != &hashes[path])
    {
        return Err(error(
            "STALE_FILE",
            "The project changed since it was opened",
        ));
    }
    let (next, source) = apply(name, &files, path, content)?;
    let mut result = report(&project, &next, &source)?;
    if python::explicit(&next[GRAPH]) {
        result["state_analysis"] = if python::has_actions(&source) {
            python::preview(&source, &next[GRAPH])?["state_analysis"].take()
        } else {
            json!({})
        };
    }
    let (projected, extra) = state::read_with_extra(&source, &next[STATE])?;
    if projected != source {
        return Err(error(
            "INVALID_GRAPH_CODE",
            "Не удалось согласовать поля State и agent/state.py.",
        ));
    }
    result["state_extra"] = extra;
    result["path"] = json!(path);
    result["file_revision"] = result["revisions"][path].clone();
    if fields.contains_key("file_revision") && next[path] != content {
        result["normalized_content"] = json!(next[path]);
    }
    result["changed"] = json!(result["file_revision"] != project.manifest["files"][path]);
    project::replace_set(
        &project.dir,
        FILES.map(|key| (key, files[key].as_str(), next[key].as_str())),
    )?;
    Ok(result)
}
