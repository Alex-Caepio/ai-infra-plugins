use crate::{Result, error, invalid};
use rustix::fs::{Mode, OFlags, RenameFlags, ResolveFlags, openat2, renameat_with};
use serde_json::Value;
use std::{
    env,
    fs::{self, File},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};

fn configured() -> Option<PathBuf> {
    ["AI_INFRA_ROOT", "ROOT_DIR"]
        .into_iter()
        .filter_map(env::var_os)
        .find(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn enforce(path: PathBuf) -> Result<PathBuf> {
    if matches!(
        env::var("AI_INFRA_RESTRICT_ROOT").as_deref(),
        Ok("1" | "yes" | "true" | "TRUE")
    ) {
        let limit = configured()
            .ok_or_else(|| error("ROOT_REQUIRED", "Restricted mode requires AI_INFRA_ROOT"))?;
        if !path.starts_with(fs::canonicalize(limit)?) {
            return Err(error(
                "OUTSIDE_ROOT",
                "Path is outside the configured workspace",
            ));
        }
    }
    Ok(path)
}

pub fn spec_path(path: &Path) -> Result<PathBuf> {
    let file = enforce(fs::canonicalize(path)?)?;
    let meta = fs::metadata(&file)?;
    if !meta.is_file() || meta.len() > crate::flow::MAX_BYTES as u64 {
        return Err(invalid("Expected a regular spec file up to 1 MiB"));
    }
    Ok(file)
}

pub fn root(project: Option<&Value>, host: Option<&Path>) -> Result<PathBuf> {
    let base = configured().or_else(|| host.map(PathBuf::from));
    let required = || {
        error(
            "ROOT_REQUIRED",
            "Pass an explicit project directory outside the plugin or configure AI_INFRA_ROOT",
        )
    };
    let requested = match project {
        Some(Value::String(s)) if !s.trim().is_empty() => base.unwrap_or_default().join(s),
        None => base.ok_or_else(required)?,
        _ => return Err(required()),
    };
    let dir = enforce(fs::canonicalize(&requested)?)?;
    if !dir.is_dir() || dir.to_str().is_none() {
        return Err(invalid("Expected an existing UTF-8 project directory"));
    }
    if dir.ancestors().any(|d| {
        d.join(".codex-plugin/plugin.json").is_file()
            || d.join(".claude-plugin/plugin.json").is_file()
            || (d.join("plugin.json").is_file() && d.join("mcp_config.json").is_file())
            || (d.join(".mcp.json").is_file() && d.join("bin").is_dir())
            || [
                ".codex/plugins/cache",
                ".claude/plugins/cache",
                ".gemini/config/plugins",
                ".antigravity/plugins",
            ]
            .iter()
            .any(|suffix| d.ends_with(suffix))
    }) {
        return Err(required());
    }
    Ok(dir)
}

// Resolve relative to an open directory on Linux. No path supplied by a project
// manifest is ever used for traversal, even when checking edited projects.
fn open(dir: &File, path: &str, flags: OFlags) -> io::Result<File> {
    let fd = openat2(
        dir,
        path,
        flags | OFlags::CLOEXEC | OFlags::NONBLOCK,
        Mode::empty(),
        ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS,
    )?;
    Ok(fd.into())
}

pub fn directory(parent: &File, name: &str) -> Result<Option<File>> {
    match open(parent, name, OFlags::RDONLY | OFlags::DIRECTORY) {
        Ok(f) => Ok(Some(f)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(error(
            "TARGET_CONFLICT",
            format!("Expected an accessible directory without symlinks at {name}"),
        )),
    }
}

pub fn read(dir: &File, path: &str) -> io::Result<Vec<u8>> {
    read_regular(open(dir, path, OFlags::RDONLY)?)
}

fn read_regular(file: File) -> io::Result<Vec<u8>> {
    const LIMIT: u64 = 4 * 1024 * 1024;
    let meta = file.metadata()?;
    // NO_SYMLINKS cannot exclude hard links to files outside the project.
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > LIMIT {
        return Err(io::Error::other(
            "Expected a single-link regular file up to 4 MiB",
        ));
    }
    let mut data = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut data)?;
    if data.len() as u64 > LIMIT {
        return Err(io::Error::other("Generated file exceeds 4 MiB"));
    }
    Ok(data)
}

// Publish a complete generated file tree under an already-open parent.
// Callers construct the inventory from validated templates, not user paths.
pub fn publish_tree(
    parent: &File,
    name: &str,
    files: &std::collections::BTreeMap<String, String>,
) -> Result<&'static str> {
    use rustix::io::Errno;
    let conflict = || {
        error(
            "TARGET_CONFLICT",
            "Existing target differs from the plan. No files replaced.",
        )
    };
    let matches = |dir: &File| {
        files
            .iter()
            .all(|(path, body)| read(dir, path).is_ok_and(|bytes| bytes == body.as_bytes()))
    };
    if let Some(existing) = directory(parent, name)? {
        return if matches(&existing) {
            Ok("already_created")
        } else {
            Err(conflict())
        };
    }
    let pinned = format!("/proc/self/fd/{}", parent.as_raw_fd());
    let stage = tempfile::Builder::new()
        .prefix(".langgraph-")
        .tempdir_in(pinned)?;
    for (relative, text) in files {
        let path = stage.path().join(relative);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, text)?;
    }
    match renameat_with(
        parent,
        stage.path().file_name().unwrap(),
        parent,
        name,
        RenameFlags::NOREPLACE,
    ) {
        Ok(()) => {
            let _ = stage.keep();
            Ok("created")
        }
        Err(Errno::EXIST) if directory(parent, name)?.is_some_and(|dir| matches(&dir)) => {
            Ok("already_created")
        }
        Err(Errno::EXIST) => Err(conflict()),
        Err(e) => Err(io::Error::from(e).into()),
    }
}

// Serialize editor writes on the project directory. A lock on a replaced
// inode would not protect a second edit starting during a batch update.
pub fn replace(
    dir: &File,
    path: &str,
    content: &[u8],
    verify: impl FnOnce(&[u8]) -> Result<()>,
) -> Result<()> {
    dir.lock()?;
    if let Some(change) = stage(dir, path, content, verify)? {
        change.publish()?;
    }
    Ok(())
}

struct Change {
    name: String,
    before: Option<fs::Metadata>,
    new_digest: String,
    temp: tempfile::NamedTempFile,
    // Drop last. The temporary file is addressed via /proc/self/fd/<parent>.
    parent: File,
}

fn inaccessible(_: io::Error) -> crate::Error {
    error("FILE_UNAVAILABLE", "Cannot access the generated file")
}

fn stale() -> crate::Error {
    error("STALE_FILE", "The file changed while saving")
}

fn stage(
    dir: &File,
    path: &str,
    content: &[u8],
    verify: impl FnOnce(&[u8]) -> Result<()>,
) -> Result<Option<Change>> {
    let readonly = || error("FILE_READ_ONLY", "The generated file is not writable");
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let parent = open(dir, parent, OFlags::DIRECTORY | OFlags::RDONLY).map_err(inaccessible)?;
    let file = open(&parent, name, OFlags::RDWR).map_err(|e| {
        if e.kind() == io::ErrorKind::PermissionDenied {
            readonly()
        } else {
            inaccessible(e)
        }
    })?;
    let before = file.metadata().map_err(inaccessible)?;
    let old = read_regular(file).map_err(inaccessible)?;
    verify(&old)?;
    let mode = before.mode() & 0o777;
    if mode & 0o222 == 0 {
        return Err(readonly());
    }
    if content == old {
        return Ok(None);
    }
    let pinned = format!("/proc/self/fd/{}", parent.as_raw_fd());
    let mut temp = tempfile::NamedTempFile::new_in(pinned).map_err(inaccessible)?;
    temp.write_all(content).map_err(inaccessible)?;
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(mode))
        .map_err(inaccessible)?;
    temp.as_file().sync_all().map_err(inaccessible)?;
    Ok(Some(Change {
        name: name.into(),
        before: Some(before),
        new_digest: crate::builder::digest(content),
        temp,
        parent,
    }))
}

fn stage_new(dir: &File, path: &str, content: &[u8]) -> Result<Change> {
    let (parent, name) = path.rsplit_once('/').unwrap_or((".", path));
    let parent = open(dir, parent, OFlags::DIRECTORY | OFlags::RDONLY).map_err(inaccessible)?;
    match open(&parent, name, OFlags::RDONLY) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        _ => return Err(stale()),
    }
    let pinned = format!("/proc/self/fd/{}", parent.as_raw_fd());
    let mut temp = tempfile::NamedTempFile::new_in(pinned).map_err(inaccessible)?;
    temp.write_all(content).map_err(inaccessible)?;
    temp.as_file()
        .set_permissions(fs::Permissions::from_mode(0o644))
        .map_err(inaccessible)?;
    temp.as_file().sync_all().map_err(inaccessible)?;
    Ok(Change {
        name: name.into(),
        before: None,
        new_digest: crate::builder::digest(content),
        temp,
        parent,
    })
}

impl Change {
    fn exchange(&self) -> Result<()> {
        // EXCHANGE keeps the original in the temporary slot for rollback.
        renameat_with(
            &self.parent,
            self.temp.path().file_name().unwrap(),
            &self.parent,
            self.name.as_str(),
            RenameFlags::EXCHANGE,
        )
        .map_err(|e| inaccessible(e.into()))
    }

    fn publish(&self) -> Result<()> {
        if self.before.is_none() {
            return renameat_with(
                &self.parent,
                self.temp.path().file_name().unwrap(),
                &self.parent,
                self.name.as_str(),
                RenameFlags::NOREPLACE,
            )
            .map_err(|_| stale());
        }
        // Outside editors may not honor directory locks.
        let now = open(&self.parent, &self.name, OFlags::RDONLY)
            .and_then(|f| f.metadata())
            .map_err(inaccessible)?;
        let before = self.before.as_ref().unwrap();
        if before.dev() != now.dev()
            || before.ino() != now.ino()
            || before.ctime() != now.ctime()
            || before.ctime_nsec() != now.ctime_nsec()
            || now.nlink() != 1
        {
            return Err(stale());
        }
        self.exchange()
    }

    fn rollback(self) -> Result<()> {
        let current = open(&self.parent, &self.name, OFlags::RDONLY).and_then(|f| f.metadata());
        let published = self.temp.as_file().metadata();
        if let (Ok(now), Ok(ours)) = (current, published)
            && now.dev() == ours.dev()
            && now.ino() == ours.ino()
            && read(&self.parent, &self.name)
                .is_ok_and(|bytes| crate::builder::digest(bytes) == self.new_digest)
        {
            let restored = if self.before.is_some() {
                self.exchange()
            } else {
                renameat_with(
                    &self.parent,
                    self.name.as_str(),
                    &self.parent,
                    self.temp.path().file_name().unwrap(),
                    RenameFlags::NOREPLACE,
                )
                .map_err(|e| inaccessible(e.into()))
            };
            if restored.is_ok() {
                return Ok(());
            }
        }
        // Never overwrite another editor's replacement or discard the old
        // bytes if rolling back an exchange is no longer possible.
        let _ = self.temp.keep();
        Err(error("SYNC_ROLLBACK", "Check the project before retrying"))
    }
}

// The caller holds the project lock across the initial read, projection
// and publication. Validate and stage every changed file before publishing.
pub fn replace_set<'a>(
    dir: &File,
    files: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>,
) -> Result<()> {
    replace_application_set(
        dir,
        files
            .into_iter()
            .map(|(name, old, new)| (name, Some(old), new)),
    )
}

// All paths are validated by the application editor. New files can only be
// published into existing directories, using a no-replace rename.
pub fn replace_application_set<'a>(
    dir: &File,
    files: impl IntoIterator<Item = (&'a str, Option<&'a str>, &'a str)>,
) -> Result<()> {
    let mut changes = Vec::new();
    let mut originals = Vec::new();
    for (name, old, new) in files {
        if let Some(old) = old {
            if old != new
                && let Some(change) = stage(dir, name, new.as_bytes(), |bytes| {
                    if bytes != old.as_bytes() {
                        return Err(stale());
                    }
                    Ok(())
                })?
            {
                changes.push(change);
            }
            originals.push((name, old));
        } else {
            changes.push(stage_new(dir, name, new.as_bytes())?);
        }
    }
    for (name, old) in originals {
        if read(dir, name).map_err(inaccessible)? != old.as_bytes() {
            return Err(stale());
        }
    }
    for (index, change) in changes.iter().enumerate() {
        if let Err(mut cause) = change.publish() {
            for saved in changes.drain(..index).rev() {
                if let Err(rollback) = saved.rollback() {
                    cause = rollback;
                }
            }
            return Err(cause);
        }
    }
    Ok(())
}
