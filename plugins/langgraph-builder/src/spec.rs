use crate::{Error, Result, error};
use serde_json::{Value, json};
use std::sync::LazyLock;

pub static SCHEMA: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../agent.schema.json")).unwrap());

fn problem(field: &str, message: impl Into<String>) -> Error {
    let mut issue = error("SPEC_INVALID", message);
    let escaped = field.replace('~', "~0").replace('/', "~1");
    issue.0["pointer"] = json!(format!("/{escaped}"));
    issue
}

// This value becomes one path component and the only template substitution.
pub fn name(raw: Option<&Value>) -> Result<&str> {
    let name = raw.and_then(Value::as_str).unwrap_or_default();
    if name.len() > 64
        || !name.starts_with(|c: char| c.is_ascii_lowercase())
        || name.split('-').any(|part| {
            part.is_empty()
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    {
        return Err(problem(
            "name",
            "Expected a lowercase kebab-case name, at most 64 characters",
        ));
    }
    Ok(name)
}

pub fn validate(spec: &Value) -> Result<()> {
    if spec.get("flow_version").is_some() {
        return crate::flow::validate(spec);
    }
    let obj = spec
        .as_object()
        .ok_or_else(|| error("SPEC_INVALID", "Expected an object"))?;
    let fields = SCHEMA["properties"].as_object().unwrap();
    for key in obj.keys() {
        if !fields.contains_key(key) {
            return Err(problem(key, "Unknown field"));
        }
    }
    for (field, rule) in fields {
        let v = obj
            .get(field)
            .ok_or_else(|| problem(field, "Required field"))?;
        match field.as_str() {
            "name" => {
                name(Some(v))?;
            }
            "goal" => {
                if !v
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty() && s.chars().count() <= 1000)
                {
                    return Err(problem(
                        field,
                        "Expected 1–1000 characters with a non-whitespace character",
                    ));
                }
            }
            "spec_version" if v != &rule["const"] => {
                return Err(problem(field, "Unsupported spec version"));
            }
            "spec_version" => (),
            _ if let Some(options) = rule["enum"].as_array() => {
                if !options.contains(v) {
                    return Err(problem(field, format!("Expected one of {}", rule["enum"])));
                }
            }
            _ => {
                let min = rule["minimum"].as_u64().unwrap();
                let max = rule["maximum"].as_u64().unwrap();
                if !v.as_u64().is_some_and(|n| (min..=max).contains(&n)) {
                    return Err(problem(field, format!("Expected integer in {min}..={max}")));
                }
            }
        }
    }
    Ok(())
}
