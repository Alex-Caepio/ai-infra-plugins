//! SQL schema and statement anchors used by cross-language database links.
use super::*;

fn object_name(ctx: &ExtractCtx<'_>, object: Node<'_>) -> Option<String> {
    let mut parts = Vec::new();
    for field in ["database", "schema", "name"] {
        if let Some(node) = object.child_by_field_name(field) {
            let value = ctx.text(node).trim().trim_matches(['"', '`', '[', ']']);
            if !value.is_empty() {
                parts.push(value.to_owned());
            }
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("."))
}

pub(super) fn extract_sql(ctx: &mut ExtractCtx<'_>, root: Node<'_>) {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "create_table" | "create_view" | "create_materialized_view" => {
                if let Some(object) = child_by_kind(node, "object_reference") {
                    if let Some(name) = object_name(ctx, object) {
                        let kind = if node.kind() == "create_table" {
                            "table"
                        } else {
                            "view"
                        };
                        let signature = format!("CREATE {} {name}", kind.to_ascii_uppercase());
                        ctx.push_decl(
                            kind,
                            &name,
                            None,
                            start_line(node),
                            end_line(node),
                            None,
                            Vec::new(),
                            signature.clone(),
                            signature,
                            ast_body_fingerprint(node, ctx.source),
                        );
                        ctx.push_semantic(
                            "defines_table",
                            format!("table:{name}"),
                            Some(name),
                            start_line(object),
                            ctx.text(node),
                        );
                    }
                }
            }
            "statement" => {
                // The grammar separates complete statements, so the SQL lexer can
                // attribute nested SELECT/UPDATE/DDL facts to the correct statement.
                let text = ctx.text(node);
                emit_sql_table_edges(ctx, text, None, start_line(node));
            }
            _ => {}
        }
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
    }
}
