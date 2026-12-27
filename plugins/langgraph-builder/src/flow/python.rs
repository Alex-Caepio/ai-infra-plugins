//! Translate explicit LangGraph calls without importing project modules. The
//! isolated AST reader sees only stdin. Generation itself stays Python-free.
use super::{projection, runtime, same_runtime};
use crate::{Error, Result, error};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::io::Write as _;
use std::process::{Command, Stdio};

const CONFIGURE: &str = "def configure(graph, step):\n    pass";
const READER: &str = concat!(
    include_str!("access_reader.py"),
    "\n",
    include_str!("access_writer.py"),
    "\n",
    include_str!("python_ast.py"),
);

pub fn callable(value: &Value) -> bool {
    const RESERVED: &str = "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield";
    value.as_str().is_some_and(|s| {
        s == "lambda"
            || (s.len() <= 128
                && !matches!(
                    s.split('.').next(),
                    Some(
                        "step"
                            | "graph"
                            | "configure"
                            | "build_graph"
                            | "START"
                            | "END"
                            | "StateGraph"
                            | "State"
                            | "Request"
                            | "TEMPLATE"
                            | "MAX_TEXT"
                            | "MAX_ITERATIONS"
                            | "STATE_ACCESS"
                            | "_state_input"
                            | "_state_output"
                            | "_state_access"
                            | "_message_update"
                            | "_builtin_route"
                            | "_route"
                            | "_step"
                            | "_parallel_groups"
                            | "_nested_groups"
                            | "_branch_approval"
                            | "_apply_review"
                            | "_branch_gate"
                            | "_merge_updates"
                            | "_split"
                            | "_join"
                            | "_join_fields"
                            | "_branch_fields"
                            | "_INTERNAL"
                            | "_bind"
                            | "_Bindings"
                            | "_python_step"
                            | "_asyncio"
                            | "_inspect"
                            | "_partial"
                            | "_execute"
                            | "_limits"
                            | "_preview"
                    )
                )
                && s.split('.').all(|part| {
                    part.starts_with(|c: char| c == '_' || c.is_ascii_alphabetic())
                        && part.bytes().all(|c| c == b'_' || c.is_ascii_alphanumeric())
                        && !RESERVED.split_ascii_whitespace().any(|kw| kw == part)
                }))
    })
}

pub fn has_actions(runtime: &Value) -> bool {
    runtime["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|n| n["kind"] == "python" || n["kind"] == "router")
}

pub fn needs_upgrade(spec: &Value, text: &str) -> bool {
    let defines = |name: &str| text.lines().any(|line| line.starts_with(name));
    if spec.get("state_fields").is_some()
        && !defines("def _join_fields(")
        && spec["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["kind"] == "fork")
    {
        return true;
    }
    if !defines("def _branch_approval(") && super::has_branch_approvals(spec) {
        return true;
    }
    if defines("def _nested_groups(") {
        return false;
    }
    let groups = super::parallel_groups(spec);
    !groups.is_empty() && (!defines("def _parallel_groups(") || groups.values().any(|g| g.nested))
}

// An exported drawing carries field names, never the source of a callback.
// When generating a fresh project, give these names editable, typed stubs.
fn stub_update(spec: &Value, rule: &Value) -> String {
    let pairs = rule["writes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| {
            let ty = spec["state_fields"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|f| f["name"] == *name)
                .and_then(|f| f["type"].as_str())
                .unwrap_or("str");
            let value = match ty.split('[').next() {
                Some("int") => "1",
                Some("float") => "1.0",
                Some("bool") => "True",
                Some("list") => "[]",
                Some("dict") => "{}",
                _ => "\"…\"",
            };
            format!("{name}: {value}")
        })
        .collect::<Vec<_>>();
    format!("{{{}}}", pairs.join(", "))
}

fn declaration(spec: &Value) -> String {
    let nodes: BTreeMap<_, _> = spec["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| (n["id"].as_str().unwrap(), n))
        .collect();
    let mut routes: BTreeMap<&str, BTreeMap<&str, &str>> = BTreeMap::new();
    for e in spec["edges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["in"] == "flow")
    {
        routes
            .entry(e["from"].as_str().unwrap())
            .or_default()
            .insert(e["out"].as_str().unwrap(), e["to"].as_str().unwrap());
    }
    let one_end = nodes.values().filter(|n| n["kind"] == "end").count() == 1;
    // A list-valued LangGraph edge waits for every source. An exclusive
    // decision cannot supply all its alternatives. In that case preserve
    // the actual exits to the explicit join and let build_graph wait once
    // per branch, independent of the selected route.
    let barriers: BTreeMap<_, _> = super::parallel_groups(spec)
        .into_iter()
        .filter(|(_, group)| {
            group.tails.iter().all(|tails| {
                tails.len() == 1
                    && routes[tails[0]].get("next") == Some(&group.join)
                    && nodes[tails[0]]["kind"] != "router"
            })
        })
        .collect();
    let static_joins: BTreeSet<_> = barriers.values().map(|g| g.join).collect();
    let reference = |id: &str| match nodes[id]["kind"].as_str() {
        Some("start") => "START".to_owned(),
        Some("end") if one_end => "END".to_owned(),
        _ => json!(id).to_string(),
    };
    let mut result = String::new();
    if let Some(limit) = spec.get("max_iterations") {
        writeln!(result, "MAX_ITERATIONS = {limit}\n\n").unwrap();
    }
    if let Some(rules) = spec["state_access"].as_object()
        && rules.values().any(|rule| rule["inferred"] != true)
    {
        result.push_str("STATE_ACCESS = {\n");
        for (key, rule) in rules.iter().filter(|(_, rule)| rule["inferred"] != true) {
            writeln!(
                result,
                "    {}: {{\"reads\": {}, \"writes\": {}}},",
                json!(key),
                rule["reads"],
                rule["writes"]
            )
            .unwrap();
        }
        result.push_str("}\n\n\n");
    }
    let mut functions = BTreeSet::new();
    for n in nodes.values() {
        let c = &n["config"];
        let rule = &spec["state_access"][n["id"].as_str().unwrap()];
        let (name, value) = match n["kind"].as_str().unwrap() {
            "python" if rule["inferred"] == true => (&c["action"], stub_update(spec, rule)),
            // A restricted callback may have no question input or no text
            // output. Its initial stub must still be a valid partial update.
            "python"
                if spec["state_access"]
                    .get(n["id"].as_str().unwrap())
                    .is_some() =>
            {
                (&c["action"], "{}".to_owned())
            }
            "python" => (
                &c["action"],
                r#"{"text": state.get("text", state["question"])}"#.to_owned(),
            ),
            "router" => (&c["router"], c["branches"][0].to_string()),
            _ => continue,
        };
        let name = name.as_str().unwrap();
        if name != "lambda" && !name.contains('.') && functions.insert(name) {
            writeln!(
                result,
                "def {name}(state):\n    # TODO: замените пример своей логикой."
            )
            .unwrap();
            if rule["inferred"] == true {
                for key in rule["reads"].as_array().unwrap() {
                    writeln!(result, "    state.get({key})  # State · чтение").unwrap();
                }
            }
            writeln!(result, "    return {value}\n\n").unwrap();
        }
    }
    result.push_str("def configure(graph, step):");
    for (&id, n) in &nodes {
        let action = match n["kind"].as_str().unwrap() {
            "start" | "end" | "model" | "tool" | "router" => continue,
            "python" if n["config"]["action"] == "lambda" => "lambda state: {}".to_owned(),
            "python" => n["config"]["action"].as_str().unwrap().to_owned(),
            "fork" => format!("step({}, branches={})", n["id"], n["config"]["branches"]),
            "join" => format!("step({}, merge={})", n["id"], n["config"]["merge"]),
            "approval" => {
                // Emit a quoted literal. Escape the three Unicode line
                // separators treated as newlines by Python's splitlines().
                let prompt = n["config"]["prompt"]
                    .to_string()
                    .replace('\u{85}', "\\u0085")
                    .replace('\u{2028}', "\\u2028")
                    .replace('\u{2029}', "\\u2029");
                format!("step({}, approval={prompt})", n["id"])
            }
            _ => format!("step({})", n["id"]),
        };
        write!(result, "\n    graph.add_node({}, {action})", reference(id)).unwrap();
    }
    // A named Python router has one incoming wire in the editor. Its
    // declaration is the conditional edge of the preceding LangGraph node.
    let mut order: Vec<_> = routes.keys().copied().collect();
    order.sort_by_key(|&key| nodes[key]["kind"] != "start");
    for id in order {
        let outgoing = &routes[id];
        let (router, branches, targets) = match nodes[id]["kind"].as_str().unwrap() {
            "router" => continue,
            "fork" => {
                for port in nodes[id]["config"]["branches"].as_array().unwrap() {
                    write!(
                        result,
                        "\n    graph.add_edge({}, {})",
                        reference(id),
                        reference(outgoing[port.as_str().unwrap()])
                    )
                    .unwrap();
                }
                if let Some(group) = barriers.get(id) {
                    let tails = group
                        .tails
                        .iter()
                        .map(|path| reference(path[0]))
                        .collect::<Vec<_>>();
                    write!(
                        result,
                        "\n    graph.add_edge([{}], {})",
                        tails.join(", "),
                        reference(group.join)
                    )
                    .unwrap();
                }
                continue;
            }
            "condition" => ("_builtin_route".to_owned(), json!(["yes", "no"]), outgoing),
            "approval" if outgoing.contains_key("revise") => (
                "_builtin_route".to_owned(),
                json!(["approve", "reject", "revise"]),
                outgoing,
            ),
            "approval" => (
                "_builtin_route".to_owned(),
                json!(["approve", "reject"]),
                outgoing,
            ),
            _ => {
                let to = outgoing["next"];
                if static_joins.contains(to) {
                    continue;
                }
                if nodes[to]["kind"] != "router" {
                    write!(
                        result,
                        "\n    graph.add_edge({}, {})",
                        reference(id),
                        reference(to)
                    )
                    .unwrap();
                    continue;
                }
                let c = &nodes[to]["config"];
                let path = match c["router"].as_str().unwrap() {
                    "lambda" => format!("lambda state: {}", c["branches"][0]),
                    name => name.to_owned(),
                };
                (path, c["branches"].clone(), &routes[to])
            }
        };
        let pairs = branches
            .as_array()
            .unwrap()
            .iter()
            .map(|k| format!("{k}: {}", reference(targets[k.as_str().unwrap()])))
            .collect::<Vec<_>>()
            .join(", ");
        write!(
            result,
            "\n    graph.add_conditional_edges({}, {router}, {{{pairs}}})",
            reference(id)
        )
        .unwrap();
    }
    result
}

pub fn generate(template: &str, spec: &Value) -> String {
    template.replacen(CONFIGURE, &declaration(spec), 1)
}

pub fn explicit(text: &str) -> bool {
    text.lines()
        .any(|s| s.starts_with("def configure(") || s.starts_with("def configure "))
        || (!text.contains("# BEGIN LANGGRAPH BUILDER")
            && text.contains("StateGraph(")
            && !text.contains("for key, node in nodes.items()"))
}

pub fn controlled(text: &str) -> bool {
    explicit(text) || matches!(projection::python_edges(text), Ok(Some(_)))
}

fn invalid_graph() -> Error {
    error(
        "INVALID_GRAPH_CODE",
        "Проверьте синтаксис Python и вызовы внутри configure.",
    )
}

// -I ignores PYTHON* and project paths. -S disables site hooks. Neither
// source text nor a workspace-controlled executable appears in the argv.
fn analyze(python: &str, spec: &Value, previous: Option<&Value>) -> Result<Value> {
    let desired = previous.map(|_| declaration(spec));
    let input = json!({"code":python,"spec":spec,"desired":desired,"previous":previous});
    run_reader(READER, &input)
}

pub(super) fn run_reader(reader: &str, input: &Value) -> Result<Value> {
    let mut child = Command::new("/usr/bin/python3")
        .args(["-ISB", "-c", reader])
        .current_dir("/")
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| error("PYTHON_PARSER", "Для анализа нужен системный python3."))?;
    let written = child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes());
    let output = child.wait_with_output()?;
    if !output.status.success() || written.is_err() {
        return Err(invalid_graph());
    }
    let data: Value = serde_json::from_slice(&output.stdout).map_err(|_| invalid_graph())?;
    if let Some(message) = data["error"].as_str() {
        return Err(error("INVALID_GRAPH_CODE", message));
    }
    Ok(data)
}

pub fn preview(source: &Value, text: &str) -> Result<Value> {
    let data = analyze(text, &runtime(source), None)?;
    let draft = projection::draft(source, &data["spec"])?;
    let mut result = json!({"spec":draft,"state_analysis":data["state_analysis"]});
    if let Err(problem) = super::validate(&draft) {
        result["warning"] = problem.0["message"].clone();
    }
    Ok(result)
}

pub fn read(source: &Value, text: &str) -> Result<Value> {
    if !explicit(text) {
        if has_actions(source) || source.get("state_access").is_some() {
            return Err(invalid_graph());
        }
        return projection::from_python(source, text);
    }
    let data = analyze(text, &runtime(source), None)?;
    projection::from_runtime(source, &data["spec"])
}

pub fn agrees(spec: &Value, text: &str) -> Result<bool> {
    if !explicit(text) {
        return Ok(!has_actions(spec)
            && spec.get("state_access").is_none()
            && projection::python_edges(text)?.is_none_or(|edges| edges == spec["edges"]));
    }
    let analyzed = analyze(text, spec, None)?;
    // Older projects and untouched generated stubs have no cached summary.
    // Reject a stale summary, but never require editing a function to opt in.
    let inferred = spec["state_access"]
        .as_object()
        .is_some_and(|rules| rules.values().any(|r| r["inferred"] == true));
    Ok(same_runtime(spec, &analyzed["spec"])
        || (!inferred && same_runtime(spec, &without_inference(&analyzed["spec"]))))
}

pub fn without_inference(spec: &Value) -> Value {
    let mut doc = spec.clone();
    if let Some(rules) = doc.get_mut("state_access").and_then(Value::as_object_mut) {
        rules.retain(|_, rule| rule["inferred"] != true);
        if rules.is_empty() {
            doc.as_object_mut().unwrap().remove("state_access");
        }
    }
    doc
}

#[cfg(test)]
pub fn update(text: &str, source: &Value) -> Result<String> {
    update_project(text, &mut source.clone(), source)
}

pub fn update_project(text: &str, source: &mut Value, previous: &Value) -> Result<String> {
    if !explicit(text) {
        if source.get("state_access").is_some() {
            return Err(error(
                "STATE_ACCESS_UPGRADE",
                "Обновите agent/graph.py перед настройкой полей State.",
            ));
        }
        if has_actions(source) {
            return Err(invalid_graph());
        }
        return projection::update_python(text, source);
    }
    let spec = runtime(source);
    let data = analyze(text, &spec, Some(previous))?;
    if !same_runtime(&without_inference(&spec), &without_inference(&data["spec"])) {
        return Err(invalid_graph());
    }
    if let Some(rules) = data["spec"].get("state_access") {
        source["state_access"] = rules.clone();
    } else {
        source.as_object_mut().unwrap().remove("state_access");
    }
    data["code"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(invalid_graph)
}

// Offer an explicit upgrade only when the old generated module is intact,
// excluding the editable FLOW_EDGES assignment. Never discard local code.
pub fn can_upgrade(text: &str) -> bool {
    let Ok(Some((head, _, tail))) = projection::region(text) else {
        return false;
    };
    let template = format!("{head}FLOW_EDGES = []\n{tail}").replace("\r\n", "\n");
    crate::builder::digest(template)
        == "0e906a087e0bede7075cf3babf4b292192ee8712a50f34128619499aed3ea072"
}

/// Older configure projects may contain arbitrary user functions. Only
/// replace a byte-for-byte known engine suffix in the proposed editor draft.
pub fn upgrade_configured(text: &str) -> Option<String> {
    const SPLIT: &str = "def _builtin_route(";
    const TEMPLATE: &str = include_str!("../../templates/flow/agent/graph.py");
    let start = text.find(&format!("\n{SPLIT}"))? + 1;
    if !explicit(&text[..start])
        || !matches!(
            crate::builder::digest(text[start..].replace("\r\n", "\n")).as_str(),
            "c62bc0d8bea8636dea09fc7128f7a6c3799add7a3c370be56f62ac14b67cc9fd"
                | "4edb6d9179c7cbca55df2004bd241c71347e08c0e1cc311dbfcd27a9711b0a0a"
                | "a37a91c08192d1e0b3911fee8bbc0722a4033d23500b56a44c439d5007be65ab"
                | "5b9f22d87a63db5aca4ed3cc7079aa7ad1de09f5be9c68fea87207fdd7c5666d"
                | "55db5cf02cc6af942e081b58c398498aa3875f9cfbe1619d975a27973b63fd3e"
                | "8403c710a757a8fd9a17216c4e38d504259886ead2cdb635c11b8ffb1bca25d2"
                | "e5b3184fb290242b8f08197e2073d7edb98e8b10220b4d89a013f5b8b211abb0"
                | "cc0b5d4d584abd21276d9fe024c56bf9b9197d2cb1b0da6a67c05d1ea4242509"
                | "d2104ea3064c88881eb400ce1126ad48a5993aed9e804c34ef5fcde6a54ad0da"
        )
    {
        return None;
    }
    let tail = &TEMPLATE[TEMPLATE.find(SPLIT)?..];
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    Some(format!("{}{}", &text[..start], tail.replace('\n', newline)))
}
