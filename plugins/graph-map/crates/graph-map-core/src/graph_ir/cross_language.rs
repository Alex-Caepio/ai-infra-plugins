//! Materialized cross-language dependencies, derived from project-local contracts.
//! Keep the existing route/table hubs as shared-resource views; direct edges
//! connect the actual reference and definition locations for Code View and replay.
use super::*;

const MAX_DIRECT_BRIDGES: usize = 200_000;

#[derive(Clone, Debug)]
struct Fact {
    file: String,
    language: String,
    kind: String,
    key: String,
    symbol: Option<String>,
    line: u32,
    evidence: String,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Bridge {
    source: String,
    source_symbol: Option<String>,
    target: String,
    target_symbol: Option<String>,
    relation: String,
    context: String,
    line: u32,
    target_line: u32,
    confidence: String,
}

fn language_family(language: &str) -> &str {
    match language {
        "blade" => "php",
        "tsx" => "typescript",
        other => other,
    }
}

fn different(source: &Fact, target: &Fact) -> bool {
    source.file != target.file
        && language_family(&source.language) != language_family(&target.language)
}

fn insert(
    bridges: &mut BTreeSet<Bridge>,
    source: &Fact,
    target: &Fact,
    relation: &str,
    channel: &str,
    contract: &str,
    certain: bool,
) {
    if bridges.len() >= MAX_DIRECT_BRIDGES || !different(source, target) {
        return;
    }
    bridges.insert(Bridge {
        source: source.file.clone(),
        source_symbol: source.symbol.clone(),
        target: target.file.clone(),
        target_symbol: target.symbol.clone(),
        relation: relation.to_owned(),
        context: format!("bridge:{channel}|{contract}"),
        line: source.line,
        target_line: target.line,
        confidence: if certain { "EXTRACTED" } else { "INFERRED" }.to_owned(),
    });
}

fn route(key: &str) -> Option<(&str, Vec<&str>)> {
    let (verb, path) = key.strip_prefix("route:")?.split_once(' ')?;
    if !path.starts_with('/') {
        return None;
    }
    Some((
        verb,
        path.split('/').filter(|part| !part.is_empty()).collect(),
    ))
}

fn matches_segment(left: &str, right: &str) -> bool {
    if left == right || left == "{param}" || right == "{param}" {
        return true;
    }
    fn pattern_matches(pattern: &str, literal: &str) -> bool {
        let Some((prefix, suffix)) = pattern.split_once("{param}") else {
            return false;
        };
        !suffix.contains("{param}")
            && literal.starts_with(prefix)
            && literal.ends_with(suffix)
            && literal.len() >= prefix.len() + suffix.len()
    }
    pattern_matches(left, right) || pattern_matches(right, left)
}

fn external_http(evidence: &str) -> bool {
    let Some((_, rest)) = evidence.split_once("://") else {
        return false;
    };
    let authority = rest
        .split(['/', '\'', '"', '`', ' ', ')'])
        .next()
        .unwrap_or("");
    let host = authority.split(':').next().unwrap_or(authority);
    !matches!(host, "localhost" | "127.0.0.1" | "[" | "0.0.0.0")
}

fn api_bridges(facts: &[Fact], bridges: &mut BTreeSet<Bridge>) {
    let mut endpoints: BTreeMap<usize, Vec<(&Fact, &str, Vec<&str>)>> = BTreeMap::new();
    for fact in facts.iter().filter(|fact| fact.kind == "exposes_route") {
        if let Some((verb, parts)) = route(&fact.key) {
            endpoints
                .entry(parts.len())
                .or_default()
                .push((fact, verb, parts));
        }
    }
    for client in facts.iter().filter(|fact| fact.kind == "calls_route") {
        if bridges.len() >= MAX_DIRECT_BRIDGES {
            break;
        }
        let Some((verb, path)) = route(&client.key) else {
            continue;
        };
        let Some(options) = endpoints.get(&path.len()) else {
            continue;
        };
        let mut matched = Vec::new();
        for (endpoint, method, parts) in options {
            if !different(client, endpoint)
                || !(verb == *method || verb == "*" || *method == "*")
                || !path
                    .iter()
                    .zip(parts)
                    .all(|(left, right)| matches_segment(left, right))
            {
                continue;
            }
            let score = (
                parts
                    .iter()
                    .filter(|part| !part.contains("{param}"))
                    .count(),
                *method == verb,
            );
            matched.push((*endpoint, score));
        }
        if let Some(best) = matched.iter().map(|(_, score)| *score).max() {
            matched.retain(|(_, score)| *score == best);
        }
        let certain = matched.len() == 1
            && verb != "*"
            && !path.iter().any(|segment| segment.contains("{param}"))
            && !external_http(&client.evidence);
        for (endpoint, _) in matched {
            insert(
                bridges,
                client,
                endpoint,
                "calls",
                "api",
                &endpoint.key,
                certain,
            );
        }
    }
}

fn table_name(key: &str) -> Option<String> {
    let name = key.strip_prefix("table:")?.trim().to_ascii_lowercase();
    (!name.is_empty()).then_some(name)
}

fn database_bridges(facts: &[Fact], bridges: &mut BTreeSet<Bridge>) {
    let mut by_table: BTreeMap<String, Vec<&Fact>> = BTreeMap::new();
    let mut by_short: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for fact in facts.iter().filter(|fact| {
        matches!(
            fact.kind.as_str(),
            "reads_table" | "writes_table" | "defines_table"
        )
    }) {
        let Some(name) = table_name(&fact.key) else {
            continue;
        };
        by_short
            .entry(name.rsplit('.').next().unwrap_or(&name).to_owned())
            .or_default()
            .insert(name.clone());
        by_table.entry(name).or_default().push(fact);
    }
    for (name, members) in &by_table {
        if bridges.len() >= MAX_DIRECT_BRIDGES {
            break;
        }
        let short = name.rsplit('.').next().unwrap_or(name);
        // An unqualified name can share a qualified table only when the project
        // contains at most one explicit schema for that name.
        let qualified: Vec<&String> = by_short
            .get(short)
            .into_iter()
            .flatten()
            .filter(|name| name.contains('.'))
            .collect();
        let mut targets = members.clone();
        if qualified.len() == 1 {
            let other = if name.contains('.') {
                short
            } else {
                qualified[0].as_str()
            };
            if other != name {
                if let Some(shared) = by_table.get(other) {
                    targets.extend(shared.iter().copied());
                }
            }
        }
        let mut by_language: BTreeMap<&str, Vec<&Fact>> = BTreeMap::new();
        for target in targets
            .iter()
            .filter(|fact| matches!(fact.kind.as_str(), "defines_table" | "writes_table"))
        {
            by_language
                .entry(language_family(&target.language))
                .or_default()
                .push(target);
        }
        for source in members
            .iter()
            .filter(|fact| matches!(fact.kind.as_str(), "reads_table" | "writes_table"))
        {
            if bridges.len() >= MAX_DIRECT_BRIDGES {
                break;
            }
            for target in by_language
                .iter()
                .filter(|(language, _)| **language != language_family(&source.language))
                .flat_map(|(_, targets)| targets)
            {
                if bridges.len() >= MAX_DIRECT_BRIDGES {
                    break;
                }
                if target.kind == "defines_table"
                    || source.kind == "reads_table" && target.kind == "writes_table"
                {
                    // A shared identifier is evidence of potential data coupling;
                    // without an explicit connection identity it is not proof of the same DB instance.
                    let contract = if name.contains('.') {
                        name
                    } else {
                        &target.key.strip_prefix("table:").unwrap_or(name).to_owned()
                    };
                    insert(
                        bridges,
                        source,
                        target,
                        &source.kind,
                        "database",
                        &format!("table:{contract}"),
                        false,
                    );
                }
            }
        }
    }
}

fn ffi_key(key: &str) -> Option<(&str, &str)> {
    key.strip_prefix("ffi:")?.split_once('|')
}
fn lib_name(path: &str) -> String {
    let mut name = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase();
    if let Some(index) = name.find(".so") {
        name.truncate(index);
    }
    for suffix in [".dll", ".dylib", ".node", ".a"] {
        if let Some(stripped) = name.strip_suffix(suffix) {
            name = stripped.to_owned();
        }
    }
    name.strip_prefix("lib").unwrap_or(&name).to_owned()
}
fn library_matches(target: &Fact, library: &str) -> bool {
    if library.is_empty() {
        return false;
    }
    let name = lib_name(library);
    let file = Path::new(&target.file);
    file.file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| lib_name(stem) == name)
        || file
            .parent()
            .and_then(|dir| dir.file_name())
            .and_then(|s| s.to_str())
            .is_some_and(|folder| lib_name(folder) == name)
}

fn ffi_bridges(tx: &Transaction<'_>, facts: &[Fact], bridges: &mut BTreeSet<Bridge>) -> Result<()> {
    if !facts
        .iter()
        .any(|fact| matches!(fact.kind.as_str(), "ffi_call" | "ffi_candidate"))
    {
        return Ok(());
    }
    let mut exports: BTreeMap<&str, Vec<&Fact>> = BTreeMap::new();
    let mut imports: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for fact in facts {
        if let Some((symbol, _)) = ffi_key(&fact.key) {
            if fact.kind == "ffi_export" {
                exports.entry(symbol).or_default().push(fact);
            }
            if fact.kind == "ffi_import" {
                imports.entry(&fact.file).or_default().insert(symbol);
            }
        }
    }
    let mut includes: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut stmt = tx.prepare(
        "SELECT DISTINCT source_file,target_file FROM ir_edges WHERE relation='imports'",
    )?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (source, target) = row?;
        includes.entry(source).or_default().push(target);
    }
    for call in facts
        .iter()
        .filter(|fact| matches!(fact.kind.as_str(), "ffi_call" | "ffi_candidate"))
    {
        if bridges.len() >= MAX_DIRECT_BRIDGES {
            break;
        }
        let Some((symbol, library)) = ffi_key(&call.key) else {
            continue;
        };
        if call.kind == "ffi_candidate"
            && !includes.get(&call.file).is_some_and(|files| {
                files.iter().any(|file| {
                    imports
                        .get(file.as_str())
                        .is_some_and(|names| names.contains(symbol))
                })
            })
        {
            continue;
        }
        let mut candidates: Vec<&Fact> = exports
            .get(symbol)
            .into_iter()
            .flatten()
            .copied()
            .filter(|target| different(call, target))
            .collect();
        if candidates.is_empty() && symbol.starts_with("Java_") {
            let prefix = format!("{symbol}__");
            candidates = exports
                .iter()
                .filter(|(name, _)| name.starts_with(&prefix))
                .flat_map(|(_, values)| values.iter().copied())
                .filter(|target| different(call, target))
                .collect();
        }
        if !library.is_empty()
            && candidates
                .iter()
                .any(|target| library_matches(target, library))
        {
            candidates.retain(|target| library_matches(target, library));
        }
        let certain = candidates.len() == 1
            && call.language == "go"
            && Path::new(&call.file).parent() == Path::new(&candidates[0].file).parent();
        for target in candidates {
            insert(
                bridges,
                call,
                target,
                "calls",
                "ffi",
                &format!("ffi:{symbol}"),
                certain,
            );
        }
    }
    Ok(())
}

fn normalized_path(base: &Path, path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in base.components().chain(path.components()) {
        match component {
            Component::Normal(name) => parts.push(name.to_str()?.to_owned()),
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop()?;
            }
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

fn process_bridges(
    root: &Path,
    facts: &[Fact],
    files: &BTreeMap<String, String>,
    bridges: &mut BTreeSet<Bridge>,
) {
    for call in facts.iter().filter(|fact| fact.kind == "process_call") {
        let Some(script) = call.key.strip_prefix("process:") else {
            continue;
        };
        let path = Path::new(script);
        let mut candidates = BTreeSet::new();
        if path.is_absolute() {
            if let Ok(rel) = path.strip_prefix(root) {
                if let Some(rel) = normalized_path(Path::new(""), rel) {
                    candidates.insert(rel);
                }
            }
        } else {
            if let Some(rel) = normalized_path(Path::new(""), path) {
                candidates.insert(rel);
            }
            if let Some(rel) = normalized_path(
                Path::new(&call.file).parent().unwrap_or(Path::new("")),
                path,
            ) {
                candidates.insert(rel);
            }
        }
        candidates.retain(|candidate| files.contains_key(candidate));
        let certain = candidates.len() == 1;
        for file in candidates {
            let target = Fact {
                file: file.clone(),
                language: files[&file].clone(),
                kind: String::new(),
                key: String::new(),
                symbol: None,
                line: 1,
                evidence: String::new(),
            };
            insert(
                bridges,
                call,
                &target,
                "calls",
                "process",
                &format!("process:{file}"),
                certain,
            );
        }
    }
}

/// Reconcile the direct dependency rows with the current indexed contract facts.
/// Facts are read once and existing rows are retained when their anchors agree.
pub(super) fn reconcile(tx: &Transaction<'_>, root: &Path) -> Result<BTreeSet<String>> {
    let mut facts = Vec::new();
    let mut stmt = tx.prepare("SELECT e.file_path,f.language,e.kind,e.target,e.source_symbol,e.line,e.evidence FROM ir_semantic_edges e JOIN ir_files f ON f.path=e.file_path WHERE e.kind IN ('exposes_route','calls_route','reads_table','writes_table','defines_table','ffi_export','ffi_import','ffi_call','ffi_candidate','process_call') ORDER BY e.file_path,e.line,e.kind,e.target")?;
    for row in stmt.query_map([], |r| {
        Ok(Fact {
            file: r.get(0)?,
            language: r.get(1)?,
            kind: r.get(2)?,
            key: r.get(3)?,
            symbol: r.get(4)?,
            line: r.get(5)?,
            evidence: r.get(6)?,
        })
    })? {
        facts.push(row?);
    }
    let mut desired = BTreeSet::new();
    if !facts.is_empty() {
        api_bridges(&facts, &mut desired);
        database_bridges(&facts, &mut desired);
        ffi_bridges(tx, &facts, &mut desired)?;
        if facts.iter().any(|fact| fact.kind == "process_call") {
            let mut query = tx.prepare("SELECT path,language FROM ir_files")?;
            let files = query
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
            process_bridges(root, &facts, &files, &mut desired);
        }
    }
    let mut existing = BTreeMap::new();
    let mut query = tx.prepare("SELECT id,source_file,source_symbol,target_file,target_symbol,relation,context,line,target_anchor_line,confidence FROM ir_edges WHERE context LIKE 'bridge:%'")?;
    for row in query.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            Bridge {
                source: r.get(1)?,
                source_symbol: r.get(2)?,
                target: r.get(3)?,
                target_symbol: r.get(4)?,
                relation: r.get(5)?,
                context: r.get(6)?,
                line: r.get(7)?,
                target_line: r.get(8)?,
                confidence: r.get(9)?,
            },
        ))
    })? {
        let (id, bridge) = row?;
        existing.insert(bridge, id);
    }
    let mut dirty = BTreeSet::new();
    let mut delete = tx.prepare_cached("DELETE FROM ir_edges WHERE id=?1")?;
    for (bridge, id) in &existing {
        if !desired.contains(bridge) {
            delete.execute([id])?;
            dirty.insert(bridge.source.clone());
        }
    }
    let mut add = tx.prepare_cached("INSERT INTO ir_edges(source_file,source_symbol,target_file,target_symbol,relation,context,line,target_anchor_line,confidence) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)")?;
    for bridge in desired {
        if !existing.contains_key(&bridge) {
            add.execute(params![
                bridge.source,
                bridge.source_symbol,
                bridge.target,
                bridge.target_symbol,
                bridge.relation,
                bridge.context,
                bridge.line,
                bridge.target_line,
                bridge.confidence
            ])?;
            dirty.insert(bridge.source.clone());
        }
    }
    Ok(dirty)
}
