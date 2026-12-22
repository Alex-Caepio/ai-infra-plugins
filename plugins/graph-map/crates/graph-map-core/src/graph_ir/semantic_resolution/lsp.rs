//! Minimal JSON-RPC client for local stdio language servers.
use super::*;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::Stdio,
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
};

fn file_uri(path: &Path) -> String {
    let mut uri = String::from("file://");
    for &byte in path.to_string_lossy().as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
            uri.push(byte as char);
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri
}

fn uri_path(uri: &str) -> Option<PathBuf> {
    let raw = uri.strip_prefix("file://")?.as_bytes();
    if raw.first() != Some(&b'/') {
        return None;
    }
    let mut decoded = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'%' {
            let digits = std::str::from_utf8(raw.get(i + 1..i + 3)?).ok()?;
            decoded.push(u8::from_str_radix(digits, 16).ok()?);
            i += 3;
        } else {
            decoded.push(raw[i]);
            i += 1;
        }
    }
    let path = PathBuf::from(String::from_utf8(decoded).ok()?);
    path.is_absolute().then_some(path)
}

fn read_message(reader: &mut impl BufRead) -> Option<Value> {
    let mut length = None;
    for _ in 0..128 {
        let mut line = String::new();
        if reader.take(8192).read_line(&mut line).ok()? == 0 {
            return None;
        }
        if line == "\r\n" || line == "\n" {
            if length.is_some() {
                break;
            }
            continue;
        }
        if let Some((key, val)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("Content-Length") {
                length = val.trim().parse::<usize>().ok();
            }
        }
        if line.len() >= 8192 {
            return None;
        }
    }
    let length = length.filter(|n| *n <= MAX_MESSAGE_BYTES)?;
    let mut data = vec![0; length];
    reader.read_exact(&mut data).ok()?;
    serde_json::from_slice(&data).ok()
}

fn tsserver_path(workspace: &Path) -> Option<PathBuf> {
    let project = workspace.join("node_modules/typescript/lib/tsserver.js");
    if project.is_file() {
        return Some(project);
    }
    let executable = find_tool("tsserver")?.canonicalize().ok()?;
    let server = executable.parent()?.parent()?.join("lib/tsserver.js");
    server.is_file().then_some(server)
}

struct Client {
    child: Child,
    writer: SyncSender<Vec<u8>>,
    incoming: Receiver<Value>,
    next_id: u64,
    deadline: Instant,
    settings: Value,
    workspace_uri: String,
    implementation: bool,
    scratch: Option<PathBuf>,
}

impl Client {
    fn start(workspace: &Path, name: &str, deadline: Instant, warmup: Duration) -> Option<Self> {
        let program = find_tool(name)?;
        let mut command = isolated_command(&program);
        command
            .current_dir(workspace)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut scratch = None;
        match name {
            "gopls" => {
                command.arg("serve");
            }
            "clangd" => {
                command.args([
                    "--background-index=false",
                    "--clang-tidy=false",
                    "--log=error",
                    "-j=2",
                ]);
            }
            "phpactor" => {
                command.args(["language-server", "--no-interaction", "--no-ansi"]);
            }
            "intelephense"
            | "typescript-language-server"
            | "vtsls"
            | "basedpyright-langserver"
            | "pyright-langserver" => {
                command.arg("--stdio");
            }
            "solargraph" => {
                command.arg("stdio");
            }
            "jdtls" => {
                let directory =
                    std::env::temp_dir().join(format!("graph-map-jdtls-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&directory).ok()?;
                command.arg("-data").arg(&directory);
                scratch = Some(directory);
            }
            "kotlin-lsp" => {
                let directory =
                    std::env::temp_dir().join(format!("graph-map-kotlin-{}", uuid::Uuid::new_v4()));
                fs::create_dir(&directory).ok()?;
                command
                    .arg("--stdio")
                    .arg(format!("--system-path={}", directory.display()));
                scratch = Some(directory);
            }
            "omnisharp" => {
                command.arg("-lsp");
            }
            "csharp-ls" => {
                command.args(["--loglevel", "warning"]);
            }
            _ => {}
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                if let Some(directory) = scratch {
                    let _ = fs::remove_dir_all(directory);
                }
                return None;
            }
        };
        let mut stdin = child.stdin.take()?;
        let output = child.stdout.take()?;
        let (writer, pending) = mpsc::sync_channel::<Vec<u8>>(16);
        thread::spawn(move || {
            while let Ok(data) = pending.recv() {
                if write!(stdin, "Content-Length: {}\r\n\r\n", data.len())
                    .and_then(|_| stdin.write_all(&data))
                    .and_then(|_| stdin.flush())
                    .is_err()
                {
                    break;
                }
            }
        });
        let (sender, incoming) = mpsc::sync_channel(64);
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            while let Some(message) = read_message(&mut reader) {
                if sender.send(message).is_err() {
                    break;
                }
            }
        });
        let settings = match name {
            "rust-analyzer" => {
                json!({"cargo":{"buildScripts":{"enable":false},"autoreload":false},"procMacro":{"enable":false},"checkOnSave":false,"check":{"enable":false}})
            }
            "gopls" => json!({"diagnosticsDelay":"5s","staticcheck":false}),
            "typescript-language-server" | "vtsls" => {
                json!({"typescript":{"preferences":{"includePackageJsonAutoImports":"off"}},"javascript":{"preferences":{"includePackageJsonAutoImports":"off"}}})
            }
            "pyright-langserver" | "basedpyright-langserver" => {
                json!({"python":{"analysis":{"diagnosticMode":"openFilesOnly","autoSearchPaths":true,"useLibraryCodeForTypes":true}}})
            }
            "jdtls" => {
                json!({"java":{"autobuild":{"enabled":false},"configuration":{"updateBuildConfiguration":"interactive"},"import":{"gradle":{"offline":{"enabled":true}},"maven":{"offline":{"enabled":true}}}}})
            }
            "ruby-lsp" => json!({"enabledFeatures":{"diagnostics":false,"codeActions":false}}),
            "metals" => {
                json!({"metals":{"autoImportBuild":"off","showImplicitArguments":false,"showInferredType":false}})
            }
            _ => json!({}),
        };
        let uri = file_uri(workspace);
        let initialization = match name {
            "jdtls" => {
                json!({"settings":settings,"workspaceFolders":[uri],"extendedClientCapabilities":{"progressReportProvider":true,"classFileContentsSupport":true}})
            }
            "typescript-language-server" => {
                let mut options = json!({"hostInfo":"graph-map","tsserver":{"logVerbosity":"off"}});
                if let Some(server) = tsserver_path(workspace) {
                    options["tsserver"]["path"] = json!(server);
                }
                options
            }
            "metals" => {
                json!({"statusBarProvider":"off","testExplorerProvider":false,"isHttpEnabled":false})
            }
            _ => settings.clone(),
        };
        let mut client = Self {
            child,
            writer,
            incoming,
            next_id: 0,
            deadline,
            settings,
            workspace_uri: uri.clone(),
            implementation: false,
            scratch,
        };
        let params = json!({"processId":std::process::id(), "rootUri":uri, "rootPath":workspace.to_string_lossy(), "workspaceFolders":[{"uri":uri,"name":"Graph Map"}], "capabilities":{"general":{"positionEncodings":["utf-16"]},"workspace":{"configuration":true,"workspaceFolders":true},"textDocument":{"definition":{"linkSupport":true},"implementation":{"linkSupport":true}},"window":{"workDoneProgress":true}}, "initializationOptions":initialization});
        let initialized = client.request("initialize", params, warmup + Duration::from_secs(5))?;
        client.implementation = initialized["capabilities"]["implementationProvider"]
            .as_bool()
            .unwrap_or_else(|| initialized["capabilities"]["implementationProvider"].is_object());
        client.notify("initialized", json!({}))?;
        client.notify(
            "workspace/didChangeConfiguration",
            json!({"settings":client.settings}),
        )?;
        Some(client)
    }

    fn send(&mut self, message: Value) -> Option<()> {
        let data = serde_json::to_vec(&message).ok()?;
        self.writer.try_send(data).ok()
    }

    fn notify(&mut self, method: &str, params: Value) -> Option<()> {
        self.send(json!({"jsonrpc":"2.0","method":method,"params":params}))
    }

    fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Option<Value> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let deadline = self.deadline.min(Instant::now() + timeout);
        while let Ok(message) = self
            .incoming
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if message.get("method").is_some() && message.get("id").is_some() {
                let result = if message["method"] == "workspace/configuration" {
                    let items = message["params"]["items"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default();
                    Value::Array(
                        items
                            .iter()
                            .map(|item| {
                                let section = item["section"].as_str().unwrap_or("");
                                let mut config = &self.settings;
                                for part in section.split('.').filter(|part| !part.is_empty()) {
                                    let Some(value) = config.get(part) else {
                                        return self.settings.clone();
                                    };
                                    config = value;
                                }
                                config.clone()
                            })
                            .collect(),
                    )
                } else if message["method"] == "workspace/workspaceFolders" {
                    json!([{"uri":self.workspace_uri,"name":"Graph Map"}])
                } else if message["method"] == "client/registerCapability" {
                    if message["params"]["registrations"]
                        .as_array()
                        .is_some_and(|items| {
                            items
                                .iter()
                                .any(|item| item["method"] == "textDocument/implementation")
                        })
                    {
                        self.implementation = true;
                    }
                    Value::Null
                } else {
                    Value::Null
                };
                self.send(json!({"jsonrpc":"2.0","id":message["id"],"result":result}))?;
            } else if message["id"].as_u64() == Some(id) {
                return message.get("result").cloned();
            }
            if Instant::now() >= deadline {
                break;
            }
        }
        let _ = self.notify("$/cancelRequest", json!({"id":id}));
        None
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.request("shutdown", Value::Null, Duration::from_millis(150));
        let _ = self.notify("exit", Value::Null);
        terminate(&mut self.child);
        if let Some(directory) = self.scratch.take() {
            let _ = fs::remove_dir_all(directory);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Location {
    path: String,
    line: u32,
    column: u32,
}

fn locations(root: &Path, value: &Value) -> Vec<Location> {
    let list: Vec<&Value> = match value {
        Value::Array(items) => items.iter().collect(),
        Value::Object(_) => vec![value],
        _ => vec![],
    };
    let mut out = Vec::new();
    for location in list {
        let Some(uri) = location
            .get("targetUri")
            .or_else(|| location.get("uri"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let Some(path) = uri_path(uri).and_then(|path| project_rel(root, &path)) else {
            continue;
        };
        let Some(start) = location
            .get("targetSelectionRange")
            .or_else(|| location.get("range"))
            .and_then(|range| range.get("start"))
        else {
            continue;
        };
        let (Some(line), Some(column)) = (
            start["line"].as_u64().and_then(|n| u32::try_from(n).ok()),
            start["character"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok()),
        ) else {
            continue;
        };
        out.push(Location {
            path,
            line: line.saturating_add(1),
            column,
        });
    }
    out.sort();
    out.dedup();
    out
}

fn position(uri: &str, line: u32, column: u32) -> Value {
    json!({"textDocument":{"uri":uri},"position":{"line":line.saturating_sub(1),"character":column}})
}

fn reference(
    root: &Path,
    site: &SemanticSite,
    target: &Location,
    provider: &str,
    possible: bool,
) -> SemanticCall {
    SemanticCall {
        line: site.line,
        column: site.column,
        token: site.token.clone(),
        target_file: target.path.clone(),
        target_line: target.line,
        target_column: target.column,
        target_name: target_token(root, &target.path, target.line, target.column),
        provider: provider.into(),
        possible,
    }
}

pub(super) fn resolve(
    root: &Path,
    workspace: &Path,
    server: &str,
    docs: &[&Document],
    deadline: Instant,
    cold_start: Duration,
) -> BTreeMap<usize, Vec<SemanticCall>> {
    let Some(mut client) = Client::start(workspace, server, deadline, cold_start) else {
        return BTreeMap::new();
    };
    let mut output = BTreeMap::new();
    let mut implementation_cache: BTreeMap<Location, Vec<Location>> = BTreeMap::new();
    let mut ready = false;
    for doc in docs {
        if Instant::now() >= deadline {
            break;
        }
        let uri = file_uri(&root.join(&doc.path));
        if client.notify("textDocument/didOpen", json!({"textDocument":{"uri":uri,"languageId":providers::language_id(&doc.language,&doc.path),"version":1,"text":doc.source}})).is_none() { break; }
        let mut calls = Vec::new();
        for site in doc.sites.iter().take(MAX_SITES) {
            if Instant::now() >= deadline {
                break;
            }
            let params = position(&uri, site.line, site.column);
            let mut answer = client.request(
                "textDocument/definition",
                params.clone(),
                Duration::from_millis(1800),
            );
            // Workspace servers can acknowledge initialize before loading project models.
            if !ready {
                let warmup = deadline.min(Instant::now() + cold_start);
                while answer.as_ref().is_none_or(|value| {
                    value.is_null() || value.as_array().is_some_and(Vec::is_empty)
                }) && Instant::now() < warmup
                {
                    thread::sleep(Duration::from_millis(200));
                    answer = client.request(
                        "textDocument/definition",
                        params.clone(),
                        Duration::from_secs(1),
                    );
                }
            }
            ready = true;
            let targets = locations(root, &answer.unwrap_or(Value::Null));
            for target in &targets {
                calls.push(reference(
                    root,
                    site,
                    target,
                    "lsp_definition",
                    targets.len() > 1,
                ));
                if Instant::now() >= deadline || !client.implementation {
                    continue;
                }
                let implementations =
                    implementation_cache
                        .entry(target.clone())
                        .or_insert_with(|| {
                            let uri = file_uri(&root.join(&target.path));
                            let result = client
                                .request(
                                    "textDocument/implementation",
                                    position(&uri, target.line, target.column),
                                    Duration::from_millis(900),
                                )
                                .unwrap_or(Value::Null);
                            locations(root, &result)
                        });
                for implementation in implementations
                    .iter()
                    .filter(|location| !targets.contains(location))
                {
                    calls.push(reference(
                        root,
                        site,
                        implementation,
                        "lsp_implementation",
                        true,
                    ));
                }
            }
        }
        output.insert(doc.index, calls);
        let _ = client.notify("textDocument/didClose", json!({"textDocument":{"uri":uri}}));
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uri_roundtrip_and_location_links() {
        let path = Path::new("/tmp/a b/%/β.rs");
        assert_eq!(uri_path(&file_uri(path)).as_deref(), Some(path));
        assert!(uri_path("https://example.com/a").is_none());
        let frame = b"Content-Length: 2\r\n\r\n{}";
        assert_eq!(read_message(&mut &frame[..]), Some(json!({})));
    }
}
