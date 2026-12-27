//! Convert saved project files back into a visual graph without importing them.
use super::{has_fields, issue, runtime, sort_edges, valid_id, validate};
use crate::{Error, Result, error};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// Compare the complete runtime documents, including their budgets. Node
/// and edge order is an editor choice, not a change to graph semantics.
pub fn same_runtime(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    let mut left = a.clone();
    let mut right = b.clone();
    for doc in [&mut left, &mut right] {
        let Some(nodes) = doc.get_mut("nodes").and_then(Value::as_array_mut) else {
            return false;
        };
        nodes.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        let Some(edges) = doc.get_mut("edges").and_then(Value::as_array_mut) else {
            return false;
        };
        sort_edges(edges);
    }
    left == right
}

// The largest card on the canvas is 246 × 270. Each card rules out at most
// four cells on this grid, so 6 × 100 cells suffice even for a full graph.
fn free_position(occupied: &[(f64, f64)], tall: bool) -> (f64, f64) {
    let (left, top) = occupied
        .iter()
        .copied()
        .reduce(|(x, y), (a, b)| (x.min(a), y.min(b)))
        .unwrap_or((36.0, 60.0));
    let dx = if left > 98_000.0 { -300.0 } else { 300.0 };
    let dy = if tall { 300.0 } else { 180.0 } * if top > 68000.0 { -1.0 } else { 1.0 };
    for cell in 0..600 {
        let x = left + f64::from(cell % 6) * dx;
        let y = top + f64::from(cell / 6) * dy;
        if occupied
            .iter()
            .all(|(a, b)| (x - a).abs() >= 280.0 || (y - b).abs() >= f64::abs(dy) - 16.0)
        {
            return (x, y);
        }
    }
    unreachable!("validated flow has at most 100 blocks")
}

/// Restore editor-only metadata by stable node ID. A runtime edit can
/// add or remove nodes but cannot silently drop fields the canvas lacks.
pub fn from_runtime(source: &Value, edited: &Value) -> Result<Value> {
    let result = draft(source, edited)?;
    validate(&result)?;
    Ok(result)
}

// A lane is a stack of port indices. Pop one level at each join, so
// nested splits fit between their siblings even when a branch loops.
// This also runs on partial drafts before the full validator can run.
fn parallel_positions<'a>(
    nodes: &'a [Value],
    edited: &'a Value,
    origin: Option<(f64, f64)>,
    inline: bool,
) -> BTreeMap<&'a str, (f64, f64)> {
    let mut positions = BTreeMap::new();
    let Some((x, y)) = origin else {
        return positions;
    };
    let Some(start) = nodes
        .iter()
        .find(|n| n["kind"] == "start")
        .and_then(|n| n["id"].as_str())
    else {
        return positions;
    };
    if !nodes.iter().any(|n| n["kind"] == "fork") {
        return positions;
    }
    let by_id: BTreeMap<_, _> = nodes
        .iter()
        .filter_map(|n| Some((n["id"].as_str()?, n)))
        .collect();
    let mut edges = BTreeMap::<&str, Vec<(&str, &str)>>::new();
    for e in edited["edges"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e["in"] == "flow")
    {
        if let (Some(a), Some(p), Some(b)) =
            (e["from"].as_str(), e["out"].as_str(), e["to"].as_str())
            && by_id.contains_key(b)
        {
            edges.entry(a).or_default().push((p, b));
        }
    }
    let mut paths = BTreeMap::new();
    let mut order = Vec::new();
    let mut todo = vec![(start, Vec::<usize>::new(), false)];
    while let Some((id, mut path, done)) = todo.pop() {
        if done {
            order.push(id);
            continue;
        }
        if paths.contains_key(id) {
            continue;
        }
        let n = by_id[id];
        if n["kind"] == "join" {
            path.pop();
        }
        paths.insert(id, path.clone());
        todo.push((id, Vec::new(), true));
        for &(port, dest) in edges.entry(id).or_default().iter().rev() {
            let mut child = path.clone();
            if n["kind"] == "fork"
                && let Some(i) = n["config"]["branches"]
                    .as_array()
                    .and_then(|ports| ports.iter().position(|p| p == port))
            {
                child.push(i);
            }
            todo.push((dest, child, false));
        }
    }
    // Longest forward path determines the column. A return to a node
    // already placed is a feedback edge, not another layout dependency.
    let mut columns = BTreeMap::from([(start, 0)]);
    let mut placed = BTreeSet::new();
    let mut cells = BTreeMap::<_, Vec<_>>::new();
    for id in order.into_iter().rev() {
        placed.insert(id);
        let col = columns[id];
        for &(_, to) in &edges[id] {
            if !placed.contains(to) {
                let target = columns.entry(to).or_default();
                *target = (*target).max(col + 1);
            }
        }
        if id != start && by_id[id]["kind"] != "end" {
            cells.entry((col, &paths[id])).or_default().push(id);
        }
    }
    // Reserve separate rows for mutually exclusive alternatives in one
    // column. A fork and its join sit midway between descendant rows.
    let mut rows = Vec::new();
    for path in paths.values().collect::<BTreeSet<_>>() {
        if paths
            .values()
            .any(|child| child.len() > path.len() && child.starts_with(path))
        {
            continue;
        }
        let height = cells
            .iter()
            .filter(|((_, p), _)| *p == path)
            .map(|(_, ids)| ids.len())
            .max()
            .unwrap_or(1);
        rows.extend(std::iter::repeat_n(path, height));
    }
    let left = if inline { x } else { x - 432.0 };
    let top = y - if inline {
        (rows.len() as f64 - 1.0) * 108.0
    } else {
        rows.len() as f64 * 216.0 + 120.0
    };
    for ((col, path), ids) in cells {
        let first = rows.partition_point(|p| *p < path);
        let span = rows[first..]
            .iter()
            .take_while(|p| p.starts_with(path))
            .count();
        let base = first as f64 + (span as f64 - ids.len() as f64) / 2.0;
        for (i, id) in ids.into_iter().enumerate() {
            let dy = by_id[id]["config"]["branches"]
                .as_array()
                .map_or(0.0, |p| 13.0 * p.len() as f64);
            positions.insert(
                id,
                (
                    left + f64::from(col) * 312.0,
                    top + (base + i as f64) * 216.0 - dy,
                ),
            );
        }
    }
    positions
}

/// A preview may contain unconnected nodes. Never publish this result without
/// validating the complete graph, including reachability and every output.
pub(super) fn draft(source: &Value, edited: &Value) -> Result<Value> {
    validate(source)?;
    let invalid = || {
        issue(
            "",
            "invalid_runtime",
            "Проверьте поля agent.json, имя проекта и лимиты.",
        )
    };
    let original = source["nodes"].as_array().unwrap();
    let mut nodes = edited["nodes"]
        .as_array()
        .filter(|v| v.len() <= 100)
        .ok_or_else(invalid)?
        .clone();
    let mut layout = source["layout"].as_object().unwrap().clone();
    layout.retain(|id, _| nodes.iter().any(|n| n["id"] == id.as_str()));
    nodes.sort_by_key(|n| {
        original
            .iter()
            .position(|old| old["id"] == n["id"])
            .unwrap_or(usize::MAX)
    });
    let tall = nodes
        .iter()
        .any(|n| matches!(n["kind"].as_str(), Some("fork" | "router")));
    // Keep existing positions, but give new Python steps a row above the
    // main path. Otherwise long backward wires cross unrelated old cards.
    let origin = layout
        .values()
        .map(|p| (p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap()))
        .reduce(|(x, y), (a, b)| (x.min(a), y.min(b)));
    let mut slot = 0;
    // A replacement for the starter graph has no custom layout to preserve.
    // Extend its row to fit the group instead of wrapping wires back to END.
    let inline = layout.len() == 2 && nodes.iter().any(|n| n["kind"] == "fork") && {
        let starter: Value = serde_json::from_str(include_str!("../../support.flow.json")).unwrap();
        ["start", "end"]
            .iter()
            .all(|id| layout.get(*id) == Some(&starter["layout"][*id]))
    };
    let parallel = parallel_positions(&nodes, edited, origin, inline)
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect::<BTreeMap<_, _>>();
    if inline && let Some(right) = parallel.values().map(|p| p.0).reduce(f64::max) {
        layout.get_mut("end").unwrap()["x"] = json!(right + 318.0);
    }
    let mut occupied: Vec<_> = layout
        .values()
        .map(|p| (p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap()))
        .collect();
    for n in &mut nodes {
        let id = n["id"]
            .as_str()
            .filter(|id| valid_id(id))
            .ok_or_else(invalid)?;
        let label = if let Some(old) = original.iter().find(|old| old["id"] == id) {
            old["label"].clone()
        } else {
            let candidate = parallel.get(id).copied().filter(|(x, y)| {
                x.abs() <= 100_000.0
                    && y.abs() <= 100_000.0
                    && occupied
                        .iter()
                        .all(|(a, b)| (a - x).abs() >= 280.0 || (b - y).abs() >= 170.0)
            });
            let (x, y) = if let Some(p) = candidate {
                p
            } else if parallel.is_empty()
                && let Some((left, top)) = origin
                && matches!(n["kind"].as_str(), Some("python" | "router" | "approval"))
                && top > -91_000.0
                && left.abs() < 98_000.0
            {
                let x = left - 120.0 + f64::from(slot % 4) * 336.0;
                let y = top - f64::from(slot / 4 + 1) * 300.0;
                slot += 1;
                (x, y)
            } else {
                free_position(&occupied, tall)
            };
            occupied.push((x, y));
            layout.insert(id.to_owned(), json!({"x":x, "y":y}));
            match n["kind"].as_str() {
                Some("fork") => json!("Разветвление"),
                Some("join") => json!("Объединение"),
                Some("approval") => json!("Согласование"),
                _ => json!(id),
            }
        };
        n["label"] = label;
    }
    let mut result = source.clone();
    for key in ["max_iterations", "state_fields", "state_access"] {
        if let Some(value) = edited.get(key) {
            result[key] = value.clone();
        } else {
            result.as_object_mut().unwrap().remove(key);
        }
    }
    result["layout"] = Value::Object(layout);
    result["nodes"] = Value::Array(nodes);
    apply_edges(&mut result, &edited["edges"])?;
    if !same_runtime(&runtime(&result), edited) {
        return Err(invalid());
    }
    Ok(result)
}

// Retain the canvas's original arrow order when just the config or formatting changed.
fn apply_edges(source: &mut Value, edited: &Value) -> Result<()> {
    let mut sorted = edited
        .as_array()
        .filter(|v| v.len() <= 200)
        .ok_or_else(|| issue("/edges", "invalid_edges", "Нужен список до 200 связей."))?
        .clone();
    sort_edges(&mut sorted);
    let mut previous = source["edges"].as_array().unwrap().clone();
    sort_edges(&mut previous);
    if previous != sorted {
        source["edges"] = edited.clone();
    }
    Ok(())
}

const BEGIN: &str = "# BEGIN LANGGRAPH BUILDER";
const END: &str = "# END LANGGRAPH BUILDER";

fn invalid_graph() -> Error {
    error(
        "INVALID_GRAPH_CODE",
        "Проверьте границы блока и список FLOW_EDGES в agent/graph.py.",
    )
}

/// Pin both markers to complete lines. Missing markers mean a legacy
/// project. A partial or duplicate region never authorizes a replacement.
pub(super) fn region(python: &str) -> Result<Option<(&str, &str, &str)>> {
    let mut start = None;
    let mut end = None;
    let mut offset = 0;
    for line in python.split_inclusive('\n') {
        let marker = line.trim_end();
        if marker.trim_start().starts_with(BEGIN) {
            if marker != BEGIN || start.is_some() {
                return Err(invalid_graph());
            }
            start = Some(offset + line.len());
        } else if marker.trim_start().starts_with(END) {
            if marker != END || start.is_none() || end.is_some() {
                return Err(invalid_graph());
            }
            end = Some(offset);
        }
        offset += line.len();
    }
    match (start, end) {
        (None, None) => Ok(None),
        (Some(a), Some(b)) => Ok(Some((&python[..a], &python[a..b], &python[b..]))),
        _ => Err(invalid_graph()),
    }
}

// This is the JSON subset of Python list literals. Never evaluate Python
// expressions or accept anything other than explicit edge dictionaries.
fn parse_edges(body: &str) -> Result<Value> {
    let value = body
        .strip_prefix("FLOW_EDGES")
        .and_then(|s| s.trim_start_matches([' ', '\t']).strip_prefix('='))
        .map(|s| s.trim_start_matches([' ', '\t']).trim_end())
        .filter(|s| s.starts_with('[') && s.ends_with(']'))
        .ok_or_else(invalid_graph)?;
    let mut edges: Vec<Value> = serde_json::from_str(value).map_err(|_| invalid_graph())?;
    if edges.len() > 200
        || edges.iter().any(|edge| {
            let keys = ["from", "out", "to", "in"];
            !has_fields(edge, &keys)
                || keys
                    .iter()
                    .any(|key| !edge[key].as_str().is_some_and(valid_id))
        })
    {
        return Err(invalid_graph());
    }
    sort_edges(&mut edges);
    Ok(Value::Array(edges))
}

pub fn python_edges(python: &str) -> Result<Option<Value>> {
    region(python)?
        .map(|(_, body, _)| parse_edges(body))
        .transpose()
}

pub fn from_python(source: &Value, python: &str) -> Result<Value> {
    validate(source)?;
    let mut result = source.clone();
    if let Some(edges) = python_edges(python)? {
        apply_edges(&mut result, &edges)?;
        validate(&result)?;
    }
    Ok(result)
}

/// Only the delimited assignment is managed. Preserve hand-written code,
/// line endings and an unchanged assignment byte-for-byte.
pub fn update_python(python: &str, source: &Value) -> Result<String> {
    let Some((head, body, tail)) = region(python)? else {
        return Ok(python.to_owned());
    };
    validate(source)?;
    let edges = &runtime(source)["edges"];
    if parse_edges(body)? == *edges {
        return Ok(python.to_owned());
    }
    let nl = if head.ends_with("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<_> = edges
        .as_array()
        .unwrap()
        .iter()
        .map(|edge| {
            format!(
                r#"    {{"from": {}, "out": {}, "to": {}, "in": {}}}"#,
                edge["from"], edge["out"], edge["to"], edge["in"]
            )
        })
        .collect();
    Ok(format!(
        "{head}FLOW_EDGES = [{nl}{}{nl}]{nl}{tail}",
        lines.join(&format!(",{nl}"))
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::flow::python;

    const GRAPH: &str = "# BEGIN LANGGRAPH BUILDER\nFLOW_EDGES = []\n# END LANGGRAPH BUILDER\n";

    const PARALLEL: &str = r#"def a(state):
    return {"text": "первый"}

def b(state):
    return {"text": "второй"}

def combine(state):
    return {"text": state["text"].strip()}

def configure(graph, step):
    graph.add_node('a', a)
    graph.add_node('b', b)
    graph.add_node('combine', combine)
    graph.add_edge(START, 'a')
    graph.add_edge(START, 'b')
    graph.add_edge(['a', 'b'], 'combine')  # ждём обе ветки
    graph.add_edge('combine', END)
"#;

    fn sample() -> Value {
        serde_json::from_str(include_str!("../../support.flow.json")).unwrap()
    }

    const REVIEW: &str = r#"def draft(state):
    # Keep my implementation.
    return {'text': state['question'].strip()}

def configure(graph, step):
    graph.add_node('draft', draft)
    graph.add_node('copy', draft)
    graph.add_node('review', step(
        'review',  # Согласование черновика
        approval='Публикуем?',  # Спросить автора
    ))
    graph.add_node('joined', step('joined', merge='join'))
    graph.add_edge(START, 'draft')
    graph.add_edge(START, 'copy')
    graph.add_edge('draft', 'review')
    graph.add_conditional_edges('review', _builtin_route, {
        'reject': 'draft',  # Повторить
        'approve': 'joined',
    })
    graph.add_edge('copy', 'joined')
    graph.add_edge('joined', END)
"#;

    #[test]
    fn branch_approval_prompt_edits_keep_functions_comments_and_conditional_exits() {
        let drawing = python::read(&sample(), REVIEW).unwrap();
        let mut edited = runtime(&drawing);
        assert!(super::super::has_branch_approvals(&edited));
        assert_eq!(python::update(REVIEW, &drawing).unwrap(), REVIEW);
        let review = edited["nodes"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|n| n["id"] == "review")
            .unwrap();
        assert_eq!(review["kind"], "approval");
        assert_eq!(review["config"]["prompt"], "Публикуем?");
        review["config"]["prompt"] = json!("Опубликовать?");
        edited["edges"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|e| e["out"] == "reject")
            .unwrap()["to"] = json!("joined");
        let updated = from_runtime(&drawing, &edited).unwrap();
        let code = python::update(REVIEW, &updated).unwrap();
        assert_eq!(
            code,
            REVIEW
                .replace("'Публикуем?'", r#""Опубликовать?""#)
                .replace("'reject': 'draft'", r#"'reject': "joined""#)
        );
        assert_eq!(python::read(&updated, &code).unwrap(), updated);
        assert!(python::agrees(&edited, &code).unwrap());
        assert!(!python::agrees(&runtime(&drawing), &code).unwrap());
    }

    #[test]
    fn optional_revision_wires_preserve_notes_and_unrelated_implementations() {
        let drawing = python::read(&sample(), REVIEW).unwrap();
        let mut revised = drawing.clone();
        revised["edges"].as_array_mut().unwrap().push(json!({
            "from": "review", "out": "revise", "to": "draft", "in": "flow"
        }));
        assert!(super::super::has_revisions(&runtime(&revised)));
        assert!(!super::super::has_revisions(&runtime(&drawing)));
        let updated = python::update(REVIEW, &revised).unwrap();
        assert_eq!(
            updated,
            REVIEW.replace("    })", "        \"revise\": \"draft\",\n    })")
        );
        assert!(same_runtime(
            &runtime(&python::read(&drawing, &updated).unwrap()),
            &runtime(&revised)
        ));
        assert_eq!(python::update(&updated, &drawing).unwrap(), REVIEW);

        for field in [
            "        'revise': ('draft'),  # Правка, вариант 1\n",
            "        ('revise'): (\n            'draft'  # Правка, вариант 2\n        ),\n",
        ] {
            let manual = REVIEW
                .replace("        'reject':", &format!("{field}        'reject':"))
                .replace('\n', "\r\n");
            let without = python::update(&manual, &drawing).unwrap();
            assert!(without.contains("# Правка, вариант"));
            assert!(without.contains("# Повторить\r\n"));
            assert!(without.contains("# Keep my implementation.\r\n"));
            assert_eq!(python::read(&drawing, &without).unwrap(), drawing);
            assert_eq!(python::update(&manual, &revised).unwrap(), manual);
        }
        let no_comma = REVIEW.replace("'approve': 'joined',", "'approve': ('joined')  # Да");
        let updated = python::update(&no_comma, &revised).unwrap();
        assert!(updated.contains("'approve': ('joined'),  # Да\n        \"revise\": \"draft\"\n"));
        assert!(python::agrees(&runtime(&revised), &updated).unwrap());
        let removed = python::update(&updated, &drawing).unwrap();
        assert!(removed.contains("# Да"));
        assert!(python::agrees(&runtime(&drawing), &removed).unwrap());
    }

    #[test]
    fn branch_approvals_require_the_new_engine_only_inside_parallel_groups() {
        let branch = runtime(&python::read(&sample(), REVIEW).unwrap());
        let old = "def _nested_groups(nodes, routes):\n    pass\n";
        assert!(python::needs_upgrade(&branch, old));
        assert!(python::needs_upgrade(
            &branch,
            &format!("{old}question = 'def _branch_approval('")
        ));
        let current = format!("{old}def _branch_approval(state):\n    pass\n");
        assert!(!python::needs_upgrade(&branch, &current));
        let outside = REVIEW
            .replace("'draft', 'review'", "['draft', 'copy'], 'joined'")
            .replace("    graph.add_edge('copy', 'joined')\n", "")
            .replace("'reject': 'draft'", "'reject': END")
            .replace("'approve': 'joined'", "'approve': END")
            .replace("'joined', END", "'joined', 'review'");
        let drawing = python::read(&sample(), &outside).unwrap();
        assert!(!super::super::has_branch_approvals(&runtime(&drawing)));
        assert!(!python::needs_upgrade(&runtime(&drawing), old));
        let legacy = outside.replace("approval='Публикуем?',", "")
            + "\ndef _builtin_route(state):\n    pass\n";
        assert_eq!(python::read(&drawing, &legacy).unwrap(), drawing);
        assert_eq!(python::update(&legacy, &drawing).unwrap(), legacy);
        let upgraded = format!("{legacy}{current}");
        let updated = python::update(&upgraded, &drawing).unwrap();
        assert!(updated.contains(r#"'review', approval="Публикуем?",  # Согласование черновика"#));
        assert_eq!(python::read(&drawing, &updated).unwrap(), drawing);
        assert_eq!(python::update(&updated, &drawing).unwrap(), updated);
    }

    #[test]
    fn branch_approval_metadata_requires_a_literal_and_matching_builtin_routes() {
        let source = sample();
        for bad in [
            REVIEW.replace("'Публикуем?'", "ask()"),
            REVIEW.replace("'Публикуем?'", "f'{question}'"),
            REVIEW.replace("'Публикуем?'", "None"),
            REVIEW.replace("'Публикуем?'", "'   '"),
            REVIEW.replace("_builtin_route", "decide"),
            REVIEW.replace("'reject':", "'retry':"),
            REVIEW.replace("'draft', draft", "'draft', _branch_approval"),
            REVIEW.replace("'draft', draft", "'draft', _branch_gate"),
            REVIEW.replace("'draft', draft", "'draft', _apply_review"),
        ] {
            assert!(python::read(&source, &bad).is_err());
        }
    }

    #[test]
    fn nested_native_and_conditional_barriers_round_trip() {
        let native = r#"def choose(state):
    return 'again' if state['iteration'] < 2 else 'done'

def configure(graph, step):
    graph.add_node(seed)
    graph.add_node(revise)
    graph.add_node(left)
    graph.add_node(right)
    graph.add_node(extra)
    graph.add_node(collect)
    graph.add_node(finish)
    graph.add_edge(START, 'seed')
    graph.add_edge(START, 'right')
    graph.add_edge('seed', 'revise')
    graph.add_edge('seed', 'extra')
    graph.add_conditional_edges('revise', choose, {'again': 'revise', 'done': 'left'})  # repeat
    graph.add_edge(['left', 'extra'], 'collect')
    graph.add_edge(['collect', 'right'], 'finish')
    graph.add_edge('finish', END)
"#;
        let original = python::read(&sample(), native).unwrap();
        let layout = &original["layout"];
        assert!(layout["revise"]["y"].as_f64() < layout["extra"]["y"].as_f64());
        assert!(layout["extra"]["y"].as_f64() < layout["right"]["y"].as_f64());
        assert!(layout["join_collect"]["x"].as_f64() < layout["join_finish"]["x"].as_f64());
        assert_eq!(python::update(native, &original).unwrap(), native);
        assert!(python::needs_upgrade(
            &runtime(&original),
            "def _parallel_groups("
        ));
        // Remove the linear tail. Only the inner join now needs dynamic
        // exits. Waiting for the router itself would also fire on 'again'.
        let mut edited = runtime(&original);
        edited["nodes"]
            .as_array_mut()
            .unwrap()
            .retain(|n| n["id"] != "left");
        let edges = edited["edges"].as_array_mut().unwrap();
        edges.retain(|e| e["from"] != "left");
        edges.iter_mut().find(|e| e["out"] == "done").unwrap()["to"] = json!("join_collect");
        let drawing = from_runtime(&original, &edited).unwrap();
        let dynamic = python::update(native, &drawing).unwrap();
        assert!(dynamic.contains(r#"'done': "join_collect"})  # repeat"#));
        assert!(dynamic.contains(r#"graph.add_edge("extra", "join_collect")"#));
        assert!(dynamic.contains("graph.add_edge(['collect', 'right'], 'finish')"));
        assert_eq!(python::read(&drawing, &dynamic).unwrap(), drawing);
        let restored = python::update(&dynamic, &original).unwrap();
        assert!(restored.contains(r#"graph.add_edge(["left", "extra"], "join_collect")"#));
        assert!(python::agrees(&runtime(&original), &restored).unwrap());
        let crossing = native.replace("'again': 'revise'", "'again': 'right'");
        assert!(python::read(&original, &crossing).is_err());
    }

    #[test]
    fn parallel_native_edges_round_trip_and_keep_the_barrier_on_the_new_tail() {
        let source = python::read(&sample(), PARALLEL).unwrap();
        let nodes = source["nodes"].as_array().unwrap();
        let fork = nodes.iter().find(|n| n["kind"] == "fork").unwrap();
        let join = nodes.iter().find(|n| n["kind"] == "join").unwrap();
        assert_eq!(fork["config"]["branches"], json!(["a", "b"]));
        assert_eq!(join["config"]["merge"], "join");
        assert_ne!(source["layout"]["a"]["y"], source["layout"]["b"]["y"]);
        assert!(python::agrees(&runtime(&source), PARALLEL).unwrap());
        assert_eq!(python::update(PARALLEL, &source).unwrap(), PARALLEL);

        let mut edited = runtime(&source);
        edited["nodes"].as_array_mut().unwrap().push(json!({
            "id":"tail", "kind":"python", "config":{"action":"finish_a"}
        }));
        let edges = edited["edges"].as_array_mut().unwrap();
        let link = edges.iter_mut().find(|e| e["from"] == "a").unwrap();
        assert_eq!(link["to"], join["id"]);
        link["to"] = json!("tail");
        edges.push(json!({"from":"tail","out":"next","to":join["id"],"in":"flow"}));
        let mut drawing = from_runtime(&source, &edited).unwrap();
        let code = python::update_project(PARALLEL, &mut drawing, &source).unwrap();
        edited["state_access"]["tail"] =
            json!({"reads":["text","question"], "writes":["text"], "inferred":true});
        assert!(same_runtime(&runtime(&drawing), &edited));
        assert!(
            code.find("graph.add_node(\"tail\"").unwrap() < code.find("graph.add_edge([").unwrap()
        );
        assert!(code.contains("graph.add_edge(START, 'a')"));
        assert!(code.contains(r#"graph.add_edge(["tail", 'b'], 'combine')  # ждём обе ветки"#));
        assert!(code.contains("def finish_a(state):"));
        assert!(python::agrees(&edited, &code).unwrap());
        assert_eq!(python::read(&drawing, &code).unwrap(), drawing);
    }

    #[test]
    fn parallel_custom_ports_and_last_result_survive_python_and_canvas_edits() {
        let source = python::read(&sample(), PARALLEL).unwrap();
        let mut edited = runtime(&source);
        let join = edited["nodes"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|n| n["kind"] == "join")
            .unwrap();
        join["config"]["merge"] = json!("last");
        let last = from_runtime(&source, &edited).unwrap();
        let hybrid = python::update(PARALLEL, &last).unwrap();
        assert!(hybrid.contains("graph.add_edge(START, 'a')"));
        assert!(hybrid.contains(r#"merge="last""#));
        assert_eq!(python::read(&last, &hybrid).unwrap(), last);

        for node in edited["nodes"].as_array_mut().unwrap() {
            if node["kind"] == "fork" {
                node["config"]["branches"] = json!(["right", "left"]);
            }
        }
        for edge in edited["edges"].as_array_mut().unwrap() {
            match edge["out"].as_str().unwrap() {
                "a" => edge["out"] = json!("left"),
                "b" => edge["out"] = json!("right"),
                _ => {}
            }
        }
        let drawing = from_runtime(&source, &edited).unwrap();
        assert!(!python::agrees(&edited, PARALLEL).unwrap());
        let code = python::update(PARALLEL, &drawing).unwrap();
        assert!(code.starts_with(PARALLEL.split("def configure").next().unwrap()));
        assert!(code.contains("# ждём обе ветки"));
        let generated = python::generate("def configure(graph, step):\n    pass", &edited);
        for text in [&code, &generated] {
            assert!(text.contains(r#"branches=["right","left"]"#));
            assert!(text.contains(r#"merge="last""#));
            assert!(text.contains(r#"graph.add_edge(["b", "a"],"#));
            assert!(python::agrees(&edited, text).unwrap());
            assert_eq!(python::read(&drawing, text).unwrap(), drawing);
        }
        let first = code.replace(r#"merge="last""#, r#"merge="first""#);
        let projected = python::read(&drawing, &first).unwrap();
        assert_eq!(projected["layout"], drawing["layout"]);
        assert!(!python::agrees(&edited, &first).unwrap());
        assert_eq!(python::update(&first, &drawing).unwrap(), code);
        let extra_port = code.replace(r#"["right","left"]"#, r#"["right","left","other"]"#);
        assert!(python::read(&drawing, &extra_port).is_err());
        assert!(
            python::read(
                &drawing,
                &code.replace(r#"merge="last""#, r#"merge="fastest""#)
            )
            .is_err()
        );
    }

    #[test]
    fn parallel_python_rejects_repeated_heads_and_invalid_barriers() {
        let source = sample();
        for bad in [
            PARALLEL.replace("START, 'b'", "START, 'a'"),
            PARALLEL.replace("['a', 'b']", "['a']"),
            PARALLEL.replace("['a', 'b']", "['a', 'a']"),
            PARALLEL.replace("['a', 'b']", "['a', 'missing']"),
            PARALLEL.replace("['a', 'b']", "paths"),
        ] {
            assert_eq!(
                python::read(&source, &bad).unwrap_err().0["code"],
                "INVALID_GRAPH_CODE"
            );
        }
        let separate = PARALLEL.replace(
            "['a', 'b'], 'combine'",
            "'a', 'combine')\n    graph.add_edge('b', 'combine'",
        );
        assert_eq!(
            python::read(&source, &separate).unwrap_err().0["reason"],
            "invalid_parallel"
        );
    }

    fn with_prompts(source: &Value) -> Value {
        let mut edited = runtime(source);
        let mut target = "agent";
        for id in ["first", "second"] {
            edited["nodes"].as_array_mut().unwrap().push(json!({
                "id":id, "kind":"prompt", "config":{"template":"Private {question}"}
            }));
            edited["edges"].as_array_mut().unwrap().push(json!({
                "from":id, "out":"next", "to":target, "in":"flow"
            }));
            target = id;
        }
        let start = edited["edges"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|e| e["from"] == "start")
            .unwrap();
        start["to"] = json!(target);
        from_runtime(source, &edited).unwrap()
    }

    #[test]
    fn runtime_round_trip_preserves_editor_metadata_and_order() {
        let source = sample();
        let mut edited = runtime(&source);
        edited["nodes"].as_array_mut().unwrap().reverse();
        edited["edges"].as_array_mut().unwrap().reverse();
        assert_eq!(from_runtime(&source, &edited).unwrap(), source);
        let agent = edited["nodes"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|n| n["id"] == "agent")
            .unwrap();
        agent["config"]["instructions"] = json!("Ручная правка");
        let projected = from_runtime(&source, &edited).unwrap();
        assert_eq!(projected["layout"], source["layout"]);
        assert_eq!(projected["nodes"][1]["label"], source["nodes"][1]["label"]);
        assert_eq!(
            projected["nodes"][1]["config"]["instructions"],
            "Ручная правка"
        );
        assert!(same_runtime(&runtime(&projected), &edited));
    }

    #[test]
    fn added_nodes_get_free_slots_and_removal_restores_layout() {
        let original = sample();
        let expanded = with_prompts(&original);
        for id in ["first", "second"] {
            let at = &expanded["layout"][id];
            for (name, other) in expanded["layout"].as_object().unwrap() {
                if name != id {
                    let dist = |axis: &str| {
                        (at[axis].as_f64().unwrap() - other[axis].as_f64().unwrap()).abs()
                    };
                    assert!(dist("x") > 246.0 || dist("y") > 134.0);
                }
            }
        }
        assert_eq!(
            from_runtime(&expanded, &runtime(&original)).unwrap()["layout"],
            original["layout"]
        );
        let mut occupied = vec![(100_000.0, 100_000.0)];
        for _ in 1..100 {
            let point = free_position(&occupied, true);
            assert!(point.0.abs() <= 100_000.0 && point.1.abs() <= 100_000.0);
            assert!(!occupied.contains(&point));
            occupied.push(point);
        }
    }

    #[test]
    fn runtime_rejects_unrepresentable_fields_and_invalid_nodes() {
        let source = sample();
        let edited = runtime(&source);
        let mut renamed = edited.clone();
        renamed["name"] = json!("another");
        let mut unknown = edited.clone();
        unknown["nodes"][0]["custom"] = json!(1);
        let mut budget = edited.clone();
        budget["max_attempts"] = json!(100);
        for bad in [
            renamed,
            unknown,
            budget,
            Value::Null,
            json!({"nodes":[1]}),
            json!({"nodes":[],"edges":true}),
        ] {
            assert!(from_runtime(&source, &bad).is_err());
            assert!(!same_runtime(&edited, &bad));
        }
    }

    #[test]
    fn python_projection_only_replaces_the_designated_region() {
        let source = with_prompts(&sample());
        let custom = format!("# Пример\r\n{}\r\n# end", GRAPH.replace('\n', "\r\n"));
        let python = update_python(&custom, &source).unwrap();
        let (head, _, tail) = region(&custom).unwrap().unwrap();
        assert!(python.starts_with(head) && python.ends_with(tail));
        assert!(!python.replace("\r\n", "").contains('\n'));
        assert!(!python.contains("Private"));
        assert_eq!(
            python_edges(&python).unwrap().unwrap(),
            runtime(&source)["edges"]
        );
        assert_eq!(from_python(&source, &python).unwrap(), source);
        assert_eq!(update_python(&python, &source).unwrap(), python);
        // Exchange the order of the two prompts by changing Python edges.
        let edited = python
            .replace("\"first\"", "\"swap\"")
            .replace("\"second\"", "\"first\"")
            .replace("\"swap\"", "\"second\"");
        let projected = from_python(&source, &edited).unwrap();
        assert_eq!(projected["layout"], source["layout"]);
        assert_eq!(projected["nodes"], source["nodes"]);
        assert!(
            projected["edges"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["from"] == "start" && e["to"] == "first")
        );
        assert_eq!(
            update_python(&python, &projected).unwrap(),
            update_python(&custom, &projected).unwrap()
        );
    }

    #[test]
    fn python_legacy_or_invalid_markers_do_not_authorize_rewriting_code() {
        let source = sample();
        let legacy = "# custom program\n";
        assert!(python_edges(legacy).unwrap().is_none());
        assert_eq!(update_python(legacy, &source).unwrap(), legacy);
        assert_eq!(from_python(&source, legacy).unwrap(), source);
        for bad in [
            GRAPH.replace(BEGIN, ""),
            GRAPH.replace(END, ""),
            format!("{GRAPH}{GRAPH}"),
            GRAPH.replace(END, &format!("  {END}")),
            GRAPH.replace("FLOW_EDGES = []", "FLOW_EDGES = get_edges()"),
            GRAPH.replace("FLOW_EDGES = []", "FLOW_EDGES = []\nrun()"),
            GRAPH.replace("FLOW_EDGES = []", "FLOW_EDGES = [null]"),
        ] {
            assert_eq!(
                from_python(&source, &bad).unwrap_err().0["code"],
                "INVALID_GRAPH_CODE"
            );
            assert!(update_python(&bad, &source).is_err());
        }
    }
}
