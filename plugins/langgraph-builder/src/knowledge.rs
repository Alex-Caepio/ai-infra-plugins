//! Workspace-owned pgvector service. Application runs receive a private
//! read-only request channel, never the knowledge database connection string.
use crate::{Result, application_db, error, invalid, lab, project};
use rustix::io::{FdFlags, fcntl_setfd};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Write},
    net::Shutdown,
    os::{
        fd::{AsRawFd, OwnedFd},
        unix::net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
};

fn service(workspace: &Path, stage: &Path) -> Result<(Command, Value)> {
    let python = lab::interpreter(workspace)
        .ok_or_else(|| error("LAB_PYTHON", "Установите окружение LangGraph Lab."))?;
    let directory = env::var_os("AI_INFRA_KB_MODEL_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let data = env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .unwrap_or_else(|| {
                    PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".local/share")
                });
            data.join("ai-infra-langgraph/multilingual-e5-small")
        });
    if !directory.is_absolute() || directory.starts_with(workspace) {
        return Err(invalid(
            "Use a separate absolute directory for the E5 model",
        ));
    }
    let url = application_db::database_url(workspace)?;
    let dir = stage.join("knowledge");
    fs::create_dir(&dir)?;
    for (name, body) in [
        (
            "knowledge_base.py",
            include_str!("../lab/knowledge_base.py"),
        ),
        (
            "knowledge_service.py",
            include_str!("../lab/knowledge_service.py"),
        ),
        (
            "knowledge_embeddings.py",
            include_str!("../lab/knowledge_embeddings.py"),
        ),
        (
            "rag_runtime.py",
            include_str!("../templates/application/rag_runtime.py"),
        ),
    ] {
        fs::write(dir.join(name), body)?;
    }
    let mut command = Command::new(python);
    command
        .args(["-I", "-B"])
        .arg(dir.join("knowledge_service.py"))
        .current_dir(&dir)
        .env_clear()
        .env("LANG", "C.UTF-8")
        .env("HOME", &dir)
        .env("OMP_NUM_THREADS", "1")
        .env("TOKENIZERS_PARALLELISM", "false")
        .env("OPENBLAS_NUM_THREADS", "1")
        .stderr(Stdio::null());
    Ok((
        command,
        json!({"workspace":workspace,"url":url,"model_dir":directory}),
    ))
}

pub fn cli(args: Vec<String>) -> Result<Value> {
    let [flag, path] = args.as_slice() else {
        return Err(invalid("application-knowledge --project WORKSPACE"));
    };
    if flag != "--project" {
        return Err(invalid("Expected --project"));
    }
    let workspace = project::root(Some(&json!(path)), None)?;
    let (req, _) = lab::request(false)?;
    let fields: &[&str] = match req["action"].as_str() {
        Some("list") => &["action"],
        Some("stage") => &["action", "collection", "documents"],
        Some("contents" | "build") => &["action", "index_version"],
        Some("passages") => &["action", "index_version", "ids"],
        Some("search") => &["action", "index_version", "top_k", "threshold", "question"],
        _ => return Err(invalid("Unknown knowledge operation")),
    };
    if !req
        .as_object()
        .is_some_and(|obj| obj.len() == fields.len() && fields.iter().all(|f| obj.contains_key(*f)))
    {
        return Err(invalid("Unexpected knowledge parameters"));
    }
    let stage = tempfile::tempdir()?;
    let (mut command, mut config) = service(&workspace, stage.path())?;
    config["request"] = req;
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    writeln!(child.stdin.take().unwrap(), "{config}")?;
    let output = child.wait_with_output()?;
    let failed = || {
        error(
            "KNOWLEDGE_BASE",
            "Не удалось запустить базу знаний. Проверьте зависимости Lab.",
        )
    };
    if !output.status.success() || output.stdout.len() > 4 * 1024 * 1024 {
        return Err(failed());
    }
    let mut result: Value = serde_json::from_slice(&output.stdout).map_err(|_| failed())?;
    if let Some(message) = result["error"].as_str() {
        return Err(error("KNOWLEDGE_BASE", message));
    }
    Ok(result["data"].take())
}

fn uses_vectors(source: &Path) -> Result<bool> {
    for item in fs::read_dir(source)? {
        let entry = item?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            if uses_vectors(&path)? {
                return Ok(true);
            }
        } else if entry.file_type()?.is_file() && entry.file_name() == "builder_rag.py" {
            let code = fs::read_to_string(path)?;
            if code.contains("pgvector")
                && code.lines().any(|line| {
                    line.starts_with("DOCUMENTS")
                        && line
                            .split_once('=')
                            .is_some_and(|(_, v)| v.trim_start().starts_with(['{', '(']))
                })
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

pub(crate) struct Reader {
    wake: Arc<Mutex<Option<UnixStream>>>,
    start: Option<JoinHandle<Option<Child>>>,
}

impl Drop for Reader {
    fn drop(&mut self) {
        // Wake a pending reader even if the application inherited the FD
        // into another process. Keep the staging directory until it exits.
        if let Ok(mut wake) = self.wake.lock()
            && let Some(endpoint) = wake.take()
        {
            let _ = endpoint.shutdown(Shutdown::Read);
        }
        if let Some(mut worker) = self.start.take().and_then(|job| job.join().ok().flatten()) {
            let _ = worker.kill();
            let _ = worker.wait();
        }
    }
}

pub(crate) fn launch(
    command: &mut Command,
    root: &Path,
    stage: &Path,
    req: &mut Value,
) -> Result<(Child, Option<Reader>)> {
    let source = stage.join("source");
    if !uses_vectors(&source)? {
        return Ok((
            command
                .spawn()
                .map_err(|_| error("APPLICATION_PYTHON", "Python could not start"))?,
            None,
        ));
    }
    let base = req["durable"]["workspace"]
        .as_str()
        .map(PathBuf::from)
        .or_else(|| env::var_os("AI_INFRA_KB_WORKSPACE").map(PathBuf::from))
        .unwrap_or_else(|| root.to_path_buf())
        .canonicalize()?;
    if !root.starts_with(&base) {
        return Err(invalid("Application outside knowledge workspace"));
    }
    let (client, mut server) = UnixStream::pair()?;
    let wake = Arc::new(Mutex::new(Some(server.try_clone()?)));
    let pending = Arc::clone(&wake);
    let stage = stage.to_owned();
    // Agentic direct answers must not provision PostgreSQL or load E5.
    // The runner sends one wake byte just before its first real request.
    // Deliver the trusted configuration on a separate, private stdin.
    let start = thread::Builder::new()
        .name("knowledge-reader".into())
        .spawn(move || {
            let mut signal = [0];
            let received = server.read_exact(&mut signal);
            // Drop the wake handle before starting the service so a startup
            // failure immediately closes the runner's socket.
            if pending.lock().ok()?.take().is_none() || received.is_err() || signal != [1] {
                return None;
            }
            let (mut worker, mut config) = service(&base, &stage).ok()?;
            config["source"] = json!(source);
            let mut child = worker
                .stdin(Stdio::piped())
                .stdout(OwnedFd::from(server))
                .spawn()
                .ok()?;
            if let Some(mut input) = child.stdin.take() {
                let _ = writeln!(input, "{config}");
            }
            Some(child)
        })?;
    let db = Reader {
        wake,
        start: Some(start),
    };
    // Only the reviewed runner inherits this endpoint. Keep the existing Lab
    // namespace and socket/subprocess guard intact, including for project venvs.
    req["knowledge_fd"] = json!(client.as_raw_fd());
    fcntl_setfd(&client, FdFlags::empty()).map_err(std::io::Error::from)?;
    let child = command
        .spawn()
        .map_err(|_| error("APPLICATION_PYTHON", "Python could not start"))?;
    Ok((child, Some(db)))
}
