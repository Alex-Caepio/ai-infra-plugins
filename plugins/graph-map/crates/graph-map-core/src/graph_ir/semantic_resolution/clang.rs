//! Clang's typed AST resolves overloads and calls originating in expanded C/C++ macros.
use super::*;
use serde_json::Value;
use std::{io::Read, process::Stdio, sync::mpsc, thread};

// Only compiler front-end options are forwarded. Do not execute compile database
// commands, link programs, load plugins or permit arbitrary compiler outputs.
fn compilation_flags(args: &[String]) -> Vec<String> {
    let mut result = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if matches!(
            arg.as_str(),
            "-I" | "-D"
                | "-U"
                | "-isystem"
                | "-iquote"
                | "-idirafter"
                | "-include"
                | "-imacros"
                | "-target"
                | "--target"
                | "--sysroot"
                | "-isysroot"
                | "-x"
        ) {
            if let Some(value) = args
                .get(i + 1)
                .filter(|value| !value.starts_with('-') && !value.starts_with('@'))
            {
                result.push(arg.clone());
                result.push(value.clone());
                i += 1;
            }
        } else if ["-I", "-D", "-U", "-std=", "--target=", "--sysroot="]
            .iter()
            .any(|prefix| arg.starts_with(prefix) && arg.len() > prefix.len())
            || matches!(
                arg.as_str(),
                "-pthread" | "-fms-extensions" | "-fno-exceptions" | "-fno-rtti" | "-fshort-wchar"
            )
        {
            result.push(arg.clone());
        }
        i += 1;
    }
    result
}

fn command_words(raw: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut escaped = false;
    for ch in raw.chars() {
        if escaped {
            word.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' && quote != Some('\'') {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                word.push(ch);
            }
        } else if matches!(ch, '\'' | '"') {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
        } else {
            word.push(ch);
        }
    }
    if !word.is_empty() && quote.is_none() && !escaped {
        words.push(word);
    }
    words
}

fn compile_configuration(root: &Path, file: &Path) -> (PathBuf, Vec<String>) {
    let candidates = [
        root.join("compile_commands.json"),
        root.join("build/compile_commands.json"),
    ];
    for db in candidates {
        if fs::metadata(&db).map_or(true, |m| m.len() > MAX_MESSAGE_BYTES as u64) {
            continue;
        }
        let Ok(raw) = fs::read(&db) else { continue };
        let Ok(Value::Array(entries)) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        for entry in entries {
            let directory = entry["directory"]
                .as_str()
                .map(PathBuf::from)
                .unwrap_or_else(|| root.to_owned());
            let directory = if directory.is_absolute() {
                directory
            } else {
                root.join(directory)
            };
            let Ok(directory) = directory.canonicalize() else {
                continue;
            };
            if !directory.starts_with(root) {
                continue;
            }
            let Some(name) = entry["file"].as_str() else {
                continue;
            };
            if directory.join(name).canonicalize().ok().as_deref() != Some(file) {
                continue;
            }
            let args = entry["arguments"]
                .as_array()
                .map(|args| {
                    args.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .or_else(|| entry["command"].as_str().map(command_words))
                .unwrap_or_default();
            return (directory, compilation_flags(&args));
        }
    }
    let fixed = root.join("compile_flags.txt");
    if fs::metadata(&fixed).is_ok_and(|meta| meta.len() <= 65536) {
        if let Ok(text) = fs::read_to_string(fixed) {
            let flags = text
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>();
            return (root.to_owned(), compilation_flags(&flags));
        }
    }
    (root.to_owned(), Vec::new())
}

fn compiler_ast(root: &Path, doc: &Document, deadline: Instant) -> Option<Value> {
    let tool = find_tool(if doc.language == "c" {
        "clang"
    } else {
        "clang++"
    })?;
    let file = root.join(&doc.path).canonicalize().ok()?;
    if !file.starts_with(root) {
        return None;
    }
    let (directory, flags) = compile_configuration(root, &file);
    let mut command = isolated_command(&tool);
    command.current_dir(directory).args(flags);
    command
        .args([
            "-fsyntax-only",
            "-fno-color-diagnostics",
            "-Xclang",
            "-ast-dump=json",
        ])
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .take((MAX_MESSAGE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .ok()
            .filter(|n| *n <= MAX_MESSAGE_BYTES)
            .map(|_| bytes);
        let _ = sender.send(result);
    });
    let result = receiver
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .ok()
        .flatten();
    terminate(&mut child);
    serde_json::from_slice(&result?).ok()
}

#[derive(Clone, Debug)]
struct Target {
    file: String,
    line: u32,
    column: u32,
    name: String,
    body: bool,
    previous: Option<String>,
}

fn callable(kind: &str) -> bool {
    matches!(
        kind,
        "FunctionDecl"
            | "CXXMethodDecl"
            | "CXXConstructorDecl"
            | "CXXDestructorDecl"
            | "CXXConversionDecl"
    )
}

fn source_position(
    root: &Path,
    value: &Value,
    current_file: &Path,
    source_cache: &mut BTreeMap<String, String>,
) -> Option<(String, u32, u32)> {
    let value = value.get("expansionLoc").unwrap_or(value);
    let file = value
        .get("file")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| current_file.to_owned());
    let relative = project_rel(root, &file)?;
    let offset = value.get("offset")?.as_u64()? as usize;
    if !source_cache.contains_key(&relative) {
        let (bytes, _, _) = read_bounded_bytes(root, &relative, MAX_FILE_BYTES)?;
        source_cache.insert(relative.clone(), String::from_utf8(bytes).ok()?);
    }
    let prefix = source_cache.get(&relative)?.get(..offset)?;
    let line = (prefix.bytes().filter(|byte| *byte == b'\n').count() + 1) as u32;
    let column = prefix
        .rsplit('\n')
        .next()
        .unwrap_or(prefix)
        .encode_utf16()
        .count() as u32;
    Some((relative, line, column))
}

fn callee(node: &Value) -> Option<(&str, &Value, bool)> {
    if let Some(id) = node["referencedMemberDecl"].as_str() {
        return Some((id, &node["range"]["end"], false));
    }
    if let Some(id) = node["referencedDecl"]["id"].as_str() {
        let kind = node["referencedDecl"]["kind"].as_str().unwrap_or("");
        if callable(kind) {
            return Some((id, &node["range"]["end"], false));
        }
        if matches!(kind, "VarDecl" | "ParmVarDecl") {
            return Some((id, &node["range"]["end"], true));
        }
    }
    if matches!(
        node["kind"].as_str(),
        Some(
            "ImplicitCastExpr"
                | "CStyleCastExpr"
                | "ParenExpr"
                | "UnaryOperator"
                | "ExprWithCleanups"
        )
    ) {
        return node["inner"].as_array()?.iter().find_map(callee);
    }
    None
}

fn assigned_functions(node: &Value, result: &mut std::collections::BTreeSet<String>) {
    if let Some((id, _, false)) = callee(node) {
        result.insert(id.to_owned());
        return;
    }
    if matches!(
        node["kind"].as_str(),
        Some("ConditionalOperator" | "BinaryConditionalOperator")
    ) {
        if let Some(children) = node["inner"].as_array() {
            for child in children.iter().skip(1) {
                assigned_functions(child, result);
            }
        }
    }
}

fn parse_ast(root: &Path, doc: &Document, tree: &Value) -> Vec<SemanticCall> {
    let mut targets: BTreeMap<String, Target> = BTreeMap::new();
    let mut raw_calls = Vec::new();
    let mut pointer_targets: BTreeMap<String, std::collections::BTreeSet<String>> = BTreeMap::new();
    let mut cache = BTreeMap::from([(doc.path.clone(), doc.source.clone())]);
    let mut current_file = root.join(&doc.path);
    let mut stack = vec![tree];
    while let Some(node) = stack.pop() {
        let kind = node["kind"].as_str().unwrap_or("");
        // Clang elides a file name when successive locations belong to the same file.
        if let Some(file) = node["loc"]["file"]
            .as_str()
            .or_else(|| node["range"]["begin"]["file"].as_str())
        {
            current_file = PathBuf::from(file);
        }
        if callable(kind) {
            if let (Some(id), Some(name), Some((file, line, column))) = (
                node["id"].as_str(),
                node["name"].as_str(),
                source_position(root, &node["loc"], &current_file, &mut cache),
            ) {
                let body = node["inner"].as_array().is_some_and(|children| {
                    children.iter().any(|child| {
                        matches!(child["kind"].as_str(), Some("CompoundStmt" | "CXXTryStmt"))
                    })
                });
                targets.insert(
                    id.to_owned(),
                    Target {
                        file,
                        line,
                        column,
                        name: name.to_owned(),
                        body,
                        previous: node["previousDecl"].as_str().map(str::to_owned),
                    },
                );
            }
        }
        if kind == "VarDecl" {
            if let (Some(id), Some(value)) = (
                node["id"].as_str(),
                node["inner"]
                    .as_array()
                    .and_then(|children| children.last()),
            ) {
                assigned_functions(value, pointer_targets.entry(id.to_owned()).or_default());
            }
        } else if kind == "BinaryOperator" && node["opcode"] == "=" {
            if let Some(children) = node["inner"]
                .as_array()
                .filter(|children| children.len() == 2)
            {
                if let Some((id, _, true)) = callee(&children[0]) {
                    assigned_functions(
                        &children[1],
                        pointer_targets.entry(id.to_owned()).or_default(),
                    );
                }
            }
        }
        if matches!(
            kind,
            "CallExpr" | "CXXMemberCallExpr" | "CXXOperatorCallExpr" | "CUDAKernelCallExpr"
        ) {
            if let Some((id, location, indirect)) = node["inner"]
                .as_array()
                .and_then(|children| children.first())
                .and_then(callee)
            {
                if let Some((file, line, column)) =
                    source_position(root, location, &current_file, &mut cache)
                        .filter(|(file, _, _)| file == &doc.path)
                {
                    let token = token_at(&doc.source, line, column);
                    let _ = file;
                    raw_calls.push((
                        id.to_owned(),
                        line,
                        column,
                        token,
                        location.get("expansionLoc").is_some(),
                        indirect,
                    ));
                }
            }
        }
        if let Some(children) = node["inner"].as_array() {
            stack.extend(children.iter().rev());
        }
    }
    let mut definitions = BTreeMap::new();
    for (id, target) in &targets {
        if !target.body {
            continue;
        }
        definitions.insert(id.clone(), target);
        let mut previous = target.previous.as_deref();
        for _ in 0..64 {
            let Some(id) = previous else { break };
            definitions.insert(id.to_owned(), target);
            previous = targets.get(id).and_then(|entry| entry.previous.as_deref());
        }
    }
    let mut result = Vec::new();
    for (id, line, column, token, expanded, indirect) in raw_calls {
        let ids: Vec<&str> = if indirect {
            pointer_targets
                .get(&id)
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect()
        } else {
            vec![id.as_str()]
        };
        for id in ids {
            if let Some(target) = definitions.get(id).copied().or_else(|| targets.get(id)) {
                result.push(SemanticCall {
                    line,
                    column,
                    token: token.clone(),
                    target_file: target.file.clone(),
                    target_line: target.line,
                    target_column: target.column,
                    target_name: target.name.clone(),
                    provider: if indirect {
                        "clang_pointer"
                    } else if expanded {
                        "clang_macro"
                    } else {
                        "clang_compiler"
                    }
                    .to_owned(),
                    possible: indirect,
                });
            }
        }
    }
    result
}

pub(super) fn resolve(root: &Path, doc: &Document, deadline: Instant) -> Vec<SemanticCall> {
    compiler_ast(root, doc, deadline)
        .map(|tree| parse_ast(root, doc, &tree))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compile_commands_only_forward_frontend_flags() {
        let args = command_words(
            "clang++ -I 'include dir' -DVALUE=2 -std=c++20 -c main.cpp -o out.o -fplugin=bad.so -Xclang -load -Xclang bad.so @flags",
        );
        assert_eq!(
            compilation_flags(&args),
            ["-I", "include dir", "-DVALUE=2", "-std=c++20"]
        );
    }
}
