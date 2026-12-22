//! Durable task comparisons of the indexed file dependency graph. Historical
//! states are reconstructed by reversing committed reference and file deltas.

use crate::{GraphError, Result, util};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GraphTask {
    pub session_id: String,
    pub turn_seq: i64,
    pub turn_number: i64,
    pub prompt: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub status: String,
}

impl GraphTask {
    pub(crate) fn normalized(&self) -> Result<Self> {
        let timestamp = |value: &str| {
            chrono::DateTime::parse_from_rfc3339(value)
                .map(|date| {
                    date.with_timezone(&chrono::Utc)
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
                })
                .map_err(|_| GraphError::invalid("Invalid task timestamp."))
        };
        if self.session_id.is_empty()
            || self.session_id.len() > 128
            || !self
                .session_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            || self.turn_seq < 0
            || self.turn_number < 0
            || self.prompt.len() > 4096
            || self.status.len() > 100
        {
            return Err(GraphError::invalid("Invalid task metadata."));
        }
        let mut task = self.clone();
        task.started_at = timestamp(&self.started_at)?;
        task.ended_at = self.ended_at.as_deref().map(timestamp).transpose()?;
        if task
            .ended_at
            .as_ref()
            .is_some_and(|end| end < &task.started_at)
        {
            return Err(GraphError::invalid("Task end precedes its start."));
        }
        Ok(task)
    }
}

#[derive(Clone, Default)]
struct FileGraph {
    files: BTreeSet<String>,
    links: BTreeMap<(String, String, String), u64>,
    consistent: bool,
}

impl FileGraph {
    fn current(conn: &Connection) -> Result<Self> {
        let mut graph = Self {
            consistent: true,
            ..Self::default()
        };
        let mut files = conn.prepare("SELECT path FROM ir_files ORDER BY path")?;
        for file in files.query_map([], |row| row.get::<_, String>(0))? {
            graph.files.insert(file?);
        }
        let mut links = conn.prepare("SELECT source_file,target_file,relation,count(*) FROM ir_edges GROUP BY source_file,target_file,relation")?;
        for row in links.query_map([], |r| {
            Ok((
                (
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ),
                r.get::<_, u64>(3)?,
            ))
        })? {
            let (key, count) = row?;
            graph.links.insert(key, count);
        }
        Ok(graph)
    }

    fn rewind(&mut self, conn: &Connection, after: i64, through: i64) -> Result<()> {
        if after >= through {
            return Ok(());
        }
        let mut stmt = conn.prepare(
            "SELECT payload FROM ir_dependency_history WHERE id > ?1 AND id <= ?2 ORDER BY id DESC",
        )?;
        for row in stmt.query_map(params![after, through], |row| row.get::<_, String>(0))? {
            let payload: Value = serde_json::from_str(&row?)?;
            if let Some(sites) = payload["sites"].as_array() {
                for site in sites.iter().rev() {
                    let (Some(source), Some(target), Some(relation)) = (
                        site["source_file"].as_str(),
                        site["target_file"].as_str(),
                        site["relation"].as_str(),
                    ) else {
                        self.consistent = false;
                        continue;
                    };
                    let key = (source.to_owned(), target.to_owned(), relation.to_owned());
                    match site["change"].as_str() {
                        Some("added") => {
                            if let Some(count) = self.links.get_mut(&key) {
                                *count -= 1;
                                if *count == 0 {
                                    self.links.remove(&key);
                                }
                            } else {
                                self.consistent = false;
                            }
                        }
                        Some("removed") => {
                            *self.links.entry(key).or_default() += 1;
                        }
                        Some("moved") => {}
                        _ => self.consistent = false,
                    }
                }
            }
            for path in payload["files_added"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                self.files.remove(path);
            }
            for path in payload["files_removed"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                self.files.insert(path.to_owned());
            }
        }
        Ok(())
    }

    fn value(&self) -> Value {
        let mut files = self.files.clone();
        let links: Vec<Value> = self
            .links
            .iter()
            .map(|((source, target, relation), count)| {
                files.insert(source.clone());
                files.insert(target.clone());
                json!({"source": source, "target": target, "relation": relation, "count": count})
            })
            .collect();
        json!({"files": files, "links": links})
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [name],
        |r| r.get(0),
    )?)
}

fn stored(conn: &Connection, task: &GraphTask) -> Result<Option<Value>> {
    if !table_exists(conn, "ir_task_comparisons")? {
        return Ok(None);
    }
    let row: Option<(String, String, String)> = conn.query_row("SELECT c.comparison_json,b.payload,a.payload FROM ir_task_comparisons c JOIN ir_task_graphs b ON b.hash=c.before_hash JOIN ir_task_graphs a ON a.hash=c.after_hash WHERE c.session_id=?1 AND c.turn_seq=?2", params![task.session_id, task.turn_seq], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    row.map(|(meta, before, after)| {
        let mut value: Value = serde_json::from_str(&meta)?;
        value["before"] = serde_json::from_str(&before)?;
        value["after"] = serde_json::from_str(&after)?;
        Ok(value)
    })
    .transpose()
}

pub(super) fn list(conn: &Connection) -> Result<Value> {
    if !table_exists(conn, "ir_task_comparisons")? {
        return Ok(json!([]));
    }
    let mut stmt = conn.prepare(
        "SELECT task_json FROM ir_task_comparisons ORDER BY started_at DESC, turn_seq DESC",
    )?;
    let mut tasks = Vec::<Value>::new();
    for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
        tasks.push(serde_json::from_str(&row?)?);
    }
    Ok(json!(tasks))
}

fn save_graph(conn: &Connection, graph: &Value) -> Result<String> {
    let payload = serde_json::to_string(graph)?;
    let hash = util::sha(payload.as_bytes());
    conn.execute(
        "INSERT OR IGNORE INTO ir_task_graphs(hash,payload) VALUES (?1,?2)",
        params![hash, payload],
    )?;
    Ok(hash)
}

fn start_snapshot(conn: &Connection, task: &GraphTask) -> Result<Option<(i64, Value)>> {
    if !table_exists(conn, "ir_task_starts")? {
        return Ok(None);
    }
    let row: Option<(i64,String)> = conn.query_row("SELECT s.history_id,g.payload FROM ir_task_starts s JOIN ir_task_graphs g ON g.hash=s.graph_hash WHERE s.session_id=?1 AND s.turn_seq=?2", params![task.session_id,task.turn_seq], |r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    row.map(|(id, payload)| Ok((id, serde_json::from_str(&payload)?)))
        .transpose()
}

fn record_start(conn: &Connection, task: &GraphTask) -> Result<Value> {
    if let Some((id, _)) = start_snapshot(conn, task)? {
        return Ok(json!({"available":true,"from_id":id}));
    }
    let graph = FileGraph::current(conn)?.value();
    let hash = save_graph(conn, &graph)?;
    let id: i64 = conn.query_row(
        "SELECT coalesce(max(id),0) FROM ir_dependency_history",
        [],
        |r| r.get(0),
    )?;
    conn.execute("INSERT INTO ir_task_starts(session_id,turn_seq,graph_hash,history_id) VALUES (?1,?2,?3,?4)", params![task.session_id,task.turn_seq,hash,id])?;
    Ok(json!({"available":true,"from_id":id}))
}

fn calculate(conn: &Connection, task: &GraphTask, finishing: bool) -> Result<Value> {
    let task = task.normalized()?;
    if !table_exists(conn, "ir_dependency_history")? {
        return Ok(
            json!({"task": task,"available":false,"reason":"Dependency history is unavailable for this graph."}),
        );
    }
    let head: i64 = conn.query_row(
        "SELECT coalesce(max(id),0) FROM ir_dependency_history",
        [],
        |r| r.get(0),
    )?;
    let first: Option<String> =
        conn.query_row("SELECT min(at) FROM ir_dependency_history", [], |r| {
            r.get(0)
        })?;
    let file_since: Option<String> = conn
        .query_row(
            "SELECT value FROM ir_meta WHERE key='task_file_history_since'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let coverage = [first.as_deref(), file_since.as_deref()]
        .into_iter()
        .flatten()
        .min();
    if !finishing
        && task
            .ended_at
            .as_deref()
            .is_some_and(|end| coverage.is_none_or(|since| end < since))
    {
        return Ok(
            json!({"task":task,"available":false,"reason":"This task ended before dependency history was recorded."}),
        );
    }
    let mut from: i64 = conn.query_row(
        "SELECT coalesce(max(id),0) FROM ir_dependency_history WHERE at < ?1",
        [&task.started_at],
        |r| r.get(0),
    )?;
    if table_exists(conn, "ir_task_comparisons")? {
        let previous: i64 = conn.query_row("SELECT coalesce(max(through_id),0) FROM ir_task_comparisons WHERE session_id=?1 AND turn_seq < ?2 AND json_extract(task_json,'$.ended_at') <= ?3", params![task.session_id,task.turn_seq,task.started_at], |r| r.get(0))?;
        from = from.max(previous);
    }
    let through = if finishing || task.ended_at.is_none() {
        head
    } else {
        conn.query_row(
            "SELECT coalesce(max(id),0) FROM ir_dependency_history WHERE at <= ?1",
            [task.ended_at.as_deref()],
            |r| r.get(0),
        )?
    };
    let start = start_snapshot(conn, &task)?;
    let from = start.as_ref().map_or(from, |(id, _)| *id).min(through);
    let mut after = FileGraph::current(conn)?;
    after.rewind(conn, through, head)?;
    let (before_value, before_consistent) = if let Some((_, graph)) = &start {
        (graph.clone(), true)
    } else {
        let mut before = after.clone();
        before.rewind(conn, from, through)?;
        (before.value(), before.consistent)
    };
    let complete = (start.is_some()
        || coverage.is_some_and(|since| task.started_at.as_str() >= since))
        && before_consistent
        && after.consistent;
    let files_complete = start.is_some()
        || file_since
            .as_ref()
            .is_some_and(|since| &task.started_at >= since);
    Ok(
        json!({"task":task,"available":true,"captured":finishing,"captured_at":util::now_millis_rfc3339(),"from_id":from,"through_id":through,"dependency_history_complete":complete,"file_history_complete":files_complete,"before":before_value,"after":after.value()}),
    )
}

pub(super) fn comparison(conn: &Connection, task: &GraphTask) -> Result<Value> {
    let task = task.normalized()?;
    if let Some(value) = stored(conn, &task)? {
        return Ok(value);
    }
    calculate(conn, &task, false)
}

/// The awaited turn-stopping hook seals the snapshot before the next task.
/// The final turn/end event supplies the authoritative terminal status/time.
pub(super) fn finalize_captured(conn: &Connection, task: &GraphTask) -> Result<Option<Value>> {
    let task = task.normalized()?;
    if matches!(task.status.as_str(), "stopping" | "started")
        || !table_exists(conn, "ir_task_comparisons")?
    {
        return Ok(None);
    }
    let meta: Option<String> = conn
        .query_row(
            "SELECT comparison_json FROM ir_task_comparisons WHERE session_id=?1 AND turn_seq=?2",
            params![task.session_id, task.turn_seq],
            |r| r.get(0),
        )
        .optional()?;
    let Some(meta) = meta else {
        return Ok(None);
    };
    let mut value: Value = serde_json::from_str(&meta)?;
    if value["task"]["status"] == "stopping" {
        value["task"] = serde_json::to_value(&task)?;
        conn.execute("UPDATE ir_task_comparisons SET task_json=?1,comparison_json=?2 WHERE session_id=?3 AND turn_seq=?4", params![serde_json::to_string(&task)?,serde_json::to_string(&value)?,task.session_id,task.turn_seq])?;
    }
    Ok(Some(value))
}

pub(super) fn record(conn: &Connection, task: &GraphTask) -> Result<Value> {
    let task = task.normalized()?;
    if task.status == "started" {
        return record_start(conn, &task);
    }
    if task.ended_at.is_none() {
        return Err(GraphError::invalid("Task completion requires an end time."));
    }
    if let Some(value) = finalize_captured(conn, &task)? {
        return Ok(value);
    }
    let mut value = calculate(conn, &task, true)?;
    let before = value["before"].take();
    let after = value["after"].take();
    let before_hash = save_graph(conn, &before)?;
    let after_hash = save_graph(conn, &after)?;
    conn.execute("INSERT INTO ir_task_comparisons(session_id,turn_seq,task_json,started_at,before_hash,after_hash,from_id,through_id,comparison_json) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(session_id,turn_seq) DO UPDATE SET task_json=excluded.task_json,before_hash=excluded.before_hash,after_hash=excluded.after_hash,from_id=excluded.from_id,through_id=excluded.through_id,comparison_json=excluded.comparison_json", params![task.session_id,task.turn_seq,serde_json::to_string(&task)?,task.started_at,before_hash,after_hash,value["from_id"].as_i64(),value["through_id"].as_i64(),serde_json::to_string(&value)?])?;
    // The writer only needs an acknowledgement and the durable cursor range.
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph_ir::{GraphIrStore, graph_task_comparison, graph_tasks};
    use std::{fs, time::Duration};

    #[test]
    fn completed_task_preserves_both_graphs_and_its_exact_history_range() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("project");
        let state = dir.path().join("state");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a.py"), "def helper():\n    return 1\n").unwrap();
        fs::write(root.join("b.py"), "def helper():\n    return 2\n").unwrap();
        fs::write(root.join("main.py"), "from a import helper\nhelper()\n").unwrap();
        let store = GraphIrStore::open(&state, "task-fixture").unwrap();
        store.sync_workspace_with_delta(&root).unwrap();
        let started_at = util::now_millis_rfc3339();
        std::thread::sleep(Duration::from_millis(5));
        // A pre-existing edit is indexed just after the turn begins. The
        // pre-step checkpoint must keep it in the baseline, not the task delta.
        fs::write(root.join("preexisting.py"), "previous = 1\n").unwrap();
        store
            .update_paths_with_delta(&root, &["preexisting.py".into()])
            .unwrap();
        let mut task = GraphTask {
            session_id: "session-a".into(),
            turn_seq: 10,
            turn_number: 1,
            prompt: "Switch helper".into(),
            started_at,
            ended_at: None,
            status: "started".into(),
        };
        let start = store.record_graph_task(&task).unwrap()["from_id"]
            .as_i64()
            .unwrap();
        assert!(start > 0);
        std::thread::sleep(Duration::from_millis(5));
        fs::write(root.join("main.py"), "from b import helper\nhelper()\n").unwrap();
        fs::write(root.join("isolated.py"), "value = 1\n").unwrap();
        store
            .update_paths_with_delta(&root, &["main.py".into(), "isolated.py".into()])
            .unwrap();
        task.ended_at = Some(util::now_millis_rfc3339());
        task.status = "stopping".into();
        let result = store.record_graph_task(&task).unwrap();
        assert_eq!(result["from_id"], start);
        assert!(result["through_id"].as_i64().unwrap() > 0);
        let snapshot = graph_task_comparison(&state, "task-fixture", &task).unwrap();
        let has_link = |graph: &Value, target: &str| {
            graph["links"]
                .as_array()
                .unwrap()
                .iter()
                .any(|link| link["source"] == "main.py" && link["target"] == target)
        };
        assert!(has_link(&snapshot["before"], "a.py"));
        assert!(
            snapshot["before"]["files"]
                .as_array()
                .unwrap()
                .contains(&json!("preexisting.py"))
        );
        assert!(has_link(&snapshot["after"], "b.py"));
        assert!(
            !snapshot["before"]["files"]
                .as_array()
                .unwrap()
                .contains(&json!("isolated.py"))
        );
        assert!(
            snapshot["after"]["files"]
                .as_array()
                .unwrap()
                .contains(&json!("isolated.py"))
        );
        // A subsequent task changes the same files before the final metadata
        // write. The saved comparison must retain the stopping snapshot.
        fs::write(root.join("main.py"), "from a import helper\nhelper()\n").unwrap();
        fs::remove_file(root.join("isolated.py")).unwrap();
        store
            .update_paths_with_delta(&root, &["main.py".into(), "isolated.py".into()])
            .unwrap();
        task.status = "completed".into();
        store.finalize_captured_graph_task(&task).unwrap().unwrap();
        drop(store);
        let restored = graph_task_comparison(&state, "task-fixture", &task).unwrap();
        assert_eq!(restored["before"], snapshot["before"]);
        assert_eq!(restored["after"], snapshot["after"]);
        assert_eq!(restored["task"]["status"], "completed");
        assert_eq!(
            graph_tasks(&state, "task-fixture").unwrap()[0]["turn_seq"],
            10
        );
        let history = crate::graph_ir::dependency_history_page(
            &state,
            "task-fixture",
            None,
            None,
            restored["from_id"].as_i64(),
            restored["through_id"].as_i64(),
            25,
        )
        .unwrap();
        assert_eq!(history["batches"].as_array().unwrap().len(), 1);
        assert_eq!(
            history["batches"][0]["dependency_changes"]["files_added"],
            json!(["isolated.py"])
        );
    }
}
