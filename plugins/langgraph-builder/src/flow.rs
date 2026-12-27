//! Static validation and projection of the editor document. Only validated
//! identifiers, ports and callable references enter generated Python.
//! Layout and labels never enter a checkpoint.
use crate::{Error, Result, error, spec};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt::Write;

pub const MAX_BYTES: usize = 1024 * 1024;
pub const SOURCE: &str = "source.flow.json";

mod projection;
pub mod python;
pub mod state;
pub use projection::{from_runtime, same_runtime};

fn issue(pointer: &str, reason: &str, message: &str) -> Error {
    let mut err = error("SPEC_INVALID", message);
    err.0["pointer"] = json!(pointer);
    err.0["reason"] = json!(reason);
    err
}

fn has_fields(v: &Value, fields: &[&str]) -> bool {
    v.as_object().is_some_and(|obj| {
        obj.len() == fields.len() && fields.iter().all(|field| obj.contains_key(*field))
    })
}

fn text(v: &Value, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.trim().is_empty() && !s.contains('\0') && s.chars().count() <= max)
}

fn valid_id(id: &str) -> bool {
    id.len() <= 64
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
}

pub fn is_agent(kind: &str) -> bool {
    matches!(kind, "agent" | "loop" | "parallel" | "subgraph")
}

/// Compound blocks run a fresh bounded agent at each step or branch.
pub fn budget(node: &Value) -> Value {
    let kind = node["kind"].as_str().unwrap();
    let config = &node["config"];
    let rounds = config["max_rounds"].as_u64().unwrap();
    let mut budget = json!({"id": node["id"], "max_rounds":rounds});
    if kind != "agent" {
        let invocations = if kind == "loop" {
            config["iterations"].as_u64().unwrap()
        } else {
            2
        };
        budget["kind"] = json!(kind);
        budget["max_invocations"] = json!(invocations);
        budget["max_total_rounds"] = json!(rounds * invocations);
    }
    budget
}

fn valid_config(kind: &str, config: &Value) -> bool {
    if is_agent(kind)
        && (!text(&config["instructions"], 2000)
            || !matches!(config["max_rounds"].as_u64(), Some(1..=10)))
    {
        return false;
    }
    match kind {
        "start" | "end" => has_fields(config, &[]),
        "python" => has_fields(config, &["action"]) && python::callable(&config["action"]),
        "router" | "fork" => {
            let fork = kind == "fork";
            let fields_ok = if fork {
                has_fields(config, &["branches"])
            } else {
                has_fields(config, &["router", "branches"]) && python::callable(&config["router"])
            };
            fields_ok
                && config["branches"].as_array().is_some_and(|ports| {
                    let mut keys = BTreeSet::new();
                    let min = if fork { 2 } else { 1 };
                    (min..=8).contains(&ports.len())
                        && ports.iter().all(|v| {
                            v.as_str().is_some_and(|k| {
                                valid_id(k)
                                    && !matches!(k, "model" | "tool")
                                    && !(fork && matches!(k, "next" | "exhausted"))
                                    && keys.insert(k)
                            })
                        })
                })
        }
        "join" => {
            has_fields(config, &["merge"])
                && matches!(config["merge"].as_str(), Some("join" | "first" | "last"))
        }
        "agent" => has_fields(config, &["instructions", "max_rounds"]),
        "loop" => {
            has_fields(
                config,
                &["instructions", "max_rounds", "iterations", "until"],
            ) && matches!(config["iterations"].as_u64(), Some(1..=5))
                && text(&config["until"], 128)
        }
        "parallel" => {
            has_fields(
                config,
                &["instructions", "max_rounds", "second_instructions", "merge"],
            ) && text(&config["second_instructions"], 2000)
                && matches!(config["merge"].as_str(), Some("join" | "first" | "last"))
        }
        "subgraph" => {
            has_fields(
                config,
                &["instructions", "max_rounds", "second_instructions"],
            ) && text(&config["second_instructions"], 2000)
        }
        "model" => {
            has_fields(config, &["provider", "model"])
                && matches!(
                    config["provider"].as_str(),
                    Some("fake" | "deepseek" | "openai" | "chat")
                )
                && config["model"].as_str().is_some_and(|s| {
                    s.len() <= 256
                        && s.starts_with(|c: char| c.is_ascii_alphanumeric())
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"._:/-".contains(&c))
                })
        }
        "tool" => {
            has_fields(config, &["name"])
                && matches!(config["name"].as_str(), Some("lookup" | "calculator"))
        }
        "condition" => {
            has_fields(config, &["field", "operator", "value"])
                && matches!(config["field"].as_str(), Some("question" | "text"))
                && matches!(config["operator"].as_str(), Some("contains" | "equals"))
                && text(&config["value"], 512)
        }
        "approval" => has_fields(config, &["prompt"]) && text(&config["prompt"], 2000),
        "prompt" => {
            has_fields(config, &["template"])
                && text(&config["template"], 2000)
                && !config["template"]
                    .as_str()
                    .unwrap()
                    .replace("{question}", "_")
                    .replace("{text}", "_")
                    .contains(['{', '}'])
        }
        _ => false,
    }
}

struct Block<'a> {
    index: usize,
    id: &'a str,
    kind: &'a str,
    config: &'a Value,
    outputs: BTreeMap<&'a str, &'a str>,
    parents: Vec<&'a str>,
    model: bool,
    tools: BTreeSet<&'a str>,
}

impl<'a> Block<'a> {
    fn from_node(index: usize, node: &'a Value) -> Self {
        Self {
            index,
            id: node["id"].as_str().unwrap_or_default(),
            kind: node["kind"].as_str().unwrap_or_default(),
            config: &node["config"],
            outputs: BTreeMap::new(),
            parents: Vec::new(),
            model: false,
            tools: BTreeSet::new(),
        }
    }

    fn new(index: usize, node: &'a Value) -> Result<Self> {
        let block = Self::from_node(index, node);
        if !has_fields(node, &["id", "kind", "config", "label"]) || !valid_id(block.id) {
            return Err(issue(
                &format!("/nodes/{index}"),
                "invalid_node",
                "Проверьте поля и идентификатор блока.",
            ));
        }
        if !text(&node["label"], 80) {
            return Err(block.problem(
                "label",
                "invalid_label",
                "Задайте название блока до 80 символов.",
            ));
        }
        if !valid_config(block.kind, block.config) {
            return Err(block.problem(
                "config",
                "invalid_config",
                "Проверьте тип блока и его настройки.",
            ));
        }
        Ok(block)
    }

    fn problem(&self, field: &str, reason: &str, message: &str) -> Error {
        let mut err = issue(&format!("/nodes/{}/{}", self.index, field), reason, message);
        err.0["node_id"] = json!(self.id);
        err
    }

    fn port_problem(&self, port: &str, reason: &str, message: &str) -> Error {
        let mut err = self.problem("id", reason, message);
        err.0["port"] = json!(port);
        err
    }

    fn ports(&self) -> Vec<&str> {
        match self.kind {
            "router" | "fork" => self.config["branches"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| p.as_str().unwrap())
                .collect(),
            "condition" => vec!["yes", "no"],
            "approval" => vec!["approve", "reject", "revise"],
            "end" | "tool" | "model" => vec![],
            _ => vec!["next"],
        }
    }

    fn resource(&self) -> bool {
        matches!(self.kind, "tool" | "model")
    }

    fn revision_port(&self, port: &str) -> bool {
        self.kind == "approval" && port == "revise"
    }

    fn reads_text(&self, access: &Value) -> bool {
        // Built-ins read a configured input in place of text. Other fields
        // can be initialized before the first step, e.g. by the debugger.
        let selected = access[self.id]["reads"].as_array();
        if selected.is_some_and(|fields| fields.iter().any(|name| name != "text")) {
            return false;
        }
        self.kind == "approval"
            || self.config["field"] == "text"
            || self.config["template"]
                .as_str()
                .is_some_and(|s| s.contains("{text}"))
    }
}

type Graph<'a> = BTreeMap<&'a str, Block<'a>>;

fn connect<'a>(graph: &mut Graph<'a>, index: usize, edge: &'a Value) -> Result<()> {
    let invalid = || {
        issue(
            &format!("/edges/{index}"),
            "invalid_edge",
            "Соедините существующие блоки через совместимые порты.",
        )
    };
    if !has_fields(edge, &["from", "out", "to", "in"]) {
        return Err(invalid());
    }
    let from = edge["from"].as_str().ok_or_else(invalid)?;
    let to = edge["to"].as_str().ok_or_else(invalid)?;
    let out = edge["out"].as_str().ok_or_else(invalid)?;
    let source = graph.get(from).ok_or_else(invalid)?;
    let target = graph.get(to).ok_or_else(invalid)?;
    if source.resource() {
        if out != source.kind || edge["in"] != out || !is_agent(target.kind) {
            return Err(invalid());
        }
        let config = source.config;
        let agent = graph.get_mut(to).unwrap();
        if out == "model" {
            if agent.model {
                return Err(agent.port_problem(
                    "model",
                    "extra_model",
                    "У агента может быть только одна модель.",
                ));
            }
            agent.model = true;
        } else if !agent.tools.insert(config["name"].as_str().unwrap()) {
            return Err(agent.port_problem(
                "tool",
                "duplicate_tool",
                "Удалите повторное подключение инструмента.",
            ));
        }
        // A resource may be shared by several agents.
        graph.get_mut(from).unwrap().outputs.insert(to, to);
    } else {
        if !source.ports().contains(&out)
            || edge["in"] != "flow"
            || target.resource()
            || target.kind == "start"
        {
            return Err(invalid());
        }
        if source.revision_port(out) && !is_agent(target.kind) && target.kind != "python" {
            return Err(source.port_problem(
                out,
                "invalid_revision",
                "Подключите выход «Доработка» к агенту или узлу Python в этой ветке.",
            ));
        }
        if target.kind == "router"
            && (!target.parents.is_empty() || out != "next" || source.kind == "router")
        {
            return Err(target.problem(
                "id",
                "invalid_router",
                "У роутера должен быть один вход «Далее».",
            ));
        }
        let source = graph.get_mut(from).unwrap();
        if source.outputs.insert(out, to).is_some() {
            return Err(source.port_problem(
                out,
                "extra_output",
                "Оставьте одну стрелку на выходе.",
            ));
        }
        graph.get_mut(to).unwrap().parents.push(from);
    }
    Ok(())
}

pub(super) struct ParallelGroup<'a> {
    pub join: &'a str,
    // One entry per port in declaration order. A conditional path may have
    // several alternative final blocks, only one of which runs per visit.
    pub tails: Vec<Vec<&'a str>>,
    pub nested: bool,
    approvals: bool,
}

/// Only an approval within a branch needs the branch-aware interrupt engine.
/// A separate review after an outer join still works in older projects.
pub fn has_branch_approvals(spec: &Value) -> bool {
    spec["nodes"].as_array().is_some_and(|nodes| {
        nodes.iter().any(|n| n["kind"] == "approval")
            && parallel_groups(spec).values().any(|group| group.approvals)
    })
}

/// A custom router or a fork can also have a port named `revise`.
pub fn has_revisions(spec: &Value) -> bool {
    spec["edges"].as_array().unwrap().iter().any(|e| {
        e["out"] == "revise"
            && spec["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|n| n["id"] == e["from"] && n["kind"] == "approval")
    })
}

/// Reuse the validator's grouping when generating Python from a validated
/// runtime document, where nodes have no labels or layout.
pub(super) fn parallel_groups(spec: &Value) -> BTreeMap<&str, ParallelGroup<'_>> {
    let nodes = spec["nodes"].as_array().unwrap();
    if !nodes.iter().any(|n| n["kind"] == "fork") {
        return BTreeMap::new();
    }
    let mut graph: Graph<'_> = nodes
        .iter()
        .enumerate()
        .map(|(index, n)| {
            let block = Block::from_node(index, n);
            (block.id, block)
        })
        .collect();
    let start = graph.values().find(|b| b.kind == "start").unwrap().id;
    for (index, edge) in spec["edges"].as_array().unwrap().iter().enumerate() {
        connect(&mut graph, index, edge).expect("validated flow edge");
    }
    analyze_groups(&graph, start).expect("validated parallel groups")
}

/// A block belongs to exactly one branch, even on a return visit. Its
/// enclosing fork points to the next outer scope, so a join pops one level
/// by looking up the fork's own branch. No path enumeration is needed.
fn analyze_groups<'a>(
    graph: &Graph<'a>,
    start: &'a str,
) -> Result<BTreeMap<&'a str, ParallelGroup<'a>>> {
    let mut groups = BTreeMap::<&str, ParallelGroup>::new();
    let mut joins = BTreeMap::new();
    let mut scopes = BTreeMap::<&str, Option<(&str, usize)>>::from([(start, None)]);
    let mut ready = VecDeque::from([start]);
    while let Some(id) = ready.pop_front() {
        let block = &graph[id];
        let scope = scopes[id];
        if let Some((fork, _)) = scope {
            if block.kind == "end" {
                return Err(block.problem(
                    "id",
                    "invalid_parallel",
                    "Разместите ответ после объединения всех веток.",
                ));
            }
            if matches!(block.kind, "condition" | "router" | "fork" | "approval") {
                let group = groups.get_mut(fork).unwrap();
                group.nested = true;
                group.approvals |= block.kind == "approval";
            }
        }
        let ports = block.ports();
        if block.kind == "fork" {
            groups.insert(
                id,
                ParallelGroup {
                    join: "",
                    tails: vec![Vec::new(); ports.len()],
                    nested: false,
                    approvals: false,
                },
            );
        }
        for (index, port) in ports.into_iter().enumerate() {
            let Some(&next) = block.outputs.get(port) else {
                continue; // Optional revision port on a review.
            };
            let target = &graph[next];
            let next_scope = if block.kind == "fork" {
                if target.kind == "join" {
                    return Err(block.port_problem(
                        port,
                        "invalid_parallel",
                        "Добавьте хотя бы один шаг в каждую параллельную ветку.",
                    ));
                }
                Some((id, index))
            } else if target.kind == "join" {
                let Some((fork, branch)) = scope else {
                    return Err(target.problem(
                        "id",
                        "invalid_join",
                        "К объединению можно вести только ветки одного разветвления.",
                    ));
                };
                let group = groups.get_mut(fork).unwrap();
                if (!group.join.is_empty() && group.join != target.id)
                    || joins
                        .insert(target.id, fork)
                        .is_some_and(|other| other != fork)
                {
                    return Err(target.problem(
                        "id",
                        "invalid_join",
                        "У каждого разветвления должно быть своё общее объединение.",
                    ));
                }
                group.join = target.id;
                if !group.tails[branch].contains(&id) {
                    group.tails[branch].push(id);
                }
                scopes[fork]
            } else {
                scope
            };
            match scopes.insert(target.id, next_scope) {
                None => ready.push_back(target.id),
                Some(old) if old != next_scope => {
                    return Err(target.problem(
                        "id",
                        "invalid_parallel",
                        "Связь пересекает границу параллельной ветки. Проведите её через общее объединение.",
                    ));
                }
                _ => {}
            }
        }
    }
    for (fork, group) in &groups {
        if let Some(index) = group.tails.iter().position(Vec::is_empty) {
            let block = &graph[fork];
            return Err(block.port_problem(
                block.ports()[index],
                "invalid_parallel",
                "Из ветки нет пути к общему объединению. Добавьте выход из цикла.",
            ));
        }
    }
    if let Some(join) = graph
        .values()
        .find(|b| b.kind == "join" && !joins.contains_key(b.id))
    {
        return Err(join.problem(
            "id",
            "invalid_join",
            "Подключите к объединению ветки одного разветвления.",
        ));
    }
    Ok(groups)
}

// A human may request another draft only along a path that can return to
// this review without requiring a second human to request a revision.
fn returns_to_review(graph: &Graph<'_>, target: &str, review: &str) -> bool {
    let mut pending = vec![target];
    let mut seen = BTreeSet::new();
    while let Some(id) = pending.pop() {
        if id == review {
            return true;
        }
        if seen.insert(id) {
            let block = &graph[id];
            for (&port, &next) in &block.outputs {
                if !block.revision_port(port) {
                    pending.push(next);
                }
            }
        }
    }
    false
}

fn routes(graph: Graph<'_>, start: &str, access: &Value) -> Result<()> {
    for block in graph.values() {
        if block.resource() && block.outputs.is_empty() {
            return Err(block.port_problem(
                block.kind,
                "unused_resource",
                "Подключите ресурс к агенту.",
            ));
        }
        if is_agent(block.kind) && !block.model {
            return Err(block.port_problem(
                "model",
                "missing_model",
                "Подключите модель к агенту.",
            ));
        }
        for port in block.ports() {
            if !block.outputs.contains_key(port) && !block.revision_port(port) {
                return Err(block.port_problem(
                    port,
                    "missing_output",
                    "Соедините выход со следующим шагом.",
                ));
            }
        }
    }

    let groups = analyze_groups(&graph, start)?;
    for review in graph.values().filter(|b| b.kind == "approval") {
        if let Some(target) = review.outputs.get("revise")
            && !returns_to_review(&graph, target, review.id)
        {
            return Err(review.port_problem(
                "revise",
                "invalid_revision",
                "Из шага доработки нужен путь обратно к этому согласованию.",
            ));
        }
    }
    let joins: BTreeMap<_, _> = groups.values().map(|g| (g.join, &g.tails)).collect();
    let mut without_step = BTreeSet::new();
    // At a merge, check every possible state on entry, including the first
    // pass through a loop. Each block has at most four distinct input states.
    let mut seen = BTreeSet::new();
    let mut reached = BTreeSet::new();
    let mut ready = VecDeque::from([(start, false, false)]);
    while let Some((id, has_text, has_step)) = ready.pop_front() {
        if !seen.insert((id, has_text, has_step)) {
            continue;
        }
        reached.insert(id);
        let block = &graph[id];
        if block.reads_text(access) && !has_text {
            return Err(block.problem(
                "config",
                "missing_text",
                "Поле text ещё не задано на одном из путей.",
            ));
        }
        if block.kind == "end" && !has_step {
            return Err(block.problem(
                "id",
                "missing_agent",
                "На каждом пути к ответу нужен агент или шаг Python.",
            ));
        }
        let action = is_agent(block.kind) || block.kind == "python";
        let step = has_step || action || block.kind == "router";
        for &to in block.outputs.values() {
            // A join can be reached without any action only if every
            // parallel branch has an alternative path without an action.
            if !step && let Some(lanes) = joins.get(to) {
                without_step.insert(id);
                if !lanes
                    .iter()
                    .all(|tails| tails.iter().any(|tail| without_step.contains(tail)))
                {
                    continue;
                }
            }
            ready.push_back((
                to,
                has_text || action || matches!(block.kind, "prompt" | "fork" | "join"),
                step,
            ));
        }
    }

    // Walking backwards from every exit also catches a trapped branch
    // when the rest of the graph can still produce an answer.
    let mut exits: VecDeque<_> = graph
        .values()
        .filter(|b| b.kind == "end")
        .map(|b| b.id)
        .collect();
    let mut can_finish = BTreeSet::new();
    while let Some(id) = exits.pop_front() {
        if can_finish.insert(id) {
            exits.extend(graph[id].parents.iter().copied());
        }
    }
    if let Some(block) = graph
        .values()
        .find(|b| b.id != start && reached.contains(b.id) && !can_finish.contains(b.id))
    {
        return Err(block.problem(
            "id",
            "cycle",
            "Из цикла нет пути к ответу. Добавьте условие с выходом к блоку «Ответ».",
        ));
    }
    if let Some(block) = graph
        .values()
        .find(|b| !b.resource() && !reached.contains(b.id))
    {
        return Err(block.problem("id", "unreachable", "Нет пути от начала до блока."));
    }
    Ok(())
}

// These literal type names and reducers are the complete vocabulary allowed
// in generated annotations. A drawing never supplies a Python expression.
fn validate_state_fields(fields: &Value) -> Result<()> {
    const RESERVED: &str = "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield ticket_id question text revision visits iteration fork branch branch_path branches branch_states review last_resume_id route status reason trace metadata interrupt_id constructor prototype";
    let rows = fields
        .as_array()
        .filter(|v| (1..=64).contains(&v.len()))
        .ok_or_else(|| {
            issue(
                "/state_fields",
                "invalid_state_fields",
                "Задайте от 1 до 64 пользовательских полей State или удалите state_fields.",
            )
        })?;
    let mut names = BTreeSet::new();
    for (index, row) in rows.iter().enumerate() {
        let path = format!("/state_fields/{index}");
        let name = row["name"].as_str().unwrap_or_default();
        let lower = name.to_ascii_lowercase();
        if !has_fields(row, &["name", "type", "reducer"])
            || name.len() > 64
            || !name.starts_with(|c: char| c.is_ascii_alphabetic())
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || RESERVED.split_ascii_whitespace().any(|word| name == word)
            || [
                "apikey",
                "api_key",
                "accesskey",
                "access_key",
                "privatekey",
                "private_key",
                "token",
                "password",
                "passwd",
                "secret",
                "credential",
                "authorization",
                "cookie",
            ]
            .iter()
            .any(|word| lower.contains(word))
            || !names.insert(name)
        {
            return Err(issue(
                &path,
                "invalid_state_field",
                "Проверьте имя и свойства поля State. Используйте уникальный идентификатор Python без служебных и секретных полей.",
            ));
        }
        let reducer = row["reducer"].as_str();
        let valid = match row["type"].as_str() {
            Some("list[AnyMessage]") => reducer == Some("add_messages"),
            Some("list") => matches!(reducer, Some("replace" | "add" | "add_messages")),
            Some(
                "str" | "int" | "float" | "list[str]" | "list[int]" | "list[float]" | "list[dict]",
            ) => matches!(reducer, Some("replace" | "add")),
            Some(
                "dict" | "dict[str, str]" | "dict[str, int]" | "dict[str, float]"
                | "dict[str, bool]",
            ) => matches!(reducer, Some("replace" | "merge")),
            Some("bool") => reducer == Some("replace"),
            _ => false,
        };
        if !valid {
            return Err(issue(
                &path,
                "invalid_state_reducer",
                "Выберите поддерживаемый тип поля State и совместимый с ним редьюсер.",
            ));
        }
    }
    Ok(())
}

fn validate_state_access(flow: &Value, graph: &Graph<'_>) -> Result<()> {
    let Some(access) = flow.get("state_access") else {
        return Ok(());
    };
    let problem = |path: &str, message: &str| issue(path, "invalid_state_access", message);
    let rules = access
        .as_object()
        .filter(|rules| (1..=100).contains(&rules.len()))
        .ok_or_else(|| {
            problem(
                "/state_access",
                "Задайте поля State для узлов или удалите state_access.",
            )
        })?;
    let custom: BTreeSet<_> = flow["state_fields"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| row["name"].as_str())
        .collect();
    for (key, rule) in rules {
        let block = graph
            .get(key.as_str())
            .filter(|b| !b.resource() && !matches!(b.kind, "start" | "end"))
            .ok_or_else(|| {
                problem(
                    "/state_access",
                    "В STATE_ACCESS укажите ID исполняемого узла схемы.",
                )
            })?;
        let path = format!("/state_access/{key}");
        let inferred = rule.get("inferred").is_some();
        if inferred && (!matches!(block.kind, "python" | "router") || rule["inferred"] != true) {
            return Err(problem(
                &path,
                "Автоопределение доступно только для функций Python и роутеров.",
            ));
        }
        let keys: &[&str] = if inferred {
            &["reads", "writes", "inferred"]
        } else {
            &["reads", "writes"]
        };
        if !has_fields(rule, keys) {
            return Err(problem(&path, "Укажите только списки reads и writes."));
        }
        for port in ["reads", "writes"] {
            let path = format!("{path}/{port}");
            let fields = rule[port]
                .as_array()
                .filter(|v| v.len() <= custom.len() + 2)
                .ok_or_else(|| problem(&path, "Укажите список имён полей State без повторов."))?;
            if port == "writes" && block.kind == "router" && !fields.is_empty() {
                return Err(problem(
                    &path,
                    "Роутер выбирает переход и не записывает поля State.",
                ));
            }
            let mut seen = BTreeSet::new();
            for (index, field) in fields.iter().enumerate() {
                let name = field.as_str().unwrap_or_default();
                let standard = matches!(name, "question" | "text")
                    && (port == "reads" || block.kind == "python");
                if (!standard && !custom.contains(name)) || !seen.insert(name) {
                    let mut err = problem(
                        &format!("{path}/{index}"),
                        "Поле State отсутствует, повторяется или недоступно узлу. Проверьте функцию и настройки STATE_ACCESS в agent/graph.py.",
                    );
                    err.0["node_id"] = json!(key);
                    return Err(err);
                }
            }
        }
    }
    Ok(())
}

pub fn validate(flow: &Value) -> Result<()> {
    let mut fields = vec!["flow_version", "name", "nodes", "edges", "layout"];
    if let Some(custom) = flow.get("state_fields") {
        validate_state_fields(custom)?;
        fields.push("state_fields");
    }
    if flow.get("state_access").is_some() {
        fields.push("state_access");
    }
    if let Some(limit) = flow.get("max_iterations") {
        if !matches!(limit.as_u64(), Some(1..=50)) {
            return Err(issue(
                "/max_iterations",
                "invalid_max_iterations",
                "Задайте целое число итераций от 1 до 50.",
            ));
        }
        fields.push("max_iterations");
    }
    if !has_fields(flow, &fields) || flow["flow_version"] != 1 || flow.to_string().len() > MAX_BYTES
    {
        return Err(issue(
            "",
            "invalid_flow",
            "Нужна схема flow_version 1 размером до 1 МиБ.",
        ));
    }
    spec::name(flow.get("name"))?;
    let nodes = flow["nodes"]
        .as_array()
        .filter(|v| v.len() <= 100)
        .ok_or_else(|| issue("/nodes", "invalid_nodes", "Нужен список до 100 блоков."))?;
    let edges = flow["edges"]
        .as_array()
        .filter(|v| v.len() <= 200)
        .ok_or_else(|| issue("/edges", "invalid_edges", "Нужен список до 200 связей."))?;
    let layout = flow["layout"]
        .as_object()
        .filter(|v| v.len() == nodes.len())
        .ok_or_else(|| {
            issue(
                "/layout",
                "invalid_layout",
                "Задайте координаты для каждого блока.",
            )
        })?;

    let mut graph = Graph::new();
    for (index, node) in nodes.iter().enumerate() {
        let block = Block::new(index, node)?;
        if graph.contains_key(block.id) {
            return Err(block.problem(
                "id",
                "duplicate_id",
                "Идентификаторы блоков должны быть уникальны.",
            ));
        }
        let valid = layout.get(block.id).is_some_and(|xy| {
            has_fields(xy, &["x", "y"])
                && ["x", "y"]
                    .iter()
                    .all(|&axis| xy[axis].as_f64().is_some_and(|n| n.abs() <= 100_000.0))
        });
        if !valid {
            return Err(issue(
                &format!("/layout/{}", block.id),
                "invalid_position",
                "Проверьте координаты блока.",
            ));
        }
        graph.insert(block.id, block);
    }
    validate_state_access(flow, &graph)?;
    let mut starts = graph.values().filter(|b| b.kind == "start").map(|b| b.id);
    let Some(start) = starts.next().filter(|_| starts.next().is_none()) else {
        return Err(issue(
            "/nodes",
            "invalid_start",
            "Нужен один блок «Начало».",
        ));
    };
    for (index, edge) in edges.iter().enumerate() {
        connect(&mut graph, index, edge)?;
    }
    routes(graph, start, &flow["state_access"])
}

fn sort_edges(edges: &mut [Value]) {
    edges.sort_by(|a, b| {
        let fields = ["from", "out", "to", "in"];
        fields
            .iter()
            .map(|&k| a[k].as_str())
            .cmp(fields.iter().map(|&k| b[k].as_str()))
    });
}

/// Project a validated source document into the configuration interpreted
/// by the Python runtime. Sorting makes editor insertion order immaterial.
pub fn runtime(flow: &Value) -> Value {
    let mut nodes: Vec<_> = flow["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| json!({"id":n["id"], "kind":n["kind"], "config":n["config"]}))
        .collect();
    nodes.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let mut edges = flow["edges"].as_array().unwrap().clone();
    sort_edges(&mut edges);
    let mut spec = json!({"spec_version":1,"name":flow["name"],"template":"flow","max_attempts":3,"timeout_seconds":30,
           "nodes":nodes, "edges":edges});
    for key in ["max_iterations", "state_fields", "state_access"] {
        if let Some(value) = flow.get(key) {
            spec[key] = value.clone();
        }
    }
    spec
}

/// Detect feedback for the plan's cost warning. Removing all sink edges
/// repeatedly leaves a nonempty graph exactly when a cycle exists.
pub fn has_feedback(spec: &Value) -> bool {
    let mut edges: Vec<_> = spec["edges"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["in"] == "flow")
        .map(|e| (e["from"].as_str().unwrap(), e["to"].as_str().unwrap()))
        .collect();
    while !edges.is_empty() {
        let sources: BTreeSet<_> = edges.iter().map(|&(from, _)| from).collect();
        let before = edges.len();
        edges.retain(|(_, to)| sources.contains(to));
        if edges.len() == before {
            return true;
        }
    }
    false
}

/// Allow the project to override text but keep the topology, model choices,
/// tool bindings and execution budgets that the user sees on the canvas.
pub fn prompt_edits_only(runtime: &Value, edited: &Value) -> bool {
    let Some(nodes) = edited["nodes"].as_array() else {
        return false;
    };
    let mut expected = runtime.clone();
    for (node, saved) in expected["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip(nodes)
    {
        if !valid_config(node["kind"].as_str().unwrap(), &saved["config"]) {
            return false;
        }
        for field in ["instructions", "second_instructions", "prompt", "template"] {
            if let Some(text) = saved["config"].get(field) {
                node["config"][field] = text.clone();
            }
        }
    }
    &expected == edited
}

pub fn diagram(flow: &Value) -> String {
    // All interpolated identifiers/port names are strictly validated tokens.
    let mut result = String::from("flowchart LR\n");
    for node in flow["nodes"].as_array().unwrap() {
        let id = node["id"].as_str().unwrap();
        writeln!(
            result,
            " node_{id}[\"{id} · {}\"]",
            node["kind"].as_str().unwrap()
        )
        .unwrap();
    }
    for edge in flow["edges"].as_array().unwrap() {
        let arrow = if edge["in"] == "flow" { "-->" } else { "-.->" };
        writeln!(
            result,
            " node_{} {arrow}|{}| node_{}",
            edge["from"].as_str().unwrap(),
            edge["out"].as_str().unwrap(),
            edge["to"].as_str().unwrap()
        )
        .unwrap();
    }
    result
}
