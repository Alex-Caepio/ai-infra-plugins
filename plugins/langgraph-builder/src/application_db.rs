//! Local owner-only PostgreSQL control operations for revision-pinned runs.
use crate::{Result, application, application_run, error, invalid, lab, project};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

pub(crate) fn database_url(workspace: &Path) -> Result<String> {
    if let Some(url) = env::var("AI_INFRA_APPLICATION_DATABASE_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            env::var("AGENT_DATABASE_URL")
                .ok()
                .filter(|s| !s.is_empty())
        })
    {
        if url.len() > 8192 {
            return Err(invalid("Invalid PostgreSQL connection"));
        }
        return Ok(url);
    }
    let managed = crate::local_postgres::ensure(workspace)?;
    managed["url"].as_str().map(str::to_owned).ok_or_else(|| {
        error(
            "APPLICATION_DATABASE",
            "Local PostgreSQL connection unavailable",
        )
    })
}

fn run_id(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 100
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    })
}

pub fn cli(args: Vec<String>) -> Result<Value> {
    let [flag, path] = args.as_slice() else {
        return Err(invalid("application-db --project WORKSPACE"));
    };
    if flag != "--project" {
        return Err(invalid("application-db --project WORKSPACE"));
    }
    let workspace = project::root(Some(&json!(path)), None)?;
    let (mut req, _) = lab::request(false)?;
    let action = req["action"]
        .as_str()
        .ok_or_else(|| invalid("Expected database action"))?;
    let allowed: &[&str] = match action {
        "recoverable" => &["action"],
        "list" => &["action", "project"],
        "submit" => &["action", "project", "request"],
        "fork" => &[
            "action",
            "project",
            "run_id",
            "child_id",
            "scope",
            "checkpoint_id",
            "patch",
            "revision",
            "mode",
            "trusted",
            "confirmed",
        ],
        "events" | "watch" => &["action", "project", "run_id", "after"],
        "pause" => &["action", "project", "run_id"],
        "resume" => &["action", "project", "run_id", "interrupt_id", "value"],
        "block" => &["action", "project", "run_id", "reason"],
        _ => return Err(invalid("Unknown application database action")),
    };
    if !req
        .as_object()
        .is_some_and(|obj| obj.keys().all(|k| allowed.contains(&k.as_str())))
    {
        return Err(invalid("Unexpected database action field"));
    }
    if action != "recoverable" {
        let root = if action == "block" {
            // A recorded project may have been removed or renamed. Blocking
            // changes only its existing ledger row, never opens that path.
            let path = Path::new(
                req["project"]
                    .as_str()
                    .ok_or_else(|| invalid("Expected application path"))?,
            );
            if !path.is_absolute()
                || path
                    .components()
                    .any(|part| matches!(part, std::path::Component::ParentDir))
            {
                return Err(invalid("Invalid recorded application path"));
            }
            path.to_path_buf()
        } else {
            project::root(req.get("project"), None)?
        };
        if !root.starts_with(&workspace) {
            return Err(invalid("Application is outside workspace"));
        }
        if action == "submit" {
            let options = req["request"]
                .as_object()
                .ok_or_else(|| invalid("Expected run request"))?;
            if options.contains_key("api_key")
                || options.contains_key("database_url")
                || options.contains_key("fork")
                || !options
                    .get("graph_id")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty() && s.len() <= 1024)
            {
                return Err(invalid("Do not store credentials in run options"));
            }
            let mut validated = req["request"].clone();
            let fields = validated.as_object_mut().unwrap();
            let mode = fields.remove("mode").unwrap_or(Value::Null);
            fields.remove("graph_id");
            if mode != "lab" && mode != "deepseek" {
                return Err(invalid("Unknown execution mode"));
            }
            if mode == "deepseek" {
                fields.insert(
                    "api_key".into(),
                    json!("provided-at-execution-not-persisted"),
                );
            }
            application_run::validate(&validated, mode == "deepseek")?;
            application::execution_snapshot(&root, validated["revision"].as_str().unwrap())?;
        } else if action != "list" && !run_id(&req["run_id"]) {
            return Err(invalid("Invalid run ID"));
        }
        if action == "fork" {
            let fork = json!({"parent_id": req["run_id"], "checkpoint_id": req["checkpoint_id"], "patch": req["patch"], "scope":req.get("scope").cloned().unwrap_or(json!([]))});
            application_run::validate_fork(&fork, &req["child_id"])?;
            if req["trusted"] != true
                || !matches!(req["mode"].as_str(), Some("lab" | "deepseek"))
                || (req["mode"] == "deepseek" && req["confirmed"] != true)
                || (req["mode"] == "lab" && req.get("confirmed").is_some())
            {
                return Err(invalid("Confirm the branch profile and source"));
            }
            application::execution_snapshot(
                &root,
                req["revision"]
                    .as_str()
                    .ok_or_else(|| invalid("Invalid source revision"))?,
            )?;
        }
        if matches!(action, "events" | "watch")
            && req
                .get("after")
                .is_some_and(|v| !v.as_u64().is_some_and(|n| n <= i64::MAX as u64))
        {
            return Err(invalid("Invalid history cursor"));
        }
        if action == "resume"
            && req
                .get("interrupt_id")
                .is_some_and(|v| !v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 256))
        {
            return Err(invalid("Invalid interrupt ID"));
        }
        if action == "block"
            && !matches!(
                req["reason"].as_str(),
                Some(
                    "StaleApplication"
                        | "ApplicationPython"
                        | "CredentialUnavailable"
                        | "ApplicationUnavailable"
                        | "ApplicationRuntime"
                )
            )
        {
            return Err(invalid("Invalid reason"));
        }
        req["project"] = json!(root);
    }
    req["workspace"] = json!(workspace);
    req["database_url"] = json!(database_url(&workspace)?);
    run_control(&workspace, &req)
}

fn run_control(workspace: &Path, req: &Value) -> Result<Value> {
    let python = lab::interpreter(workspace)
        .ok_or_else(|| error("LAB_PYTHON", "Install the LangGraph Lab Python environment"))?;
    let stage = tempfile::tempdir()?;
    let runner = stage.path().join("application_db.py");
    fs::write(&runner, include_str!("../lab/application_db.py"))?;
    // Forward flushed NDJSON pages immediately, without buffering a complete
    // subscription in memory or printing another JSON value on completion.
    let watch = req["action"] == "watch";
    let mut child = Command::new(python)
        .args(["-I", "-B"])
        .arg(runner)
        .current_dir(stage.path())
        .env_clear()
        .env("LANG", "C.UTF-8")
        .stdin(Stdio::piped())
        .stdout(if watch {
            Stdio::inherit()
        } else {
            Stdio::piped()
        })
        .stderr(Stdio::null())
        .spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(req.to_string().as_bytes())?;
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(error(
            "APPLICATION_DATABASE",
            "PostgreSQL operation failed. Check dependencies, connection and run state.",
        ));
    }
    if watch {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| error("APPLICATION_DATABASE", "Invalid PostgreSQL response"))
}
