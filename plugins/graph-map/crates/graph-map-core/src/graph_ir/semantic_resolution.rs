//! Bounded semantic enrichment of the incremental Tree-sitter index.
//! Language servers and Clang run outside SQLite transactions. Missing tools or
//! incomplete compiler information leave the original extraction usable.
use super::{MAX_FILE_BYTES, ParsedUnit, read_bounded_bytes};
use crate::graph_ast::{SemanticCall, SemanticSite, semantic_sites};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::{Child, Command},
    time::{Duration, Instant},
};

mod clang;
mod lsp;
mod providers;

const MAX_DOCUMENTS: usize = 96;
const MAX_SITES: usize = 512;
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

pub(super) fn enabled() -> bool {
    match std::env::var("GRAPH_MAP_SEMANTIC").as_deref() {
        Ok("off" | "0" | "false") => false,
        Ok("on" | "1" | "true") => true,
        _ => !cfg!(test),
    }
}

pub(super) fn supported_language(lang: &str) -> bool {
    providers::provider(lang).is_some()
}
pub(super) fn available_language(lang: &str) -> bool {
    providers::available(lang)
}

fn find_tool(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".cargo/bin"));
        dirs.push(home.join("go/bin"));
        dirs.push(home.join(".local/share/graph-map-lsp/bin"));
        dirs.push(home.join(".local/share/graph-map-lsp/npm/node_modules/.bin"));
    }
    dirs.into_iter()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| file.is_file())
}

pub(super) fn tool_stamp() -> String {
    if !enabled() {
        return "off".to_owned();
    }
    let mut stamp = String::from("on");
    for name in providers::PROVIDERS
        .iter()
        .flat_map(|provider| provider.servers.iter().copied())
        .chain(["clang", "clang++", "tsserver", "swiftc", "scala-cli"])
    {
        if let Some(tool) = find_tool(name) {
            let modified = fs::metadata(&tool)
                .ok()
                .and_then(|meta| meta.modified().ok())
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_nanos());
            stamp.push_str(&format!("|{name}:{}:{modified}", tool.display()));
        }
    }
    stamp
}

fn isolated_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    let mut paths: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).collect())
        .unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        paths.push(home.join(".local/bin"));
        paths.push(home.join(".cargo/bin"));
        paths.push(home.join("go/bin"));
        paths.push(home.join(".local/share/graph-map-lsp/bin"));
        paths.push(home.join(".local/share/graph-map-lsp/npm/node_modules/.bin"));
    }
    if let Ok(path) = std::env::join_paths(paths) {
        command.env("PATH", path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
        .env("CARGO_NET_OFFLINE", "true")
        .env("GOPROXY", "off")
        .env("GOSUMDB", "off")
        .env("GOTOOLCHAIN", "local");
    command
}

fn terminate(child: &mut Child) {
    if child.try_wait().ok().flatten().is_none() {
        #[cfg(unix)]
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
        let _ = child.kill();
    }
    let _ = child.wait();
}

fn project_rel(root: &Path, path: &Path) -> Option<String> {
    let real = path.canonicalize().ok()?;
    let rel = real.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
    (!rel.is_empty() && crate::graph_ast::AstGrammar::from_rel_path(&rel).is_some()).then_some(rel)
}

fn token_at(source: &str, line: u32, column: u32) -> String {
    let Some(text) = source.lines().nth(line.saturating_sub(1) as usize) else {
        return String::new();
    };
    let mut chars = text.chars();
    let mut count = 0;
    while count < column {
        let Some(ch) = chars.next() else {
            return String::new();
        };
        count += ch.len_utf16() as u32;
    }
    chars
        .take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '~' | '$' | '?' | '!' | '`'))
        .collect()
}

fn target_token(root: &Path, path: &str, line: u32, column: u32) -> String {
    read_bounded_bytes(root, path, MAX_FILE_BYTES)
        .and_then(|(bytes, _, _)| String::from_utf8(bytes).ok())
        .map(|source| token_at(&source, line, column))
        .unwrap_or_default()
}

struct Document {
    index: usize,
    path: String,
    language: String,
    source: String,
    sites: Vec<SemanticSite>,
}

pub(super) fn enrich(root: &Path, units: &mut [ParsedUnit]) {
    if !enabled() || !units.iter().any(|unit| supported_language(&unit.language)) {
        return;
    }
    let Ok(root) = root.canonicalize() else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut groups: BTreeMap<(PathBuf, &'static str), Vec<Document>> = BTreeMap::new();
    let mut available = BTreeMap::new();
    let mut remaining: BTreeMap<&str, usize> = BTreeMap::new();
    let mut source_budget = 32 * 1024 * 1024usize;
    for (index, unit) in units.iter().enumerate() {
        let Some(provider) = providers::provider(&unit.language) else {
            continue;
        };
        if !*available
            .entry(provider.name)
            .or_insert_with(|| providers::available(&unit.language))
        {
            continue;
        }
        let capacity = remaining.entry(provider.name).or_insert(MAX_DOCUMENTS);
        if *capacity == 0 || source_budget < usize::try_from(unit.size).unwrap_or(usize::MAX) {
            continue;
        }
        let Some((bytes, _, _)) = read_bounded_bytes(&root, &unit.rel_path, MAX_FILE_BYTES) else {
            continue;
        };
        if crate::util::sha(&bytes) != unit.sha256 {
            continue;
        }
        let Ok(source) = String::from_utf8(bytes) else {
            continue;
        };
        let sites = semantic_sites(&unit.rel_path, &source);
        if sites.is_empty() && provider.name != "clang" {
            continue;
        }
        let workspace = providers::workspace(&root, &root.join(&unit.rel_path), provider);
        *capacity -= 1;
        source_budget = source_budget.saturating_sub(source.len());
        groups
            .entry((workspace, provider.name))
            .or_default()
            .push(Document {
                index,
                path: unit.rel_path.clone(),
                language: unit.language.clone(),
                source,
                sites,
            });
    }
    for ((workspace, language), documents) in groups {
        if Instant::now() >= deadline {
            break;
        }
        let Some(provider) = providers::PROVIDERS.iter().find(|p| p.name == language) else {
            continue;
        };
        let slice = deadline.min(Instant::now() + Duration::from_secs(provider.cold_start + 10));
        let mut results = BTreeMap::new();
        // Open declaration-only C/C++ units as well, so clangd can resolve their
        // out-of-line implementations without enabling a whole-workspace background index.
        let mut pending: Vec<&Document> = documents
            .iter()
            .filter(|doc| language == "clang" || !doc.sites.is_empty())
            .collect();
        for server in provider
            .servers
            .iter()
            .filter(|name| find_tool(name).is_some())
        {
            if Instant::now() >= slice || pending.is_empty() {
                break;
            }
            let result = lsp::resolve(
                &root,
                &workspace,
                server,
                &pending,
                slice,
                Duration::from_secs(provider.cold_start),
            );
            for (index, calls) in result {
                if !calls.is_empty() {
                    results.insert(index, calls);
                }
            }
            pending.retain(|doc| !doc.sites.is_empty() && !results.contains_key(&doc.index));
        }
        if language == "clang" {
            for doc in &documents {
                if Instant::now() >= slice {
                    break;
                }
                let compiler_deadline = slice.min(Instant::now() + Duration::from_secs(3));
                results.entry(doc.index).or_default().extend(clang::resolve(
                    &root,
                    doc,
                    compiler_deadline,
                ));
            }
        }
        for (index, mut calls) in results {
            calls.sort();
            calls.dedup();
            units[index].ir.semantic_calls = calls;
        }
    }
}
