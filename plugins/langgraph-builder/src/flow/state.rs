//! Static projection between custom flow fields and agent/state.py.
use super::{python::run_reader, validate_state_fields};
use crate::{Result, error};
use serde_json::{Value, json};
use std::fmt::Write as _;

const READER: &str = include_str!("state_ast.py");
const TEMPLATE: &str = include_str!("../../templates/flow/agent/state.py");

/// Fresh templates end inside State. Only validated type names, reducers and
/// Python identifiers can reach this path. Generation does not need Python.
pub fn generate(template: &str, spec: &Value) -> String {
    let mut code = template.to_owned();
    if let Some(fields) = spec["state_fields"].as_array() {
        for field in fields {
            let name = field["name"].as_str().unwrap();
            let kind = field["type"].as_str().unwrap();
            match field["reducer"].as_str().unwrap() {
                "replace" => writeln!(code, "    {name}: {kind}"),
                "add" => writeln!(code, "    {name}: Annotated[{kind}, add]"),
                "merge" => writeln!(code, "    {name}: Annotated[{kind}, or_]"),
                "add_messages" => writeln!(code, "    {name}: Annotated[{kind}, add_messages]"),
                _ => unreachable!("validated State reducer"),
            }
            .unwrap();
        }
    }
    code
}

pub fn read_with_extra(source: &Value, text: &str) -> Result<(Value, Value)> {
    if text == generate(TEMPLATE, source) {
        return Ok((source.clone(), json!([])));
    }
    let mut data = run_reader(READER, &json!({"code": text}))?;
    let mut draft = source.clone();
    if data["fields"].as_array().is_some_and(Vec::is_empty) {
        draft.as_object_mut().unwrap().remove("state_fields");
    } else {
        validate_state_fields(&data["fields"])?;
        draft["state_fields"] = data["fields"].take();
    }
    Ok((draft, data["extra"].take()))
}

pub fn read(source: &Value, text: &str) -> Result<Value> {
    Ok(read_with_extra(source, text)?.0)
}

pub fn agrees(spec: &Value, text: &str) -> Result<bool> {
    Ok(read(spec, text)?["state_fields"] == spec["state_fields"])
}

pub fn update(text: &str, spec: &Value) -> Result<String> {
    if text == generate(TEMPLATE, spec) {
        return Ok(text.to_owned());
    }
    let empty = json!([]);
    let desired = spec.get("state_fields").unwrap_or(&empty);
    let data = run_reader(READER, &json!({"code": text, "desired": desired}))?;
    if data["fields"] != *desired {
        return Err(error(
            "INVALID_GRAPH_CODE",
            "Проверьте объявления полей в agent/state.py.",
        ));
    }
    Ok(data["code"].as_str().unwrap().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example() -> Value {
        json!({"state_fields":[
            {"name":"score","type":"int","reducer":"add"},
            {"name":"items","type":"list[str]","reducer":"add"},
            {"name":"totals","type":"dict[str, float]","reducer":"merge"},
            {"name":"done","type":"bool","reducer":"replace"}
        ]})
    }

    #[test]
    fn template_and_static_rewriter_round_trip() {
        let spec = example();
        let text = generate(TEMPLATE, &spec);
        assert!(text.contains("    items: Annotated[list[str], add]\n"));
        assert!(text.contains("    totals: Annotated[dict[str, float], or_]\n"));
        assert!(text.contains("    done: bool\n"));
        assert_eq!(read(&json!({}), &text).unwrap(), spec);
        assert_eq!(update(TEMPLATE, &spec).unwrap(), text);
        assert_eq!(update(&text, &json!({})).unwrap(), TEMPLATE);
        assert_eq!(read(&spec, TEMPLATE).unwrap(), json!({}));
    }

    #[test]
    fn manual_imports_comments_and_python_only_fields_survive() {
        let imports = "import operator as op\nimport typing as t\nfrom operator import add as plus\nfrom typing import Annotated\n";
        let custom = r#"    score: t.Annotated[int, plus]  # Баллы
    items: t.Annotated[
        t.List[str],
        op.add,
    ]
    custom: t.Annotated[list[str], custom_reduce]
    context: dict[str, list[str]]
    totals: t.Annotated[dict[str,float], op.or_]
    done: bool  # Флаг

raise AssertionError("This file must never be imported")
"#;
        let text = format!("{imports}{TEMPLATE}{custom}").replace('\n', "\r\n");
        let (mut draft, extra) = read_with_extra(&json!({}), &text).unwrap();
        assert_eq!(draft, example());
        assert_eq!(extra, json!(["custom", "context"]));
        assert_eq!(update(&text, &draft).unwrap(), text);
        draft["state_fields"][0]["name"] = json!("points");
        draft["state_fields"][1]["type"] = json!("list[int]");
        draft["state_fields"][3]["type"] = json!("str");
        let patched = update(&text, &draft).unwrap();
        assert_eq!(
            patched,
            text.replace("score:", "points:")
                .replace("t.List[str]", "list[int]")
                .replace("done: bool", "done: str")
        );
        assert!(agrees(&draft, &patched).unwrap());
        draft["state_fields"][0]["name"] = json!("custom");
        assert!(update(&text, &draft).is_err());
    }

    #[test]
    fn preserve_local_functions_when_adding_import_to_legacy_state() {
        let old = TEMPLATE.replace("import add, or_", "import add");
        let text = format!("def or_(x, y): return x\n{old}    owned: Annotated[dict, or_]\n");
        let patched = update(&text, &example()).unwrap();
        assert!(patched.contains("from operator import or_ as _or_\n"));
        assert!(patched.contains("    owned: Annotated[dict, or_]\n"));
        assert!(patched.contains("    totals: Annotated[dict[str, float], _or_]\n"));
        let (draft, extra) = read_with_extra(&json!({}), &patched).unwrap();
        assert_eq!(draft, example());
        assert_eq!(extra, json!(["owned"]));
    }

    #[test]
    fn native_messages_preserve_aliases_and_upgrade_legacy_imports_on_demand() {
        let messages = json!({"state_fields":[
            {"name":"history","type":"list[AnyMessage]","reducer":"add_messages"},
            {"name":"inbox","type":"list","reducer":"add_messages"}
        ]});
        let canonical = generate(TEMPLATE, &messages);
        assert!(canonical.contains("    history: Annotated[list[AnyMessage], add_messages]\n"));
        assert!(canonical.contains("    inbox: Annotated[list, add_messages]\n"));
        assert_eq!(read(&json!({}), &canonical).unwrap(), messages);
        let legacy = TEMPLATE
            .replace("from langchain_core.messages import AnyMessage\n", "")
            .replace("from langgraph.graph.message import add_messages\n", "");
        assert!(
            !update(&legacy, &example())
                .unwrap()
                .contains("messages import")
        );
        let untyped = json!({"state_fields":[messages["state_fields"][1]]});
        let patched = update(&legacy, &untyped).unwrap();
        assert!(!patched.contains("AnyMessage"));
        let patched = update(&patched, &messages).unwrap();
        assert_eq!(patched.matches("import add_messages").count(), 1);
        assert_eq!(patched.matches("import AnyMessage").count(), 1);
        assert_eq!(read(&json!({}), &patched).unwrap(), messages);

        for (imports, kind, reducer) in [
            (
                "from langchain.messages import AnyMessage as Msg\nfrom langgraph.graph import add_messages as append",
                "Msg",
                "append",
            ),
            (
                "import langchain_core.messages as msg\nimport langgraph.graph.message as tools",
                "msg.AnyMessage",
                "tools.add_messages",
            ),
        ] {
            let manual = format!(
                "{imports}\n{legacy}    history: Annotated[list[{kind}], {reducer}]\n    inbox: Annotated[list, {reducer}]\n"
            );
            assert_eq!(read(&json!({}), &manual).unwrap(), messages);
            assert_eq!(
                update(&format!("{imports}\n{legacy}"), &messages).unwrap(),
                manual
            );
            let old = manual.replace(&format!("list[{kind}], {reducer}"), "list[str], add");
            assert_eq!(update(&old, &messages).unwrap(), manual);
        }
    }

    #[test]
    fn python_only_names_survive_and_annotation_names_do_not_bind_aliases() {
        let text =
            format!("{TEMPLATE}    token_count: int\n    _local: bool\n    metadata: dict\n");
        let desired = json!({"state_fields":[
            {"name":"AnyMessage","type":"str","reducer":"replace"},
            {"name":"add_messages","type":"str","reducer":"replace"},
            {"name":"Annotated","type":"int","reducer":"add"},
            {"name":"history","type":"list[AnyMessage]","reducer":"add_messages"}
        ]});
        let patched = update(&text, &desired).unwrap();
        assert!(patched.starts_with(&text));
        let (draft, extra) = read_with_extra(&json!({}), &patched).unwrap();
        assert_eq!(draft, desired);
        assert_eq!(extra, json!(["token_count", "_local", "metadata"]));
        assert_eq!(update(&patched, &json!({})).unwrap(), text);
    }

    #[test]
    fn unsafe_or_ambiguous_edits_do_not_discard_code() {
        for edit in [
            "    points: int\n    points: float\n",
            "    text: str\n",
            "    question: str\n",
            "    items: Annotated[dict, add]\n",
            "    names: Annotated[list[str], or_]\n",
            "    history: Annotated[list[str], add_messages]\n",
            "    history: Annotated[list[AnyMessage], add]\n",
            "    invalid: list[\n",
        ] {
            assert!(read(&json!({}), &format!("{TEMPLATE}{edit}")).is_err());
        }
        for edit in [
            TEMPLATE.replace("text: str", "text: int"),
            TEMPLATE.replace("trace: Annotated[list[dict], add]", "trace: list"),
            TEMPLATE.replace("    question: str\n", ""),
            TEMPLATE.replace("    status: str\n", ""),
            TEMPLATE.replace("    route: str\n", ""),
            TEMPLATE.replace("    visits: dict[str, int]\n", ""),
            TEMPLATE.replace("    branch_states: dict[str, dict]\n", ""),
            TEMPLATE.replace("Request(TypedDict)", "Request(dict)"),
        ] {
            assert!(read(&json!({}), &edit).is_err());
        }
        let commented =
            format!("{TEMPLATE}    score: Annotated[\n        float,  # important\n        add]\n");
        assert!(
            update(&commented, &example())
                .unwrap()
                .contains("int,  # important")
        );
        let mut edited = example();
        edited["state_fields"][0]["reducer"] = json!("replace");
        assert!(update(&commented, &edited).is_err());
        assert!(update(&commented, &json!({})).is_err());
    }
}
