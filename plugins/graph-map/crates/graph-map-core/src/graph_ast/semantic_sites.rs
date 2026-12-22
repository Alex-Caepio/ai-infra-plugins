//! Tree-sitter call-site anchors for the language-server clients.
use super::*;

fn first_named(node: Node<'_>) -> Option<Node<'_>> {
    node.named_child(0)
}
fn last_named(node: Node<'_>) -> Option<Node<'_>> {
    node.named_child(node.named_child_count().checked_sub(1)?)
}

/// The exact name in a member selection, generic function, qualified type, etc.
fn leaf(mut node: Node<'_>) -> Node<'_> {
    loop {
        let next = match node.kind() {
            "field_expression" | "selector_expression" | "field_access" => {
                node.child_by_field_name("field")
            }
            "attribute" => node.child_by_field_name("attribute"),
            "member_expression" => node.child_by_field_name("property"),
            "member_access_expression"
            | "member_binding_expression"
            | "nullsafe_member_access_expression"
            | "scoped_identifier"
            | "template_function"
            | "template_method" => node.child_by_field_name("name"),
            "qualified_identifier"
            | "qualified_name"
            | "relative_name"
            | "scoped_type_identifier"
            | "stable_type_identifier"
            | "stable_identifier" => node
                .child_by_field_name("name")
                .or_else(|| last_named(node)),
            "generic_function" | "generic_type" => node
                .child_by_field_name("function")
                .or_else(|| node.child_by_field_name("type"))
                .or_else(|| first_named(node)),
            "generic_name" | "applied_constructor_type" => first_named(node),
            "navigation_expression" => node
                .child_by_field_name("suffix")
                .or_else(|| last_named(node)),
            "navigation_suffix" => node
                .child_by_field_name("suffix")
                .or_else(|| last_named(node)),
            "conditional_access_expression" => last_named(node),
            "user_type" => {
                let mut cursor = node.walk();
                node.named_children(&mut cursor)
                    .filter(|child| {
                        matches!(
                            child.kind(),
                            "identifier" | "type_identifier" | "qualified_identifier"
                        )
                    })
                    .last()
            }
            _ => None,
        };
        let Some(next) = next else { return node };
        node = next;
    }
}

fn callee(grammar: AstGrammar, node: Node<'_>) -> Option<Node<'_>> {
    match node.kind() {
        "call_expression" | "function_call_expression" | "invocation_expression" => {
            node.child_by_field_name("function").or_else(|| {
                matches!(grammar, AstGrammar::Kotlin | AstGrammar::Swift)
                    .then(|| first_named(node))
                    .flatten()
            })
        }
        "call" if grammar == AstGrammar::Ruby => node.child_by_field_name("method"),
        "call" => node.child_by_field_name("function"),
        "member_call_expression"
        | "nullsafe_member_call_expression"
        | "scoped_call_expression"
        | "method_invocation" => node.child_by_field_name("name"),
        "macro_invocation" => node.child_by_field_name("macro"),
        "new_expression" => node
            .child_by_field_name("constructor")
            .or_else(|| node.child_by_field_name("type")),
        "object_creation_expression" => node.child_by_field_name("type").or_else(|| {
            first_named(node)
                .filter(|child| !matches!(child.kind(), "anonymous_class" | "arguments"))
        }),
        "explicit_constructor_invocation" => node.child_by_field_name("constructor"),
        "constructor_invocation" | "instance_expression" => first_named(node),
        "constructor_expression" => node.child_by_field_name("constructed_type"),
        "infix_expression" => node
            .child_by_field_name("operator")
            .or_else(|| node.child_by_field_name("op"))
            .or_else(|| {
                (grammar == AstGrammar::Kotlin)
                    .then(|| node.named_child(1))
                    .flatten()
            }),
        // Ruby's bare, argument-less calls are represented as identifiers. The LSP
        // determines whether the candidate is a local variable or a method.
        "identifier"
            if grammar == AstGrammar::Ruby
                && node.parent().is_some_and(|parent| {
                    matches!(
                        parent.kind(),
                        "body_statement" | "program" | "return" | "argument_list"
                    )
                }) =>
        {
            Some(node)
        }
        _ => None,
    }
}

pub(crate) fn semantic_sites(rel: &str, source: &str) -> Vec<SemanticSite> {
    let Some(grammar) = AstGrammar::from_rel_path(rel) else {
        return Vec::new();
    };
    let Some(tree) = parse_tree_with_grammar(grammar, source) else {
        return Vec::new();
    };
    let mut result = Vec::new();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if let Some(callee) = callee(grammar, node) {
            let token = leaf(callee);
            let start = token.start_position();
            if let Some(prefix) =
                source.get(token.start_byte().saturating_sub(start.column)..token.start_byte())
            {
                let text = node_text(token, source);
                if !text.is_empty() && text.len() <= 128 && !text.contains([' ', '\n', '(']) {
                    result.push(SemanticSite {
                        line: start.row as u32 + 1,
                        column: prefix.encode_utf16().count() as u32,
                        token: text.to_owned(),
                    });
                }
            }
        }
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
    }
    result.sort_by_key(|site| (site.line, site.column));
    result.dedup();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn anchors_callee_names_in_every_supported_language() {
        for (path, source, expected) in [
            (
                "a.php",
                "<?php $e->run(); Engine::run(); new Engine();",
                vec!["run", "run", "Engine"],
            ),
            ("a.blade.php", "<?php $e->run(); ?>", vec!["run"]),
            ("a.ts", "e.run(); new Engine();", vec!["run", "Engine"]),
            ("a.tsx", "const x = <div>{e.run()}</div>;", vec!["run"]),
            ("a.js", "e.run(); new Engine();", vec!["run", "Engine"]),
            ("a.py", "e.run()\nEngine()", vec!["run", "Engine"]),
            (
                "A.java",
                "class A { void f(Engine e) { e.run(); new Engine(); } }",
                vec!["run", "Engine"],
            ),
            (
                "A.cs",
                "class A { void F(Engine e) { e.Run(); new Engine(); } }",
                vec!["Run", "Engine"],
            ),
            ("a.rb", "e.run!\nEngine.new", vec!["run!", "new"]),
            (
                "a.kt",
                "fun f(e: Engine) { e.run(); Engine() }",
                vec!["run", "Engine"],
            ),
            (
                "a.swift",
                "func f(_ e: Engine) { e.run(); Engine() }",
                vec!["run", "Engine"],
            ),
            (
                "A.scala",
                "object A { def f(e: Engine) = { e.run(); new Engine() } }",
                vec!["run", "Engine"],
            ),
            (
                "a.rs",
                "fn f(e: Engine) { e.run(); invoke!(); }",
                vec!["run", "invoke"],
            ),
            (
                "a.go",
                "package a\nfunc f(e Engine) { e.Run() }",
                vec!["Run"],
            ),
            ("a.c", "int f(void) { return run(); }", vec!["run"]),
            ("a.cpp", "void f(Engine& e) { e.run(); }", vec!["run"]),
        ] {
            let sites = semantic_sites(path, source);
            let names: Vec<_> = sites.iter().map(|site| site.token.as_str()).collect();
            assert_eq!(names, expected, "{path}: {sites:?}");
            for site in sites {
                let line = source.lines().nth(site.line as usize - 1).unwrap();
                let suffix: String = line.chars().skip(site.column as usize).collect();
                assert!(suffix.starts_with(&site.token), "{path}: {site:?}");
            }
        }
    }
}
