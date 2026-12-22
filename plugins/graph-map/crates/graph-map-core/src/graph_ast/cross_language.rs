//! Explicit foreign-function and process boundaries. Matching project-local
//! definitions happens after all languages have been indexed.
use super::*;

fn symbol_key(name: &str, library: &str) -> String {
    format!("ffi:{}|{}", name.trim(), library.trim())
}

fn library_from_strings(strings: &[String]) -> String {
    strings
        .iter()
        .rev()
        .find(|value| {
            let lower = value.to_ascii_lowercase();
            lower.contains(".so")
                || lower.ends_with(".dll")
                || lower.ends_with(".dylib")
                || lower.ends_with(".node")
        })
        .or_else(|| {
            strings
                .first()
                .filter(|value| !value.contains(['\n', '(', ';', '{']))
        })
        .cloned()
        .unwrap_or_default()
}

fn quoted_values(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut start = None;
    let mut escaped = false;
    for (index, ch) in text.char_indices() {
        if let Some((from, quote)) = start {
            if escaped {
                escaped = false;
                continue;
            }
            if ch == '\\' {
                escaped = true;
                continue;
            }
            if ch == quote {
                result.push(text[from..index].to_owned());
                start = None;
            }
        } else if matches!(ch, '\'' | '"') {
            start = Some((index + 1, ch));
        }
    }
    result
}

fn named_literal(text: &str, key: &str) -> Option<String> {
    let index = text.find(key)?;
    quoted_values(&text[index + key.len()..]).into_iter().next()
}

fn leaf(text: &str) -> &str {
    text.rsplit([':', '.', '\\']).next().unwrap_or(text).trim()
}

/// Binding assignments such as `lib = ctypes.CDLL("libcalc.so")`,
/// `const lib = ffi.Library(...)`, `$ffi = FFI::cdef(...)`.
fn assignment(node: Node<'_>) -> Option<(Node<'_>, Node<'_>)> {
    match node.kind() {
        "assignment" | "assignment_expression" => Some((
            node.child_by_field_name("left")?,
            node.child_by_field_name("right")?,
        )),
        "variable_declarator" | "let_declaration" => Some((
            node.child_by_field_name("name")
                .or_else(|| node.child_by_field_name("pattern"))?,
            node.child_by_field_name("value")?,
        )),
        _ => None,
    }
}

fn call_parts(ctx: &ExtractCtx<'_>, node: Node<'_>) -> Option<(String, String, Vec<String>)> {
    let mut receiver = None;
    let function = match node.kind() {
        "call" if ctx.grammar == AstGrammar::Ruby => {
            receiver = node.child_by_field_name("receiver");
            node.child_by_field_name("method")?
        }
        "call" | "call_expression" | "function_call_expression" | "invocation_expression" => {
            node.child_by_field_name("function")?
        }
        "member_call_expression"
        | "nullsafe_member_call_expression"
        | "scoped_call_expression"
        | "method_invocation" => {
            receiver = node
                .child_by_field_name("object")
                .or_else(|| node.child_by_field_name("scope"));
            node.child_by_field_name("name")?
        }
        _ => return None,
    };
    let mut name_node = function;
    if matches!(
        function.kind(),
        "attribute"
            | "member_expression"
            | "field_expression"
            | "selector_expression"
            | "member_access_expression"
            | "scoped_identifier"
            | "qualified_identifier"
    ) {
        receiver = function
            .child_by_field_name("object")
            .or_else(|| function.child_by_field_name("operand"))
            .or_else(|| function.child_by_field_name("value"))
            .or_else(|| function.child_by_field_name("argument"))
            .or_else(|| function.child_by_field_name("expression"))
            .or_else(|| function.child_by_field_name("path"))
            .or_else(|| function.child_by_field_name("scope"));
        name_node = function
            .child_by_field_name("attribute")
            .or_else(|| function.child_by_field_name("property"))
            .or_else(|| function.child_by_field_name("field"))
            .or_else(|| function.child_by_field_name("name"))
            .unwrap_or(function);
    }
    let raw = ctx.text(name_node).trim();
    let name = leaf(raw).to_owned();
    let recv = receiver
        .map(|node| ctx.text(node).trim().to_owned())
        .unwrap_or_default();
    let strings = node
        .child_by_field_name("arguments")
        .map(|args| all_string_arg_texts(args, ctx.source))
        .unwrap_or_default();
    Some((recv, name, strings))
}

fn native_loader(receiver: &str, name: &str, strings: &[String]) -> bool {
    let lower = receiver.to_ascii_lowercase();
    match name {
        "CDLL" | "PyDLL" | "WinDLL" | "LoadLibrary" => {
            lower.contains("ctypes") || matches!(lower.as_str(), "cdll" | "windll")
        }
        "dlopen" => lower.contains("fiddle") || lower.contains("ffi"),
        "Library" => lower.contains("ffi"),
        "cdef" | "load" => lower == "ffi" || lower.ends_with("\\ffi"),
        "require" => strings.first().is_some_and(|path| path.ends_with(".node")),
        _ => false,
    }
}

fn preceding_attributes(ctx: &ExtractCtx<'_>, line: u32) -> String {
    let first = line.saturating_sub(5).max(1) as usize;
    ctx.source
        .lines()
        .skip(first - 1)
        .take(line.saturating_sub(first as u32) as usize)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .take_while(|line| {
            let trimmed = line.trim();
            trimmed.is_empty()
                || trimmed.starts_with("#[")
                || trimmed.starts_with('@')
                || trimmed.starts_with('[')
        })
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n")
}

fn jni_name(namespace: Option<&str>, owner: &str, method: &str) -> String {
    let escape = |name: &str| {
        name.replace('_', "_1")
            .replace(['.', '/'], "_")
            .replace('$', "_00024")
    };
    let qualified = if let Some(namespace) = namespace.filter(|namespace| !namespace.is_empty()) {
        format!("{namespace}.{owner}")
    } else {
        owner.to_owned()
    };
    format!("Java_{}_{}", escape(&qualified), escape(method))
}

fn is_interpreter(name: &str, path: &str) -> bool {
    let program = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .trim_end_matches(".exe")
        .to_ascii_lowercase();
    let lower = path.to_ascii_lowercase();
    ((program.starts_with("python") || program == "py") && lower.ends_with(".py"))
        || (matches!(
            program.as_str(),
            "node" | "nodejs" | "bun" | "deno" | "tsx" | "ts-node"
        ) && [".js", ".mjs", ".cjs", ".ts", ".tsx"]
            .iter()
            .any(|extension| lower.ends_with(extension)))
        || (program.starts_with("php") && lower.ends_with(".php"))
        || (program.starts_with("ruby") && lower.ends_with(".rb"))
        || (program == "swift" && lower.ends_with(".swift"))
        || (matches!(program.as_str(), "scala" | "scala-cli") && lower.ends_with(".scala"))
        || (program == "java" && lower.ends_with(".java"))
        || (program == "go" && lower.ends_with(".go"))
}

pub(super) fn emit_process_call(
    ctx: &mut ExtractCtx<'_>,
    receiver: Option<&str>,
    callee: &str,
    args: &[String],
    evidence: &str,
    source: Option<String>,
    line: u32,
) {
    let recv = receiver.unwrap_or("").to_ascii_lowercase();
    let name = callee.to_ascii_lowercase();
    let process_api = (recv.contains("subprocess")
        && matches!(
            name.as_str(),
            "run" | "popen" | "call" | "check_call" | "check_output"
        ))
        || (recv.contains("child_process")
            && matches!(
                name.as_str(),
                "spawn" | "execfile" | "spawnsync" | "execfilesync" | "exec"
            ))
        || (matches!(
            name.as_str(),
            "spawn" | "execfile" | "spawnsync" | "execfilesync"
        ) && recv.is_empty())
        || (recv == "exec" && name == "command")
        || (recv.contains("process") && name == "start")
        || (recv.contains("command::new")
            && matches!(name.as_str(), "status" | "output" | "spawn"))
        || (matches!(
            name.as_str(),
            "system" | "proc_open" | "shell_exec" | "popen"
        ) && (recv.is_empty() || recv == "os"));
    if !process_api {
        return;
    }
    let mut literal_args = if recv.contains("command::new") || recv.contains("processbuilder") {
        quoted_values(evidence)
    } else {
        args.to_vec()
    };
    if literal_args.len() == 1 {
        // Only a literal interpreter and script path; do not interpret shell syntax.
        let command = &literal_args[0];
        if !command.contains([';', '|', '&', '$', '`', '>', '<', '\n']) {
            literal_args = command.split_whitespace().map(str::to_owned).collect();
        }
    }
    let Some(program) = literal_args.first() else {
        return;
    };
    if let Some(path) = literal_args
        .iter()
        .skip(1)
        .find(|path| is_interpreter(program, path))
    {
        ctx.push_semantic(
            "process_call",
            format!("process:{path}"),
            source,
            line,
            evidence,
        );
    }
}

pub(super) fn extract_bridges(ctx: &mut ExtractCtx<'_>, root: Node<'_>) {
    // Most application files have no explicit native/process boundary. Keep the
    // additional AST traversal out of those files; HTTP and SQL facts are separate.
    if !matches!(
        ctx.grammar,
        AstGrammar::C | AstGrammar::Cpp | AstGrammar::Rust | AstGrammar::Go | AstGrammar::Swift
    ) {
        let lower = ctx.source.to_ascii_lowercase();
        if ![
            "ctypes",
            "cdll",
            "loadlibrary",
            "ffi",
            "fiddle",
            "dlopen",
            ".node",
            "unmanagedcallersonly",
            "dllimport",
            "libraryimport",
            "native ",
            "external ",
            "subprocess",
            "child_process",
            "execfile",
            "spawn",
            "proc_open",
            "shell_exec",
            "popen",
            "system(",
            "process.start",
            "processbuilder",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
        {
            return;
        }
    }
    let mut nodes = vec![root];
    let mut bindings: BTreeMap<(Option<String>, String), BTreeSet<String>> = BTreeMap::new();
    let mut extern_ranges = Vec::new();
    let mut calls = Vec::new();
    while let Some(node) = nodes.pop() {
        if matches!(node.kind(), "linkage_specification" | "foreign_mod_item")
            && ctx.text(node).starts_with("extern")
        {
            extern_ranges.push((start_line(node), end_line(node)));
        }
        if let Some((name, value)) = assignment(node) {
            if let Some((receiver, call, strings)) = call_parts(ctx, value) {
                if native_loader(&receiver, &call, &strings) {
                    bindings
                        .entry((
                            ctx.enclosing_symbol_at_line(start_line(node)),
                            ctx.text(name).trim().to_owned(),
                        ))
                        .or_default()
                        .insert(library_from_strings(&strings));
                }
            }
        }
        if let Some((receiver, member, strings)) = call_parts(ctx, node) {
            calls.push((
                receiver,
                member,
                strings,
                start_line(node),
                clip_str(ctx.text(node), 512),
            ));
        }
        let mut cursor = node.walk();
        nodes.extend(node.named_children(&mut cursor));
    }
    let declarations = ctx.declarations.clone();
    let mut imports: BTreeMap<String, (String, String)> = BTreeMap::new();
    for decl in &declarations {
        let name = &decl.entity.name;
        let signature = &decl.signature;
        let callable = matches!(decl.entity.kind.as_str(), "function" | "method");
        if !callable {
            continue;
        }
        let body = !decl.body_fingerprint.is_empty();
        let external = extern_ranges
            .iter()
            .any(|(start, end)| decl.start_line >= *start && decl.start_line <= *end)
            || signature.contains("extern \"C\"");
        let attributes = preceding_attributes(ctx, decl.start_line);
        let metadata = format!("{attributes}\n{signature}");
        let export = match ctx.grammar {
            AstGrammar::C
                if body
                    && decl.entity.kind == "function"
                    && !decl.modifiers.iter().any(|m| m == "file_local") =>
            {
                Some(name.clone())
            }
            AstGrammar::Cpp if body && external && decl.entity.kind == "function" => {
                Some(name.clone())
            }
            AstGrammar::Rust
                if body
                    && external
                    && (metadata.contains("no_mangle") || metadata.contains("export_name")) =>
            {
                Some(named_literal(&metadata, "export_name").unwrap_or_else(|| name.clone()))
            }
            AstGrammar::Swift if body && metadata.contains("@_cdecl") => {
                named_literal(&metadata, "@_cdecl")
            }
            AstGrammar::CSharp if body && metadata.contains("UnmanagedCallersOnly") => {
                named_literal(&metadata, "EntryPoint")
            }
            _ => None,
        };
        if let Some(export) = export {
            ctx.push_semantic(
                "ffi_export",
                symbol_key(&export, ""),
                Some(name.clone()),
                decl.start_line,
                signature,
            );
        }
        let imported = match ctx.grammar {
            AstGrammar::C if !body && decl.entity.kind == "function" => {
                Some((name.clone(), String::new()))
            }
            AstGrammar::Cpp | AstGrammar::Rust if !body && external => {
                Some((name.clone(), String::new()))
            }
            AstGrammar::CSharp
                if !body
                    && (metadata.contains("DllImport") || metadata.contains("LibraryImport")) =>
            {
                Some((
                    named_literal(&metadata, "EntryPoint").unwrap_or_else(|| name.clone()),
                    named_literal(&metadata, "DllImport")
                        .or_else(|| named_literal(&metadata, "LibraryImport"))
                        .unwrap_or_default(),
                ))
            }
            AstGrammar::Java | AstGrammar::Kotlin
                if !body && (signature.contains("native ") || signature.contains("external ")) =>
            {
                decl.entity.parent.as_deref().map(|owner| {
                    (
                        jni_name(ctx.namespace.as_deref(), owner, name),
                        String::new(),
                    )
                })
            }
            _ => None,
        };
        if let Some((symbol, library)) = imported {
            imports.insert(name.clone(), (symbol.clone(), library.clone()));
            ctx.push_semantic(
                "ffi_import",
                symbol_key(&symbol, &library),
                Some(name.clone()),
                decl.start_line,
                signature,
            );
        }
    }
    let cgo = ctx.grammar == AstGrammar::Go && ctx.imports.iter().any(|import| import.path == "C");
    for (receiver, name, strings, line, evidence) in calls {
        let source = ctx.enclosing_symbol_at_line(line);
        if let Some(libraries) = bindings
            .get(&(source.clone(), receiver.clone()))
            .or_else(|| bindings.get(&(None, receiver.clone())))
        {
            for library in libraries {
                ctx.push_semantic(
                    "ffi_call",
                    symbol_key(&name, library),
                    source.clone(),
                    line,
                    &evidence,
                );
            }
        } else if cgo && receiver == "C" {
            ctx.push_semantic(
                "ffi_call",
                symbol_key(&name, ""),
                source.clone(),
                line,
                &evidence,
            );
        } else if let Some((symbol, library)) = imports.get(&name) {
            ctx.push_semantic(
                "ffi_call",
                symbol_key(symbol, library),
                source.clone(),
                line,
                &evidence,
            );
        } else if matches!(ctx.grammar, AstGrammar::C | AstGrammar::Cpp)
            && receiver.is_empty()
            && !declarations
                .iter()
                .any(|d| d.entity.name == name && !d.body_fingerprint.is_empty())
            && ctx.imports.iter().any(|import| import.kind == "include")
        {
            // An included C prototype may refer to a Rust/C# export. Only resolve
            // this candidate if the project actually declares a matching import.
            ctx.push_semantic(
                "ffi_candidate",
                symbol_key(&name, ""),
                source.clone(),
                line,
                &evidence,
            );
        }
        emit_process_call(
            ctx,
            Some(&receiver),
            &name,
            &strings,
            &evidence,
            source,
            line,
        );
    }
}
