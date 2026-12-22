//! Reference-level changes for the live graph. Compare the resolved sites of
//! affected files inside the same transaction that replaces their edges.

use crate::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DependencyChanges {
    pub added: usize,
    pub removed: usize,
    pub moved: usize,
    pub sites: Vec<DependencyChange>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_added: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_removed: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
}

impl DependencyChanges {
    pub(crate) fn is_empty(&self) -> bool {
        self.added == 0
            && self.removed == 0
            && self.moved == 0
            && self.files_added.is_empty()
            && self.files_removed.is_empty()
    }

    pub(super) fn set_file_changes(
        &mut self,
        previous: &BTreeMap<String, String>,
        current: &BTreeMap<String, String>,
    ) {
        self.files_added = current
            .keys()
            .filter(|p| !previous.contains_key(*p))
            .cloned()
            .collect();
        self.files_removed = previous
            .keys()
            .filter(|p| !current.contains_key(*p))
            .cloned()
            .collect();
    }

    pub(super) fn merge(&mut self, other: Self) {
        self.added += other.added;
        self.removed += other.removed;
        self.moved += other.moved;
        self.sites.extend(other.sites);
    }

    fn push(
        &mut self,
        edge: &Dependency,
        change: &'static str,
        line: u32,
        previous_line: Option<u32>,
    ) {
        match change {
            "added" => self.added += 1,
            "removed" => self.removed += 1,
            _ => self.moved += 1,
        }
        self.sites.push(DependencyChange {
            change,
            edge: edge.clone(),
            line,
            previous_line,
        });
    }

    /// Persist the complete delta in the same transaction as the IR update.
    pub(super) fn record(&mut self, conn: &Connection) -> Result<()> {
        if self.is_empty() {
            return Ok(());
        }
        let at = crate::util::now_millis_rfc3339();
        let payload = serde_json::to_string(self)?;
        conn.execute(
            "INSERT INTO ir_dependency_history(at, payload) VALUES (?1, ?2)",
            params![at, payload],
        )?;
        self.history_id = Some(conn.last_insert_rowid());
        self.recorded_at = Some(at);
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DependencyChange {
    pub change: &'static str,
    #[serde(flatten)]
    pub(super) edge: Dependency,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_line: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub(super) struct Dependency {
    pub(super) source_file: String,
    source_symbol: Option<String>,
    pub(super) target_file: String,
    pub(super) target_symbol: Option<String>,
    relation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) target_anchor_line: Option<u32>,
}

#[derive(Default)]
pub(super) struct DependencySnapshot(BTreeMap<Dependency, Vec<u32>>);

impl DependencySnapshot {
    pub(super) fn read(conn: &Connection, files: &BTreeSet<&str>) -> Result<Self> {
        let mut stmt = conn.prepare_cached("SELECT source_file, source_symbol, target_file, target_symbol, relation, context, line FROM ir_edges WHERE source_file = ?1 AND (context IS NULL OR context NOT LIKE 'bridge:%') ORDER BY line")?;
        let mut sites = BTreeMap::<Dependency, Vec<u32>>::new();
        for file in files {
            let rows = stmt.query_map([file], |row| {
                Ok((
                    Dependency {
                        source_file: row.get(0)?,
                        source_symbol: row.get(1)?,
                        target_file: row.get(2)?,
                        target_symbol: row.get(3)?,
                        relation: row.get(4)?,
                        context: row.get(5)?,
                        target_anchor_line: None,
                    },
                    row.get::<_, u32>(6)?,
                ))
            })?;
            for row in rows {
                let (edge, line) = row?;
                sites.entry(edge).or_default().push(line);
            }
        }
        Ok(Self(sites))
    }

    pub(super) fn read_bridges(conn: &Connection) -> Result<Self> {
        let mut stmt = conn.prepare_cached("SELECT source_file,source_symbol,target_file,target_symbol,relation,context,line,target_anchor_line FROM ir_edges WHERE context LIKE 'bridge:%' ORDER BY line")?;
        let mut sites = BTreeMap::<Dependency, Vec<u32>>::new();
        for row in stmt.query_map([], |row| {
            Ok((
                Dependency {
                    source_file: row.get(0)?,
                    source_symbol: row.get(1)?,
                    target_file: row.get(2)?,
                    target_symbol: row.get(3)?,
                    relation: row.get(4)?,
                    context: row.get(5)?,
                    target_anchor_line: row.get(7)?,
                },
                row.get::<_, u32>(6)?,
            ))
        })? {
            let (edge, line) = row?;
            sites.entry(edge).or_default().push(line);
        }
        Ok(Self(sites))
    }

    pub(super) fn changes(self, mut after: Self) -> DependencyChanges {
        let mut result = DependencyChanges::default();
        for (edge, old_lines) in self.0 {
            let new_lines = after.0.remove(&edge).unwrap_or_default();
            // Remove unchanged occurrences before pairing moved references.
            let (mut old, mut new) = (Vec::new(), Vec::new());
            let (mut i, mut j) = (0, 0);
            while i < old_lines.len() && j < new_lines.len() {
                match old_lines[i].cmp(&new_lines[j]) {
                    std::cmp::Ordering::Less => {
                        old.push(old_lines[i]);
                        i += 1;
                    }
                    std::cmp::Ordering::Greater => {
                        new.push(new_lines[j]);
                        j += 1;
                    }
                    std::cmp::Ordering::Equal => {
                        i += 1;
                        j += 1;
                    }
                }
            }
            old.extend_from_slice(&old_lines[i..]);
            new.extend_from_slice(&new_lines[j..]);
            let moved = old.len().min(new.len());
            for (&previous, &line) in old.iter().zip(&new) {
                result.push(&edge, "moved", line, Some(previous));
            }
            for &line in &old[moved..] {
                result.push(&edge, "removed", line, None);
            }
            for &line in &new[moved..] {
                result.push(&edge, "added", line, None);
            }
        }
        for (edge, lines) in after.0 {
            for line in lines {
                result.push(&edge, "added", line, None);
            }
        }
        result
    }
}

/// Capture membership and the exact indexed revision before replacing each file.
pub(super) fn indexed_files(
    conn: &Connection,
    paths: &[String],
) -> Result<BTreeMap<String, String>> {
    let mut stmt = conn.prepare_cached("SELECT content_sha256 FROM ir_files WHERE path=?1")?;
    let mut files = BTreeMap::new();
    for path in paths {
        if let Some(digest) = stmt.query_row([path], |row| row.get(0)).optional()? {
            files.insert(path.clone(), digest);
        }
    }
    Ok(files)
}

/// Return newest batches first. The cursor is an exclusive database id, so
/// edits arriving while the reader pages backwards never shift its results.
pub(super) fn history_page(
    conn: &Connection,
    before: Option<i64>,
    since: Option<&str>,
    limit: usize,
) -> Result<Value> {
    history_page_range(conn, before, since, None, None, limit)
}

pub(super) fn history_page_range(
    conn: &Connection,
    before: Option<i64>,
    since: Option<&str>,
    after: Option<i64>,
    through: Option<i64>,
    limit: usize,
) -> Result<Value> {
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ir_dependency_history')", [], |row| row.get(0))?;
    if !exists {
        return Ok(json!({"batches": [], "next_before": null}));
    }
    let mut stmt = conn.prepare_cached("SELECT id, at, payload FROM ir_dependency_history WHERE id < ?1 AND at >= ?2 AND id > ?3 AND id <= ?4 ORDER BY id DESC LIMIT ?5")?;
    let rows = stmt.query_map(
        params![
            before.unwrap_or(i64::MAX),
            since.unwrap_or(""),
            after.unwrap_or(0),
            through.unwrap_or(i64::MAX),
            (limit + 1) as i64
        ],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )?;
    let mut batches = Vec::new();
    let mut last_id = None;
    let mut next_before = None;
    for row in rows {
        let (id, at, payload) = row?;
        if batches.len() == limit {
            next_before = last_id;
            break;
        }
        let changes: Value = serde_json::from_str(&payload)?;
        batches.push(json!({"id": id, "at": at, "dependency_changes": changes}));
        last_id = Some(id);
    }
    Ok(json!({"batches": batches, "next_before": next_before}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn complete_history_is_durable_and_pages_without_losing_sites() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("history.sqlite");
        let mut conn = Connection::open(&db).unwrap();
        conn.execute_batch("CREATE TABLE ir_dependency_history(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, payload TEXT NOT NULL)").unwrap();
        let edge = Dependency {
            source_file: "source.py".into(),
            source_symbol: None,
            target_file: "target.py".into(),
            target_symbol: None,
            relation: "calls".into(),
            context: None,
            target_anchor_line: None,
        };
        for batch in 0..40 {
            let count = if batch == 39 { 250 } else { 1 };
            let tx = conn.transaction().unwrap();
            let mut delta = DependencyChanges::default();
            for line in 1..=count {
                delta.push(&edge, "added", line, None);
            }
            delta.record(&tx).unwrap();
            tx.commit().unwrap();
        }
        drop(conn);
        let conn = Connection::open(&db).unwrap();
        let first = history_page(&conn, None, None, 1).unwrap();
        assert_eq!(
            first["batches"][0]["dependency_changes"]["sites"]
                .as_array()
                .unwrap()
                .len(),
            250
        );
        let mut cursor = first["next_before"].as_i64();
        let mut count = 1;
        let mut last_id = None;
        while let Some(before) = cursor {
            let next = history_page(&conn, Some(before), None, 7).unwrap();
            let batches = next["batches"].as_array().unwrap();
            count += batches.len();
            last_id = batches.last().and_then(|batch| batch["id"].as_i64());
            cursor = next["next_before"].as_i64();
        }
        assert_eq!(count, 40);
        assert_eq!(last_id, Some(1));
    }

    #[test]
    fn dependency_sites_track_exact_lines_even_when_total_edges_are_unchanged() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE ir_edges(source_file TEXT, source_symbol TEXT, target_file TEXT, target_symbol TEXT, relation TEXT, context TEXT, line INTEGER);
            INSERT INTO ir_edges VALUES ('main.py',NULL,'a.py','hello','calls',NULL,4), ('main.py',NULL,'a.py','hello','calls',NULL,8), ('main.py',NULL,'b.py','hello','calls',NULL,12), ('other.py',NULL,'a.py',NULL,'imports',NULL,1);").unwrap();
        let files = BTreeSet::from(["main.py"]);
        let before = DependencySnapshot::read(&conn, &files).unwrap();
        conn.execute_batch("UPDATE ir_edges SET line = 9 WHERE source_file = 'main.py' AND line = 8;
            UPDATE ir_edges SET target_file = 'c.py', line = 15 WHERE source_file = 'main.py' AND line = 12;
            DELETE FROM ir_edges WHERE source_file = 'other.py';").unwrap();
        let changes = before.changes(DependencySnapshot::read(&conn, &files).unwrap());
        assert_eq!((changes.added, changes.removed, changes.moved), (1, 1, 1));
        assert!(changes.sites.iter().any(|site| site.change == "added"
            && site.line == 15
            && site.edge.target_file == "c.py"));
        assert!(changes.sites.iter().any(|site| site.change == "removed"
            && site.line == 12
            && site.edge.target_file == "b.py"));
        assert!(
            changes.sites.iter().any(|site| site.change == "moved"
                && site.line == 9
                && site.previous_line == Some(8))
        );
        let unchanged = DependencySnapshot::read(&conn, &files)
            .unwrap()
            .changes(DependencySnapshot::read(&conn, &files).unwrap());
        assert!(unchanged.is_empty());
    }
}
