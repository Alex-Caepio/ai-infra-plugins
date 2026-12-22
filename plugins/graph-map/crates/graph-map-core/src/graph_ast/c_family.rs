//! C and C++ declarations and line-anchored references.
use super::*;

pub(super) fn extract_c_family(ctx: &mut ExtractCtx<'_>, root: Node<'_>) {
    walk(ctx, root, "", None, false, &mut BTreeMap::new(), 0);
}

fn qualify(scope: &str, name: &str) -> String {
    if scope.is_empty() || name.contains("::") {
        name.to_owned()
    } else {
        format!("{scope}::{name}")
    }
}

fn type_name(ctx: &ExtractCtx<'_>, node: Node<'_>) -> String {
    if matches!(
        node.kind(),
        "struct_specifier"
            | "class_specifier"
            | "union_specifier"
            | "enum_specifier"
            | "template_type"
    ) {
        if let Some(name) = node.child_by_field_name("name") {
            return type_name(ctx, name);
        }
    }
    ctx.text(node).trim().trim_start_matches("::").to_owned()
}

fn declarator_name<'tree>(node: Node<'tree>) -> Option<Node<'tree>> {
    match node.kind() {
        "identifier"
        | "field_identifier"
        | "type_identifier"
        | "qualified_identifier"
        | "destructor_name"
        | "operator_name" => Some(node),
        "parameter_list" | "argument_list" => None,
        _ => {
            if let Some(inner) = node.child_by_field_name("declarator") {
                return declarator_name(inner);
            }
            let mut cursor = node.walk();
            node.named_children(&mut cursor).find_map(declarator_name)
        }
    }
}

fn function_declarator(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() == "function_declarator" {
        // A declared pointer to a function is a variable, not a function definition.
        let inner = node.child_by_field_name("declarator")?;
        if inner.kind() == "parenthesized_declarator"
            && inner
                .named_child(0)
                .is_some_and(|n| matches!(n.kind(), "pointer_declarator" | "reference_declarator"))
        {
            return None;
        }
        return Some(node);
    }
    node.child_by_field_name("declarator")
        .and_then(function_declarator)
}

fn emit_ref(
    ctx: &mut ExtractCtx<'_>,
    node: Node<'_>,
    target: &str,
    member: Option<&str>,
    kind: Option<&str>,
    access: &str,
    owner: Option<&str>,
) {
    ctx.push_ref(AstRef {
        target_name: target.to_owned(),
        member: member.map(str::to_owned),
        context: match access {
            "call" => "call",
            "type" => "parameter_type",
            _ => "field",
        }
        .to_owned(),
        access: access.to_owned(),
        member_kind: kind.map(str::to_owned),
        owner_type: member.map(|_| target.to_owned()),
        enclosing_symbol: owner.map(str::to_owned),
        is_static: false,
        line: start_line(node),
        evidence: clip_str(ctx.text(node), 160),
    });
}

fn emit_function(
    ctx: &mut ExtractCtx<'_>,
    node: Node<'_>,
    decl: Node<'_>,
    scope: &str,
    owner: Option<&str>,
    depth: usize,
) {
    let Some(function) = function_declarator(decl) else {
        return;
    };
    let Some(name_node) = function
        .child_by_field_name("declarator")
        .and_then(declarator_name)
    else {
        return;
    };
    let raw = ctx.text(name_node).trim();
    let (parent, name) = if let Some((qualifier, name)) = raw.rsplit_once("::") {
        (Some(qualify(scope, qualifier)), name)
    } else {
        (
            owner
                .map(str::to_owned)
                .or_else(|| (!scope.is_empty()).then(|| scope.to_owned())),
            raw,
        )
    };
    let kind = if owner.is_some() || raw.contains("::") {
        "method"
    } else {
        "function"
    };
    let body = node.child_by_field_name("body");
    let signature = header_without_comments(
        node,
        body.map_or(node.end_byte(), |n| n.start_byte()),
        ctx.source,
    );
    let params = function.child_by_field_name("parameters");
    let param_signature = params.map(|n| ctx.text(n).to_owned()).unwrap_or_default();
    let modifiers = if kind == "function"
        && child_by_kind(node, "storage_class_specifier").is_some_and(|n| ctx.text(n) == "static")
    {
        vec!["file_local".to_owned()]
    } else {
        Vec::new()
    };
    ctx.push_decl(
        kind,
        name,
        parent.clone(),
        start_line(node),
        end_line(node),
        None,
        modifiers,
        signature,
        param_signature,
        body.map(|n| ast_body_fingerprint(n, ctx.source))
            .unwrap_or_default(),
    );
    let mut vars = BTreeMap::new();
    if let Some(owner) = parent.as_deref() {
        vars.insert("this".to_owned(), owner.to_owned());
    }
    if let Some(params) = params {
        let mut cursor = params.walk();
        for param in params.named_children(&mut cursor) {
            if let Some(ty) = param.child_by_field_name("type") {
                let type_name = type_name(ctx, ty);
                emit_ref(ctx, ty, &type_name, None, None, "type", parent.as_deref());
                if let Some(name) = param
                    .child_by_field_name("declarator")
                    .and_then(declarator_name)
                {
                    vars.insert(ctx.text(name).to_owned(), type_name);
                }
            }
        }
    }
    if let Some(ty) = node.child_by_field_name("type") {
        let name = type_name(ctx, ty);
        emit_ref(ctx, ty, &name, None, None, "type", parent.as_deref());
    }
    if let Some(body) = body {
        walk(
            ctx,
            body,
            scope,
            parent.as_deref(),
            true,
            &mut vars,
            depth + 1,
        );
    }
}

fn receiver_type(
    ctx: &ExtractCtx<'_>,
    node: Node<'_>,
    vars: &BTreeMap<String, String>,
) -> Option<String> {
    if let Some(ty) = vars.get(ctx.text(node).trim()) {
        return Some(ty.clone());
    }
    if matches!(
        node.kind(),
        "parenthesized_expression" | "pointer_expression"
    ) {
        let mut cursor = node.walk();
        return node
            .named_children(&mut cursor)
            .find_map(|child| receiver_type(ctx, child, vars));
    }
    None
}

fn walk(
    ctx: &mut ExtractCtx<'_>,
    node: Node<'_>,
    scope: &str,
    owner: Option<&str>,
    in_function: bool,
    vars: &mut BTreeMap<String, String>,
    depth: usize,
) {
    if depth >= MAX_WALK_DEPTH {
        return;
    }
    match node.kind() {
        "preproc_def" | "preproc_function_def" => {
            if let Some(name) = node.child_by_field_name("name") {
                ctx.push_decl(
                    "macro",
                    ctx.text(name),
                    None,
                    start_line(node),
                    end_line(node).saturating_sub(u32::from(node.end_position().column == 0)),
                    None,
                    Vec::new(),
                    header_without_comments(node, node.end_byte(), ctx.source),
                    String::new(),
                    ast_body_fingerprint(node, ctx.source),
                );
            }
            return;
        }
        "preproc_include" => {
            if let Some(path) = node.child_by_field_name("path") {
                let raw = ctx.text(path);
                if raw.starts_with('"') || raw.starts_with('<') {
                    ctx.push_import(AstImport {
                        path: raw.trim_matches(['"', '<', '>']).to_owned(),
                        kind: "include".to_owned(),
                        line: start_line(node),
                        evidence: clip_str(ctx.text(node), 160),
                        ..AstImport::default()
                    });
                }
            }
            return;
        }
        "namespace_definition" => {
            let name = node
                .child_by_field_name("name")
                .map(|n| qualify(scope, ctx.text(n)))
                .unwrap_or_else(|| scope.to_owned());
            if let Some(body) = node.child_by_field_name("body") {
                walk(ctx, body, &name, None, false, vars, depth + 1);
            }
            return;
        }
        "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier" => {
            if let (Some(name), Some(body)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("body"),
            ) {
                let qualified = qualify(owner.unwrap_or(scope), &type_name(ctx, name));
                let kind = node.kind().trim_end_matches("_specifier");
                let sig = header_without_comments(node, body.start_byte(), ctx.source);
                ctx.push_decl(
                    kind,
                    &qualified,
                    None,
                    start_line(node),
                    end_line(node),
                    None,
                    Vec::new(),
                    sig.clone(),
                    sig,
                    String::new(),
                );
                if let Some(bases) = child_by_kind(node, "base_class_clause") {
                    let mut cursor = bases.walk();
                    for base in bases.named_children(&mut cursor).filter(|n| {
                        matches!(
                            n.kind(),
                            "type_identifier" | "qualified_identifier" | "template_type"
                        )
                    }) {
                        let parent = type_name(ctx, base);
                        ctx.push_inheritance(
                            &qualified,
                            &parent,
                            "extends",
                            start_line(base),
                            ctx.text(base),
                        );
                    }
                }
                walk(
                    ctx,
                    body,
                    scope,
                    Some(&qualified),
                    false,
                    &mut BTreeMap::new(),
                    depth + 1,
                );
            }
            return;
        }
        "function_definition" => {
            if let Some(decl) = node.child_by_field_name("declarator") {
                emit_function(ctx, node, decl, scope, owner, depth);
            }
            return;
        }
        "declaration" | "field_declaration" | "type_definition" => {
            let ty = node.child_by_field_name("type");
            let ty_name = ty.map(|n| type_name(ctx, n));
            if let (Some(ty), Some(name)) = (ty, ty_name.as_deref()) {
                if ty.child_by_field_name("body").is_some() {
                    walk(ctx, ty, scope, owner, in_function, vars, depth + 1);
                } else {
                    emit_ref(ctx, ty, name, None, None, "type", owner);
                }
            }
            let mut cursor = node.walk();
            for decl in node.children_by_field_name("declarator", &mut cursor) {
                if !in_function && function_declarator(decl).is_some() {
                    emit_function(ctx, node, decl, scope, owner, depth);
                    continue;
                }
                if let Some(name) = declarator_name(decl) {
                    let name = ctx.text(name).to_owned();
                    if in_function {
                        if let Some(ty) = ty_name.as_deref() {
                            vars.insert(name, ty.to_owned());
                        }
                    } else if let Some(owner) = owner {
                        let sig = header_without_comments(node, node.end_byte(), ctx.source);
                        ctx.push_decl(
                            "field",
                            &name,
                            Some(owner.to_owned()),
                            start_line(node),
                            end_line(node),
                            None,
                            Vec::new(),
                            sig.clone(),
                            sig,
                            String::new(),
                        );
                    }
                }
                if let Some(value) = decl.child_by_field_name("value") {
                    walk(ctx, value, scope, owner, in_function, vars, depth + 1);
                }
            }
            return;
        }
        "compound_statement" => {
            let mut scoped = vars.clone();
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                walk(
                    ctx,
                    child,
                    scope,
                    owner,
                    in_function,
                    &mut scoped,
                    depth + 1,
                );
            }
            return;
        }
        "call_expression" => {
            if let Some(function) = node.child_by_field_name("function") {
                match function.kind() {
                    "field_expression" => {
                        if let (Some(arg), Some(field)) = (
                            function.child_by_field_name("argument"),
                            function.child_by_field_name("field"),
                        ) {
                            if let Some(ty) = receiver_type(ctx, arg, vars) {
                                emit_ref(
                                    ctx,
                                    node,
                                    &ty,
                                    Some(ctx.text(field)),
                                    Some("method"),
                                    "call",
                                    owner,
                                );
                            }
                        }
                    }
                    "qualified_identifier" => {
                        if let Some((qualifier, member)) = ctx.text(function).rsplit_once("::") {
                            emit_ref(
                                ctx,
                                node,
                                qualifier,
                                Some(member),
                                Some("method"),
                                "call",
                                owner,
                            );
                        }
                    }
                    "identifier" | "field_identifier" => {
                        let name = ctx.text(function);
                        if !vars.contains_key(name) {
                            // The resolver first tries an implicit member in the current class/namespace.
                            emit_ref(
                                ctx,
                                node,
                                name,
                                None,
                                Some("function"),
                                "call",
                                owner.or_else(|| (!scope.is_empty()).then_some(scope)),
                            );
                        }
                    }
                    _ => {}
                }
                if function.kind() == "field_expression" {
                    if let Some(arg) = function.child_by_field_name("argument") {
                        walk(ctx, arg, scope, owner, in_function, vars, depth + 1);
                    }
                }
            }
            if let Some(args) = node.child_by_field_name("arguments") {
                walk(ctx, args, scope, owner, in_function, vars, depth + 1);
            }
            return;
        }
        "field_expression" => {
            if let (Some(arg), Some(field)) = (
                node.child_by_field_name("argument"),
                node.child_by_field_name("field"),
            ) {
                if let Some(ty) = receiver_type(ctx, arg, vars) {
                    let write = node.parent().is_some_and(|p| {
                        p.kind() == "assignment_expression"
                            && p.child_by_field_name("left") == Some(node)
                    });
                    emit_ref(
                        ctx,
                        node,
                        &ty,
                        Some(ctx.text(field)),
                        Some("field"),
                        if write { "write" } else { "read" },
                        owner,
                    );
                }
            }
        }
        "new_expression" => {
            if let Some(ty) = node.child_by_field_name("type") {
                let ty = type_name(ctx, ty);
                let name = ty.rsplit("::").next().unwrap_or(&ty);
                emit_ref(ctx, node, &ty, Some(name), Some("method"), "call", owner);
            }
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        walk(ctx, child, scope, owner, in_function, vars, depth + 1);
    }
}
