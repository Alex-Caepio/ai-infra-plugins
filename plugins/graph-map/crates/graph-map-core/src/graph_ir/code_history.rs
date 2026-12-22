//! Historical source is taken from the exact bytes parsed by the indexer.
//! Keep one bounded working copy per file. Only the excerpts referenced by a
//! committed dependency delta become immutable history, shared by content.

use super::{
    AstFileExtraction, DependencyChanges, GraphIrStore, MAX_FILE_BYTES, ParsedUnit,
    load_persisted_ir_extractions, lock_conn, read_bounded_bytes,
};
use crate::{Result, util};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

const CONTEXT: u32 = 5;
const MAX_LINE_BYTES: usize = 1024;
const MAX_CACHE_BYTES: usize = 256 * 1024;

pub(super) fn init(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ir_code_cache(
             path TEXT PRIMARY KEY, digest TEXT NOT NULL, payload TEXT NOT NULL
         );
         CREATE TABLE IF NOT EXISTS ir_code_fragments(
             hash TEXT PRIMARY KEY, lines TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS ir_dependency_code_refs(
             history_id INTEGER NOT NULL REFERENCES ir_dependency_history(id) ON DELETE CASCADE,
             site_index INTEGER NOT NULL, phase TEXT NOT NULL, role TEXT NOT NULL,
             path TEXT NOT NULL, line INTEGER NOT NULL, first_line INTEGER NOT NULL,
             truncated INTEGER NOT NULL, fragment TEXT NOT NULL REFERENCES ir_code_fragments(hash),
             PRIMARY KEY(history_id,site_index,phase,role)
         ) WITHOUT ROWID;
         CREATE VIEW IF NOT EXISTS ir_dependency_code AS
             SELECT r.history_id,r.site_index,r.phase,r.role,r.path,r.line,r.first_line,
                    f.lines,r.truncated
             FROM ir_dependency_code_refs r JOIN ir_code_fragments f ON f.hash=r.fragment;",
    )?;
    Ok(())
}

#[derive(Default, Serialize, Deserialize)]
struct CachedCode {
    declarations: BTreeMap<String, u32>,
    lines: BTreeMap<u32, String>,
    last_line: u32,
}

// Allow for JSON escaping, separators and one decimal u32 per map entry.
fn entry_budget(text: &str) -> usize {
    16 + text
        .bytes()
        .map(|b| match b {
            b'"' | b'\\' => 2,
            0..=31 => 6,
            _ => 1,
        })
        .sum::<usize>()
}

pub(super) fn capture(source: &str, ir: &AstFileExtraction) -> String {
    let mut code = CachedCode::default();
    let mut remaining = MAX_CACHE_BYTES - 128;
    let mut anchors: BTreeSet<u32> = ir
        .calls_and_refs
        .iter()
        .map(|r| r.line)
        .chain(ir.imports.iter().map(|r| r.line))
        .chain(ir.inheritance.iter().map(|r| r.line))
        .chain(ir.semantic_edges.iter().map(|r| r.line))
        .chain(ir.semantic_calls.iter().map(|r| r.line))
        .collect();
    for decl in &ir.declarations {
        let line = decl.start_line;
        anchors.insert(line);
        // Never pick one overload arbitrarily. A missing definition is
        // preferable to pointing to another method with the same name.
        let mut register = |name: String| {
            if let Some(previous) = code.declarations.get_mut(&name) {
                if *previous != line {
                    *previous = 0;
                }
            } else {
                let cost = entry_budget(&name);
                if remaining >= MAX_CACHE_BYTES / 2 + cost {
                    remaining -= cost;
                    code.declarations.insert(name, line);
                }
            }
        };
        let name = decl.entity.name.trim_start_matches('$');
        register(name.to_owned());
        if let Some(parent) = &decl.entity.parent
            && parent != &ir.rel_path
        {
            register(format!("{parent}::{name}"));
        }
    }
    let mut anchors = anchors.into_iter().peekable();
    for (index, text) in source.lines().enumerate() {
        let line = index as u32 + 1;
        code.last_line = line;
        while anchors.peek().is_some_and(|&n| n + CONTEXT < line) {
            anchors.next();
        }
        if anchors.peek().is_none_or(|&n| n > line + CONTEXT) {
            continue;
        }
        // Keep only whole lines. Never present a shortened statement as the
        // original, and do not split UTF-8 characters when enforcing limits.
        if text.len() > MAX_LINE_BYTES {
            continue;
        }
        let cost = entry_budget(text);
        if cost > remaining {
            continue;
        }
        remaining -= cost;
        code.lines.insert(line, text.to_owned());
    }
    serde_json::to_string(&code).expect("serializing code lines and symbol positions")
}

impl GraphIrStore {
    /// Populate pre-existing indexes on first use, without inventing code
    /// for the period before this feature. All filesystem IO happens outside
    /// the write lock. Check the digest again when publishing each chunk.
    pub(crate) fn seed_code_history(&self, root: &Path) -> Result<()> {
        let pending = self.with_read_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT f.path, f.content_sha256 FROM ir_files f
                 LEFT JOIN ir_code_cache c ON c.path=f.path
                 WHERE c.path IS NULL OR c.digest<>f.content_sha256",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })?;
        for chunk in pending.chunks(32) {
            let paths: Vec<_> = chunk.iter().map(|(path, _)| path.clone()).collect();
            let parsed = self.with_read_conn(|conn| load_persisted_ir_extractions(conn, &paths))?;
            let mut entries = Vec::new();
            for (path, digest) in chunk {
                let Some(ir) = parsed.get(path) else { continue };
                let Some((bytes, _, _)) = read_bounded_bytes(root, path, MAX_FILE_BYTES) else {
                    continue;
                };
                if util::sha(&bytes) != *digest {
                    continue;
                }
                let Ok(source) = std::str::from_utf8(&bytes) else {
                    continue;
                };
                entries.push((path, digest, capture(source, ir)));
            }
            if entries.is_empty() {
                continue;
            }
            let mut conn = lock_conn(&self.conn)?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for (path, digest, code) in entries {
                tx.execute(
                    "INSERT OR REPLACE INTO ir_code_cache(path,digest,payload)
                     SELECT path, content_sha256, ?3 FROM ir_files WHERE path=?1 AND content_sha256=?2",
                    params![path, digest, code],
                )?;
            }
            tx.commit()?;
        }
        Ok(())
    }
}

/// Run inside the same transaction that saved the history batch. The old
/// cache is still available even for a deleted file or renamed declaration.
pub(super) fn save(
    conn: &Connection,
    changes: &DependencyChanges,
    previous_files: &BTreeMap<String, String>,
    updated: &[&ParsedUnit],
    removed: &[String],
) -> Result<()> {
    if let Some(id) = changes.history_id {
        save_phase(conn, changes, id, Some(previous_files))?;
    }
    for path in removed {
        conn.execute("DELETE FROM ir_code_cache WHERE path=?1", [path])?;
    }
    let mut update = conn.prepare_cached(
        "INSERT OR REPLACE INTO ir_code_cache(path,digest,payload) VALUES (?1,?2,?3)",
    )?;
    for unit in updated {
        update.execute(params![unit.rel_path, unit.sha256, unit.code_cache])?;
    }
    if let Some(id) = changes.history_id {
        save_phase(conn, changes, id, None)?;
    }
    Ok(())
}

fn save_phase(
    conn: &Connection,
    changes: &DependencyChanges,
    history_id: i64,
    previous_files: Option<&BTreeMap<String, String>>,
) -> Result<()> {
    let before = previous_files.is_some();
    let phase = if before { "before" } else { "after" };
    let mut requests = BTreeMap::<&str, Vec<(usize, &str)>>::new();
    for (i, site) in changes.sites.iter().enumerate() {
        if (before && site.change == "added") || (!before && site.change == "removed") {
            continue;
        }
        requests
            .entry(&site.edge.source_file)
            .or_default()
            .push((i, "source"));
        if site.edge.target_symbol.is_some() || site.edge.target_anchor_line.is_some() {
            requests
                .entry(&site.edge.target_file)
                .or_default()
                .push((i, "target"));
        }
    }
    // Older builds can write the same index without updating our cache.
    // Unchanged dependencies still have the right digest in ir_files. For
    // replaced/deleted files the old digest only exists in previous_files.
    let mut lookup = conn.prepare_cached(
        "SELECT payload FROM ir_code_cache WHERE path=?1
           AND digest=COALESCE(?2,(SELECT content_sha256 FROM ir_files WHERE path=?1))",
    )?;
    let mut store =
        conn.prepare_cached("INSERT OR IGNORE INTO ir_code_fragments(hash,lines) VALUES (?1,?2)")?;
    let mut attach = conn.prepare_cached(
        "INSERT INTO ir_dependency_code_refs(history_id,site_index,phase,role,path,line,first_line,truncated,fragment)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
    )?;
    for (path, sites) in requests {
        let previous_digest = previous_files.and_then(|files| files.get(path));
        let Some(payload) = lookup
            .query_row(params![path, previous_digest], |row| {
                row.get::<_, String>(0)
            })
            .optional()?
        else {
            continue;
        };
        let code: CachedCode = serde_json::from_str(&payload)?;
        let mut saved = BTreeMap::new();
        for (i, role) in sites {
            let site = &changes.sites[i];
            let line = if role == "target" && site.edge.target_anchor_line.is_some() {
                site.edge.target_anchor_line.unwrap_or(1)
            } else if role == "target" {
                let Some(name) = site.edge.target_symbol.as_deref() else {
                    continue;
                };
                let Some(&line) = code.declarations.get(name) else {
                    continue;
                };
                line
            } else if before {
                site.previous_line.unwrap_or(site.line)
            } else {
                site.line
            };
            if !code.lines.contains_key(&line) {
                continue;
            }
            if let std::collections::btree_map::Entry::Vacant(slot) = saved.entry(line) {
                let mut first = line;
                let mut last = line;
                while line - first < CONTEXT && code.lines.contains_key(&(first - 1)) {
                    first -= 1;
                }
                while last - line < CONTEXT && code.lines.contains_key(&(last + 1)) {
                    last += 1;
                }
                let lines: Vec<_> = code
                    .lines
                    .range(first..=last)
                    .map(|(_, text)| text)
                    .collect();
                let json = serde_json::to_string(&lines)?;
                let hash = util::sha(json.as_bytes());
                store.execute(params![hash, json])?;
                slot.insert((first, first > 1 || last < code.last_line, hash));
            }
            let (first, clipped, hash) = &saved[&line];
            attach.execute(params![
                history_id, i, phase, role, path, line, first, clipped, hash
            ])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn historical_site(
        conn: &Connection,
        changes: &DependencyChanges,
        change: &str,
        phase: &str,
        role: &str,
    ) -> (u32, Vec<String>) {
        let index = changes
            .sites
            .iter()
            .position(|site| {
                site.change == change
                    && site.edge.target_symbol.as_deref() == Some("ping")
                    && site.edge.context.as_deref() != Some("import")
            })
            .unwrap_or_else(|| panic!("missing {change} call in {changes:?}"));
        let (line, payload): (u32, String) = conn
            .query_row(
                "SELECT line,lines FROM ir_dependency_code
             WHERE history_id=?1 AND site_index=?2 AND phase=?3 AND role=?4",
                params![changes.history_id.unwrap(), index, phase, role],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        (line, serde_json::from_str(&payload).unwrap())
    }

    #[test]
    fn code_follows_committed_sites_across_moves_deletions_and_restart() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        let state = temp.path().join("state");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("api.py"), "def ping(n):\n    return n + 1\n").unwrap();
        let store = GraphIrStore::open(&state, "history").unwrap();
        store.sync_workspace(&root).unwrap();
        let client = root.join("client.py");
        fs::write(
            &client,
            "from api import ping\ndef run():\n    return ping(1)\n",
        )
        .unwrap();
        let added = store
            .update_paths_with_delta(&root, &["client.py".into()])
            .unwrap()
            .dependency_changes;
        // Simulate an existing project from before the excerpt cache was introduced.
        {
            let conn = lock_conn(&store.conn).unwrap();
            conn.execute("DELETE FROM ir_code_cache", []).unwrap();
        }
        assert_eq!(store.sync_workspace(&root).unwrap().files_parsed, 0);
        fs::write(
            &client,
            "from api import ping\n\ndef run():\n    return ping(2)\n",
        )
        .unwrap();
        fs::write(
            root.join("api.py"),
            "# New version\ndef ping(n):\n    return n + 2\n",
        )
        .unwrap();
        let moved = store
            .sync_workspace_with_delta(&root)
            .unwrap()
            .dependency_changes;
        fs::remove_file(&client).unwrap();
        fs::remove_file(root.join("api.py")).unwrap();
        let removed = store
            .update_paths_with_delta(&root, &["client.py".into(), "api.py".into()])
            .unwrap()
            .dependency_changes;
        drop(store);
        let store = GraphIrStore::open_readonly(&state, "history")
            .unwrap()
            .unwrap();
        let conn = lock_conn(&store.conn).unwrap();
        let original = historical_site(&conn, &added, "added", "after", "source");
        assert_eq!(original.0, 3);
        assert_eq!(original.1[2], "    return ping(1)");
        assert_eq!(
            historical_site(&conn, &moved, "moved", "before", "source"),
            original
        );
        let latest = historical_site(&conn, &moved, "moved", "after", "source");
        assert_eq!(latest.0, 4);
        assert_eq!(latest.1[3], "    return ping(2)");
        assert_eq!(
            historical_site(&conn, &removed, "removed", "before", "source"),
            latest
        );
        let target = historical_site(&conn, &moved, "moved", "before", "target");
        assert_eq!(target.0, 1);
        assert_eq!(target.1[1], "    return n + 1");
        let latest_target = historical_site(&conn, &removed, "removed", "before", "target");
        assert_eq!(latest_target.0, 2);
        assert_eq!(latest_target.1[2], "    return n + 2");
        assert_eq!(
            historical_site(&conn, &moved, "moved", "after", "target"),
            latest_target
        );
        let (current, fragments): (i64, i64) = conn
            .query_row(
                "SELECT (SELECT count(*) FROM ir_code_cache),
                    (SELECT count(*) FROM ir_code_fragments)",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (current, fragments),
            (0, 4),
            "matching excerpts share one immutable row"
        );
    }

    #[test]
    fn older_writers_cannot_publish_stale_excerpts() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("api.py"), "def ping(n):\n    return n\n").unwrap();
        let client = root.join("client.py");
        fs::write(
            &client,
            "from api import ping\ndef run():\n    return ping(1)\n",
        )
        .unwrap();
        let store = GraphIrStore::open(&temp.path().join("state"), "history").unwrap();
        store.sync_workspace(&root).unwrap();
        {
            // An older writer updated both files without updating their excerpts.
            let conn = lock_conn(&store.conn).unwrap();
            conn.execute("UPDATE ir_code_cache SET digest='older'", [])
                .unwrap();
        }
        fs::write(
            &client,
            "from api import ping\n\ndef run():\n    return ping(2)\n",
        )
        .unwrap();
        let moved = store
            .update_paths_with_delta(&root, &["client.py".into()])
            .unwrap()
            .dependency_changes;
        assert!(moved.moved > 0);
        {
            let conn = lock_conn(&store.conn).unwrap();
            assert_eq!(
                historical_site(&conn, &moved, "moved", "after", "source").0,
                4
            );
            let stale: i64 = conn
                .query_row(
                    "SELECT count(*) FROM ir_dependency_code
                 WHERE history_id=?1 AND (phase='before' OR role='target')",
                    [moved.history_id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(stale, 0);
        }
        store.seed_code_history(&root).unwrap();
        fs::remove_file(client).unwrap();
        let removed = store
            .update_paths_with_delta(&root, &["client.py".into()])
            .unwrap()
            .dependency_changes;
        let conn = lock_conn(&store.conn).unwrap();
        assert_eq!(
            historical_site(&conn, &removed, "removed", "before", "target").0,
            1
        );
    }

    #[test]
    fn cache_bounds_include_json_escaping_and_keep_complete_utf8_lines() {
        let source = format!(
            "def ping(n):\n    # {}\n    # Пример\n{}",
            "x".repeat(MAX_LINE_BYTES),
            format!("    ping(1) # {}\n", "\t".repeat(200)).repeat(400)
        );
        let ir = crate::graph_ast::parse_file_ir("api.py", &source).unwrap();
        let payload = capture(&source, &ir);
        assert!(payload.len() <= MAX_CACHE_BYTES);
        let code: CachedCode = serde_json::from_str(&payload).unwrap();
        assert!(!code.lines.contains_key(&2));
        assert_eq!(code.lines[&3], "    # Пример");
        assert!(code.lines.len() < 400);
    }

    #[test]
    fn failed_history_write_rolls_back_the_index_and_the_working_copy() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("api.py"), "def ping(n):\n    return n\n").unwrap();
        let store = GraphIrStore::open(&temp.path().join("state"), "history").unwrap();
        store.sync_workspace(&root).unwrap();
        {
            let conn = lock_conn(&store.conn).unwrap();
            conn.execute_batch(
                "CREATE TRIGGER reject_snapshot BEFORE INSERT ON ir_dependency_code_refs
                BEGIN SELECT RAISE(ABORT, 'rejected for test'); END;",
            )
            .unwrap();
        }
        fs::write(
            root.join("client.py"),
            "from api import ping\ndef run():\n    return ping(1)\n",
        )
        .unwrap();
        assert!(store.update_paths(&root, &["client.py".into()]).is_err());
        {
            let conn = lock_conn(&store.conn).unwrap();
            for table in [
                "ir_dependency_history",
                "ir_code_fragments",
                "ir_dependency_code_refs",
            ] {
                let count: i64 = conn
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                    .unwrap();
                assert_eq!(count, 0);
            }
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM ir_code_cache WHERE path='client.py'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 0);
            conn.execute_batch("DROP TRIGGER reject_snapshot").unwrap();
        }
        let added = store
            .update_paths_with_delta(&root, &["client.py".into()])
            .unwrap()
            .dependency_changes;
        assert!(added.added > 0);
    }
}
