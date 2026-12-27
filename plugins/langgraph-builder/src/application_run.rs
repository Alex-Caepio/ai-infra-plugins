//! Execute a reviewed native Python application snapshot in an explicit profile.
use crate::{Result, application, error, invalid, lab, project};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const EVENTS: &[&str] = &[
    "run_start",
    "runtime_graph",
    "state",
    "node_update",
    "interrupt",
    "step_start",
    "step_end",
    "attempt_start",
    "checkpoint",
];

fn identifier(value: &str) -> bool {
    let mut chars = value.chars();
    chars.next().is_some_and(|c| c == '_' || c.is_alphabetic())
        && chars.all(|c| c == '_' || c.is_alphanumeric())
}

pub(crate) fn validate_fork(fork: &Value, child: &Value) -> Result<()> {
    // Validate before the patch enters the job ledger. Worker-side State
    // validation runs only after a background job has been claimed.
    fn public(value: &Value) -> bool {
        match value {
            Value::Object(map) => map.iter().all(|(k, v)| {
                let name = k.to_ascii_lowercase().replace('-', "_");
                !matches!(
                    name.as_str(),
                    "api_key"
                        | "apikey"
                        | "authorization"
                        | "password"
                        | "secret"
                        | "access_token"
                        | "refresh_token"
                        | "private_key"
                        | "database_url"
                        | "reasoning_content"
                        | "reasoning"
                        | "thinking"
                ) && !name.ends_with("_api_key")
                    && !name.ends_with("_password")
                    && !name.ends_with("_secret")
                    && public(v)
            }),
            Value::Array(values) => values.iter().all(public),
            Value::String(s) => {
                !s.contains("postgresql://")
                    && !s.contains("postgres://")
                    && !s.split("sk-").skip(1).any(|s| {
                        s.bytes()
                            .take_while(|c| c.is_ascii_alphanumeric() || b"-_".contains(c))
                            .count()
                            >= 16
                    })
            }
            _ => true,
        }
    }
    let id = |v: &Value| {
        v.as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
    };
    if !fork.as_object().is_some_and(|f| {
        f.keys().all(|k| {
            matches!(
                k.as_str(),
                "parent_id" | "checkpoint_id" | "scope" | "patch"
            )
        })
    }) || fork.get("scope").is_some_and(|v| {
        !v.as_array().is_some_and(|a| {
            a.len() <= 32
                && a.iter().all(|s| {
                    s.as_str()
                        .is_some_and(|v| !v.is_empty() && v.len() <= 1024 && !v.contains('|'))
                })
        })
    }) || !id(child)
        || !id(&fork["parent_id"])
        || fork["parent_id"] == *child
        || !id(&fork["checkpoint_id"])
        || !fork["patch"]
            .as_object()
            .is_some_and(|patch| patch.len() <= 160)
        || fork["patch"].to_string().len() > 256 * 1024
        || !public(&fork["patch"])
    {
        return Err(invalid("Invalid application fork"));
    }
    Ok(())
}

pub(crate) fn validate(req: &Value, deepseek: bool) -> Result<()> {
    let fields = req
        .as_object()
        .ok_or_else(|| invalid("Expected an application run request"))?;
    let permitted = [
        "revision",
        "entry",
        "factory",
        "factory_args",
        "factory_kwargs",
        "input_kind",
        "input",
        "environment",
        "model",
        "api_key",
        "trusted",
        "confirmed",
        "run_id",
        "fork",
    ];
    if let Some(fork) = req.get("fork") {
        validate_fork(fork, &req["run_id"])?;
    }
    if fields.keys().any(|k| !permitted.contains(&k.as_str()))
        || req["trusted"] != true
        || !req["revision"]
            .as_str()
            .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        || !req["entry"].as_str().is_some_and(|s| {
            s.len() <= 256
                && s.split_once(':')
                    .is_some_and(|(m, n)| m.split('.').all(identifier) && identifier(n))
        })
        || !req["factory"].is_boolean()
        || !req["factory_args"]
            .as_array()
            .is_some_and(|a| a.len() <= 32)
        || !req["factory_kwargs"]
            .as_object()
            .is_some_and(|a| a.len() <= 32 && a.keys().all(|k| identifier(k)))
        || !matches!(req["environment"].as_str(), Some("lab" | "venv"))
        || !matches!(req["input_kind"].as_str(), Some("text" | "json"))
        || !req["run_id"].as_str().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= 100
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        || (req["input_kind"] == "text"
            && !req["input"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty() && s.len() <= 65536))
        || req["input"].to_string().len() > 256 * 1024
        || (req["factory"] == false
            && (!req["factory_args"].as_array().unwrap().is_empty()
                || !req["factory_kwargs"].as_object().unwrap().is_empty()))
    {
        return Err(invalid(
            "Invalid application run parameters or unreviewed code",
        ));
    }
    if deepseek {
        let api_key = req["api_key"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or_else(|| invalid("DeepSeek credential required"))?;
        if req["confirmed"] != true
            || !matches!(
                req["model"].as_str(),
                Some("deepseek-flash" | "deepseek-v4-pro")
            )
        {
            return Err(invalid("Confirm the selected DeepSeek model and paid run"));
        }
        let mut public = req.clone();
        public.as_object_mut().unwrap().remove("api_key");
        if lab::contains_key(&public, api_key) {
            return Err(invalid("Remove the credential from the application input"));
        }
    } else if req.get("api_key").is_some()
        || req.get("model").is_some()
        || req.get("confirmed").is_some()
    {
        return Err(invalid("Lab does not accept live credentials"));
    }
    Ok(())
}

fn python(root: &Path, environment: &str) -> Result<PathBuf> {
    if environment == "venv" {
        let selected = root.join(".venv/bin/python");
        if selected.is_file() {
            return Ok(selected);
        }
        return Err(error(
            "APPLICATION_PYTHON",
            "The project has no .venv/bin/python",
        ));
    }
    lab::interpreter(root)
        .ok_or_else(|| error("LAB_PYTHON", "Install the LangGraph Lab Python environment"))
}

fn namespace() -> bool {
    // Network-only namespace. The interpreter retains the user's filesystem
    // privileges, so the trusted-code confirmation still applies.
    Command::new("/usr/bin/unshare")
        .args([
            "--user",
            "--map-current-user",
            "--net",
            "--",
            "/usr/bin/true",
        ])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

pub fn live(args: Vec<String>, deepseek: bool) -> Result<Value> {
    execute(args, Some(deepseek))
}

pub fn durable(args: Vec<String>) -> Result<Value> {
    execute(args, None)
}

fn execute(args: Vec<String>, profile: Option<bool>) -> Result<Value> {
    let (path, cancel) = match args.as_slice() {
        [flag, path] if flag == "--project" => (path, false),
        [flag, path, option] if flag == "--project" && option == "--cancel-stdin" => (path, true),
        _ => {
            return Err(invalid(
                "application-lab-live / application-live --project DIR [--cancel-stdin]",
            ));
        }
    };
    let root = project::root(Some(&json!(path)), None)?;
    let (mut req, _) = lab::request(cancel)?;
    let durable = if profile.is_none() {
        let fields = req
            .as_object_mut()
            .ok_or_else(|| invalid("Expected durable run request"))?;
        let workspace = project::root(fields.remove("workspace").as_ref(), None)?;
        if !root.starts_with(&workspace) {
            return Err(invalid("Application is outside workspace"));
        }
        let mode = fields.remove("mode").unwrap_or(Value::Null);
        let graph_id = fields.remove("graph_id").unwrap_or(Value::Null);
        if !matches!(mode.as_str(), Some("lab" | "deepseek")) || !graph_id.is_string() {
            return Err(invalid("Invalid durable run"));
        }
        let mut public = req.clone();
        let options = public.as_object_mut().unwrap();
        options.remove("api_key");
        options.insert("mode".into(), mode.clone());
        options.insert("graph_id".into(), graph_id);
        Some(json!({"workspace":workspace,"project":root,"request":public}))
    } else {
        None
    };
    let deepseek =
        profile.unwrap_or_else(|| durable.as_ref().unwrap()["request"]["mode"] == "deepseek");
    validate(&req, deepseek)?;
    let stage = application::execution_snapshot(&root, req["revision"].as_str().unwrap())?;
    let source = stage.path().join("source");
    let home = stage.path().join("home");
    fs::create_dir(&home)?;
    // The pinned source tree does not include credentials. Ensure this
    // particular provider key isn't present in any staged file.
    if let Some(key) = req["api_key"].as_str() {
        fn contains(dir: &Path, key: &str) -> std::io::Result<bool> {
            for item in fs::read_dir(dir)? {
                let item = item?;
                if item.file_type()?.is_dir() {
                    if contains(&item.path(), key)? {
                        return Ok(true);
                    }
                } else if fs::read(item.path())?
                    .windows(key.len())
                    .any(|bytes| bytes == key.as_bytes())
                {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        if contains(&source, key)? {
            return Err(invalid("Remove the API key from the Python project"));
        }
    }
    let python = python(&root, req["environment"].as_str().unwrap())?;
    let isolated = durable.is_none() && !deepseek && namespace();
    req["mode"] = json!(if deepseek { "deepseek" } else { "lab" });
    req["isolation"] = json!(if deepseek {
        "trusted"
    } else if durable.is_some() {
        "postgres-lab"
    } else if isolated {
        "network-namespace"
    } else {
        "python-audit"
    });
    if let Some(mut info) = durable {
        let database_workspace = Path::new(
            info["workspace"]
                .as_str()
                .ok_or_else(|| invalid("Expected workspace path"))?,
        );
        info["database_url"] = json!(crate::application_db::database_url(database_workspace)?);
        req["durable"] = info;
        fs::write(
            stage.path().join("application_db.py"),
            include_str!("../lab/application_db.py"),
        )?;
    } else if let Some(session) = std::env::var_os("AI_INFRA_APPLICATION_SESSION") {
        // The host creates this private temporary directory. Bind the store
        // to the project, profile, source and entry parameters, never the key.
        let session = PathBuf::from(session).canonicalize()?;
        if session.starts_with(&root) || !session.is_dir() {
            return Err(invalid("Expected a private Workbench session"));
        }
        let mut identity = req.clone();
        for field in ["api_key", "run_id", "fork", "isolation"] {
            identity.as_object_mut().unwrap().remove(field);
        }
        let name = crate::builder::digest(json!([root, identity]).to_string());
        req["session_store"] = json!(session.join(format!("{name}.sqlite")));
    } else if req.get("fork").is_some() {
        return Err(invalid("Missing Workbench checkpoint store"));
    }
    let runner = stage.path().join("application_runner.py");
    fs::write(&runner, include_str!("../lab/application_runner.py"))?;
    let mut command = if isolated {
        let mut cmd = Command::new("/usr/bin/unshare");
        cmd.args(["--user", "--map-current-user", "--net", "--"])
            .arg(&python);
        cmd
    } else {
        Command::new(&python)
    };
    command
        .args(["-I", "-B"])
        .arg(&runner)
        .arg(&source)
        .current_dir(&source)
        .env_clear()
        .env("LANG", "C.UTF-8")
        .env("HOME", &home)
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("TMPDIR", stage.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let (mut child, _knowledge) =
        crate::knowledge::launch(&mut command, &root, stage.path(), &mut req)?;
    let streamed = lab::stream_events(&mut child, &req, cancel, EVENTS);
    if streamed.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if streamed.is_err() || !status.success() {
        return Err(error(
            "APPLICATION_RUNTIME",
            "Application stopped or failed to start. Check the Python environment and code.",
        ));
    }
    Ok(Value::Null)
}
