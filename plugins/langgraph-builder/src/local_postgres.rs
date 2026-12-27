//! Private, per-OS-user PostgreSQL cluster for native application checkpoints.
use crate::{Result, builder, error, invalid, project};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use rustix::fs::{FlockOperation, OFlags, flock};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

const DATABASE: &str = "langgraph_builder";
const PORT: &str = "55432";
const MARKER: &str = "ai-infra-langgraph-local-postgres-v1\n";

fn failure(message: &str) -> crate::Error {
    error("LOCAL_POSTGRES", message)
}

fn absolute_env(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

fn state_base() -> Result<PathBuf> {
    absolute_env("XDG_STATE_HOME")
        .or_else(|| absolute_env("HOME").map(|h| h.join(".local/state")))
        .ok_or_else(|| failure("Set HOME or XDG_STATE_HOME for local PostgreSQL"))
}

fn private_directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.mode(0o700);
    if let Err(e) = builder.create(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    let meta = path.symlink_metadata()?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::getuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(failure(
            "Expected a private owner-only PostgreSQL directory",
        ));
    }
    Ok(())
}

fn private_file(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.uid() != rustix::process::getuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(failure("Expected a private PostgreSQL file"));
    }
    Ok(file)
}

fn lock(base: &Path) -> Result<File> {
    let file = private_file(&base.join("setup.lock"))?;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        match flock(&file, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => return Ok(file),
            Err(e) if e == rustix::io::Errno::WOULDBLOCK && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(100));
            }
            Err(_) => return Err(failure("Local PostgreSQL setup is busy")),
        }
    }
}

fn cluster_base(workspace: &Path, create: bool) -> Result<PathBuf> {
    let state = state_base()?;
    if state.starts_with(workspace) {
        return Err(failure(
            "Local PostgreSQL must be stored outside the workspace",
        ));
    }
    if create {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&state)?;
    }
    let state = match state.canonicalize() {
        Ok(path) => path,
        Err(e) if !create && e.kind() == io::ErrorKind::NotFound => state,
        Err(e) => return Err(e.into()),
    };
    if state.starts_with(workspace) {
        return Err(failure(
            "Local PostgreSQL must be stored outside the workspace",
        ));
    }
    let parent = state.join("ai-infra-langgraph");
    let base = parent.join("postgresql");
    if create {
        private_directory(&parent)?;
        private_directory(&base)?;
    } else if base.try_exists()? {
        // Validate existing paths without creating a cluster on a status request.
        for path in [&parent, &base] {
            let meta = path.symlink_metadata()?;
            if !meta.is_dir()
                || meta.uid() != rustix::process::getuid().as_raw()
                || meta.mode() & 0o077 != 0
            {
                return Err(failure(
                    "Expected a private owner-only PostgreSQL directory",
                ));
            }
        }
    }
    Ok(base)
}

fn socket_directory(base: &Path) -> PathBuf {
    let direct = base.join("socket");
    // Linux sockaddr_un is 108 bytes, including .s.PGSQL.<port> and NUL.
    if direct.as_os_str().as_bytes().len() + 16 < 108
        && direct
            .as_os_str()
            .as_bytes()
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(b))
    {
        return direct;
    }
    let hash = builder::digest(base.as_os_str().as_bytes());
    PathBuf::from("/tmp").join(format!(
        "ai-infra-pg-{}-{}",
        rustix::process::getuid().as_raw(),
        &hash[..24]
    ))
}

fn clean_path(path: &Path) -> Result<&str> {
    path.to_str()
        .filter(|s| !s.contains(['\n', '\r', '\t', '\0']))
        .ok_or_else(|| failure("Local PostgreSQL paths must be UTF-8 without control characters"))
}

fn pg_command(executable: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .env_clear()
        .env("LANG", "C.UTF-8")
        .env("PGCONNECT_TIMEOUT", "3")
        .current_dir("/")
        .stdin(Stdio::null());
    command
}

fn output(command: &mut Command) -> Result<Output> {
    command
        .output()
        .map_err(|_| failure("Could not execute local PostgreSQL utilities"))
}

fn version(bin: &Path) -> Option<String> {
    let result = pg_command(&bin.join("postgres"))
        .arg("--version")
        .output()
        .ok()?;
    if !result.status.success() {
        return None;
    }
    let text = String::from_utf8(result.stdout).ok()?;
    let number = text.split_whitespace().nth(2)?;
    number
        .split('.')
        .next()
        .filter(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_owned)
}

fn existing_major(data: &Path) -> Result<Option<String>> {
    if !data.try_exists()? {
        return Ok(None);
    }
    let meta = data.symlink_metadata()?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::getuid().as_raw()
        || meta.mode() & 0o077 != 0
    {
        return Err(failure("Expected a private managed PostgreSQL cluster"));
    }
    if fs::read_to_string(data.join("ai-infra-managed"))
        .ok()
        .as_deref()
        != Some(MARKER)
    {
        return Err(failure(
            "Existing PostgreSQL directory is not managed by LangGraph Builder",
        ));
    }
    let major = fs::read_to_string(data.join("PG_VERSION"))?
        .trim()
        .to_owned();
    if major.is_empty() || major.len() > 3 || !major.bytes().all(|b| b.is_ascii_digit()) {
        return Err(failure("Invalid managed PostgreSQL version"));
    }
    Ok(Some(major))
}

fn find_bin(major: Option<&str>) -> Result<(PathBuf, String)> {
    let mut candidates = Vec::new();
    if let Some(bin) = absolute_env("AI_INFRA_POSTGRES_BIN") {
        candidates.push(bin);
    } else {
        if let Some(major) = major {
            candidates.push(PathBuf::from(format!("/usr/lib/postgresql/{major}/bin")));
            candidates.push(PathBuf::from(format!("/usr/pgsql-{major}/bin")));
        }
        for config in ["/usr/bin/pg_config", "/usr/local/bin/pg_config"] {
            if let Ok(result) = pg_command(Path::new(config)).arg("--bindir").output()
                && result.status.success()
                && let Ok(text) = String::from_utf8(result.stdout)
            {
                let bin = PathBuf::from(text.trim());
                if bin.is_absolute() {
                    candidates.push(bin);
                }
            }
        }
        candidates.push(PathBuf::from("/usr/bin"));
        candidates.push(PathBuf::from("/usr/local/bin"));
    }
    for bin in candidates {
        if ["initdb", "pg_ctl", "postgres", "psql"]
            .iter()
            .all(|name| bin.join(name).is_file())
            && let Some(found) = version(&bin)
            && major.is_none_or(|expected| expected == found)
        {
            return Ok((bin, found));
        }
    }
    Err(error(
        "LOCAL_POSTGRES_BIN",
        if major.is_some() {
            "Install the matching PostgreSQL server version for the existing LangGraph cluster"
        } else {
            "Install PostgreSQL server utilities or set AI_INFRA_POSTGRES_BIN to their directory"
        },
    ))
}

fn initialize(base: &Path, data: &Path, socket: &Path, bin: &Path) -> Result<()> {
    // Publish only a completely initialized cluster. A crash during initdb
    // leaves no partial live cluster and cannot replace an existing database.
    let stage = tempfile::Builder::new().prefix(".init-").tempdir_in(base)?;
    let staged = stage.path().join("data");
    let result = output(
        pg_command(&bin.join("initdb"))
            .arg("-D")
            .arg(&staged)
            .args([
                "--auth-local=peer",
                "--auth-host=reject",
                "--encoding=UTF8",
                "--no-locale",
            ]),
    )?;
    if !result.status.success() {
        return Err(failure(
            "Could not initialize the private PostgreSQL cluster",
        ));
    }
    let socket_value = clean_path(socket)?
        .replace('\\', "\\\\")
        .replace('\'', "''");
    let mut config = OpenOptions::new()
        .append(true)
        .open(staged.join("postgresql.conf"))?;
    writeln!(
        config,
        "\n# LangGraph Builder local cluster\nlisten_addresses = ''\nport = {PORT}\nunix_socket_directories = '{socket_value}'\nunix_socket_permissions = 0700\n"
    )?;
    config.sync_all()?;
    fs::write(staged.join("ai-infra-managed"), MARKER)?;
    fs::rename(&staged, data)?;
    File::open(base)?.sync_all()?;
    Ok(())
}

fn query(bin: &Path, socket: &Path, database: &str, statement: &str) -> Result<String> {
    let result = output(
        pg_command(&bin.join("psql"))
            .args([
                "-X",
                "--no-password",
                "--tuples-only",
                "--no-align",
                "--set",
                "ON_ERROR_STOP=1",
                "--host",
            ])
            .arg(socket)
            .args(["--port", PORT, "--dbname", database, "--command", statement]),
    )?;
    if !result.status.success() {
        return Err(failure(
            "Local PostgreSQL did not accept the database connection",
        ));
    }
    String::from_utf8(result.stdout)
        .map(|s| s.trim_end_matches(['\n', '\r']).to_owned())
        .map_err(|_| failure("Invalid PostgreSQL response"))
}

fn server_identity(bin: &Path, data: &Path, socket: &Path) -> Result<()> {
    let actual = query(
        bin,
        socket,
        "postgres",
        "SELECT json_build_object('data',current_setting('data_directory'),'listen',current_setting('listen_addresses'),'socket',current_setting('unix_socket_directories'),'permissions',current_setting('unix_socket_permissions'),'port',current_setting('port'))",
    )?;
    let configuration: Value =
        serde_json::from_str(&actual).map_err(|_| failure("Invalid PostgreSQL server identity"))?;
    if configuration["data"]
        .as_str()
        .and_then(|path| Path::new(path).canonicalize().ok())
        .as_deref()
        != Some(data)
    {
        return Err(failure("PostgreSQL socket belongs to a different cluster"));
    }
    if configuration["listen"] != ""
        || configuration["socket"] != clean_path(socket)?
        || configuration["permissions"] != "0700"
        || configuration["port"] != PORT
    {
        return Err(failure(
            "Managed PostgreSQL must use only a private Unix socket",
        ));
    }
    Ok(())
}

fn server_status(bin: &Path, data: &Path) -> Result<Option<i32>> {
    Ok(output(
        pg_command(&bin.join("pg_ctl"))
            .arg("-D")
            .arg(data)
            .arg("status"),
    )?
    .status
    .code())
}

// PostgreSQL 18 permits a per-connection extension_control_path. Prefer
// system extensions and discover the optional private pgvector installation
// without changing a running cluster's configuration or restarting it.
fn vector_options(workspace: &Path, major: &str) -> Option<String> {
    if major != "18" {
        return None;
    }
    let path = absolute_env("AI_INFRA_PGVECTOR_DIR").or_else(|| {
        absolute_env("XDG_DATA_HOME")
            .or_else(|| absolute_env("HOME").map(|p| p.join(".local/share")))
            .map(|p| p.join("ai-infra-langgraph/pgvector/18"))
    })?;
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_dir()
        || meta.uid() != rustix::process::getuid().as_raw()
        || meta.mode() & 0o077 != 0
        || path.canonicalize().ok()? != path
        || path.starts_with(workspace)
        || !path.join("extension/vector.control").is_file()
        || !path.join("vector.so").is_file()
        || !path
            .as_os_str()
            .as_bytes()
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(b))
    {
        return None;
    }
    let options = format!("-cextension_control_path=$system:{}", path.display());
    Some(format!(
        "&options={}",
        utf8_percent_encode(&options, NON_ALPHANUMERIC)
    ))
}

pub(crate) fn ensure(workspace: &Path) -> Result<Value> {
    if rustix::process::getuid().as_raw() == 0 {
        return Err(failure("Start the Workbench as a regular OS user"));
    }
    let base = cluster_base(workspace, true)?;
    let _lock = lock(&base)?;
    let data = base.join("data");
    let socket = socket_directory(&base);
    clean_path(&data)?;
    clean_path(&socket)?;
    private_directory(&socket)?;
    let major = existing_major(&data)?;
    let (bin, version) = find_bin(major.as_deref())?;
    if major.is_none() {
        initialize(&base, &data, &socket, &bin)?;
    }
    match server_status(&bin, &data)? {
        Some(0) => (),
        Some(3) => {
            private_file(&base.join("postgres.log"))?;
            // The socket path contains only safe path characters (a short
            // private fallback is used for any unusual state directory).
            // Enforce the network settings even if a local config was edited.
            let options = format!(
                "-c listen_addresses= -c unix_socket_directories={} -c unix_socket_permissions=0700 -p {PORT}",
                clean_path(&socket)?
            );
            let result = output(
                pg_command(&bin.join("pg_ctl"))
                    .arg("-o")
                    .arg(options)
                    .arg("-D")
                    .arg(&data)
                    .arg("-l")
                    .arg(base.join("postgres.log"))
                    .args(["-w", "-t", "25", "start"]),
            )?;
            if !result.status.success() && server_identity(&bin, &data, &socket).is_err() {
                return Err(failure("Could not start the managed PostgreSQL cluster"));
            }
        }
        _ => return Err(failure("Could not determine managed PostgreSQL status")),
    }
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match server_identity(&bin, &data, &socket) {
            Ok(()) => break,
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => thread::sleep(Duration::from_millis(300)),
        }
    }
    if query(
        &bin,
        &socket,
        "postgres",
        "SELECT 1 FROM pg_database WHERE datname = 'langgraph_builder'",
    )? != "1"
    {
        query(
            &bin,
            &socket,
            "postgres",
            "CREATE DATABASE langgraph_builder",
        )?;
    }
    query(&bin, &socket, DATABASE, "SELECT 1")?;
    let mut url = format!(
        "postgresql:///{DATABASE}?host={}&port={PORT}",
        utf8_percent_encode(clean_path(&socket)?, NON_ALPHANUMERIC)
    );
    if let Some(options) = vector_options(workspace, &version) {
        url.push_str(&options);
    }
    Ok(json!({"url":url,"managed":true,"version":version,"database":DATABASE}))
}

fn status(workspace: &Path) -> Result<Value> {
    let base = cluster_base(workspace, false)?;
    let major = existing_major(&base.join("data"))?;
    let installed = find_bin(major.as_deref());
    Ok(
        json!({"exists":major.is_some(),"available":installed.is_ok(),"version":installed.ok().map(|(_,version)|version)}),
    )
}

fn stop(workspace: &Path) -> Result<Value> {
    let base = cluster_base(workspace, false)?;
    let data = base.join("data");
    if existing_major(&data)?.is_none() {
        return Ok(json!({"stopped":true}));
    }
    let _lock = lock(&base)?;
    let major =
        existing_major(&data)?.ok_or_else(|| failure("Managed PostgreSQL cluster disappeared"))?;
    let (bin, _) = find_bin(Some(&major))?;
    match server_status(&bin, &data)? {
        Some(0) => {
            server_identity(&bin, &data, &socket_directory(&base))?;
            if !output(
                pg_command(&bin.join("pg_ctl"))
                    .arg("-D")
                    .arg(&data)
                    .args(["-w", "-t", "30", "-m", "fast", "stop"]),
            )?
            .status
            .success()
            {
                return Err(failure("Could not stop managed PostgreSQL"));
            }
        }
        Some(3) => (),
        _ => return Err(failure("Could not determine managed PostgreSQL status")),
    }
    Ok(json!({"stopped":true}))
}

pub fn cli(args: Vec<String>) -> Result<Value> {
    let (path, action) = match args.as_slice() {
        [flag, path] if flag == "--project" => (path, "--ensure"),
        [flag, path, action]
            if flag == "--project"
                && matches!(action.as_str(), "--ensure" | "--status" | "--stop") =>
        {
            (path, action.as_str())
        }
        _ => {
            return Err(invalid(
                "application-postgres --project WORKSPACE [--ensure|--status|--stop]",
            ));
        }
    };
    let workspace = project::root(Some(&json!(path)), None)?;
    match action {
        "--status" => status(&workspace),
        "--stop" => stop(&workspace),
        _ => ensure(&workspace),
    }
}
