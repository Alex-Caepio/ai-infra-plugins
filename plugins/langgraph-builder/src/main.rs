mod application;
mod application_db;
mod application_run;
mod builder;
mod flow;
mod knowledge;
mod lab;
mod local_postgres;
mod mcp;
mod project;
mod scaffold;
mod spec;

use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read},
    path::Path,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const HELP: &str = "LangGraph Builder — generate standalone Python agents
  langgraph-builder project-plan --project DIR --spec FILE [--json]
  langgraph-builder project-create --project DIR --spec FILE --plan-id ID [--json]
  langgraph-builder application-lab-live --project DIR (NDJSON)
  langgraph-builder application-live --project DIR (DeepSeek NDJSON)
  langgraph-builder application-postgres --project WORKSPACE [--ensure|--status|--stop]
  langgraph-builder application-db --project WORKSPACE (durable run control)
  langgraph-builder application-knowledge --project WORKSPACE (pgvector collection or search request on stdin)
  langgraph-builder application-durable-live --project DIR (resume worker NDJSON)
  langgraph-builder project-inspect --project DIR [--backend auto|graphify|ast|import] [--json]
  langgraph-builder project-revision --project DIR [--json]
  langgraph-builder project-edit --project DIR [--json] (edit request on stdin)
  langgraph-builder project-source --project DIR --file PATH [--json]
  langgraph-builder plan   --project DIR --spec FILE [--json]
  langgraph-builder create --project DIR --spec FILE --plan-id ID [--json]
  langgraph-builder check  --project DIR --name NAME [--json]
  langgraph-builder flow-code --project DIR (--name NAME | --spec -) [--file FILE] [--json]
  langgraph-builder flow-save --project DIR --name NAME --file FILE --revision SHA256 [--bytes N] [--json]
    Pass updated UTF-8 file contents on stdin. The revision comes from flow-code.
  langgraph-builder flow-project --project DIR [--json] (visual flow on stdin, static verification)
  langgraph-builder flow-sync --project DIR --name NAME [--json]
    Pass {} to inspect, {preview:python_text} to preview, or {revision,file,content,file_revision?} to sync.
  langgraph-builder lab    --project DIR  (JSON on stdin, see lab --help)
  langgraph-builder flow-lab-live --project DIR  (Lab NDJSON, see flow-lab-live --help)
  langgraph-builder flow-live --project DIR  (DeepSeek NDJSON, see flow-live --help)
  langgraph-builder mcp
Pass a template or a flow_version 1 document via --spec FILE or --spec - (stdin).
Use AI_INFRA_ROOT to default --project. Application previews use python3 for static inspection. Generation makes no model calls.";

#[derive(Debug)]
struct Error(Value);
type Result<T> = std::result::Result<T, Error>;

fn error(code: &str, message: impl Into<String>) -> Error {
    Error(json!({"code":code,"message":message.into()}))
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        error("IO_ERROR", e.to_string())
    }
}

fn invalid(message: impl Into<String>) -> Error {
    error("INVALID_ARGUMENT", message)
}

fn execute(op: &str, args: &Value, host: Option<&Path>) -> Result<Value> {
    let fields = match op {
        "project_inspect" => &["project", "backend"][..],
        "project_plan" => &["project", "spec"][..],
        "project_create" => &["project", "spec", "plan_id"][..],
        "plan" => &["project", "spec"][..],
        "create" => &["project", "spec", "plan_id"],
        "check" => &["project", "name"],
        _ => return Err(invalid("Expected plan, create or check")),
    };
    let args = args
        .as_object()
        .ok_or_else(|| invalid("Expected an object"))?;
    if let Some(key) = args.keys().find(|k| !fields.contains(&k.as_str())) {
        return Err(invalid(format!("Unexpected argument {key}")));
    }
    let project = project::root(args.get("project"), host)?;
    if op == "project_inspect" {
        let backend = match args.get("backend") {
            None => "auto",
            Some(backend) => backend
                .as_str()
                .ok_or_else(|| invalid("Expected backend string"))?,
        };
        return application::inspect(&project, backend);
    }
    if matches!(op, "project_plan" | "project_create") {
        let source = args
            .get("spec")
            .ok_or_else(|| invalid("Missing application spec"))?;
        let plan = scaffold::Plan::new(&project, source)?;
        return if op == "project_plan" {
            plan.preview()
        } else {
            plan.create(
                args.get("plan_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| invalid("Missing project plan_id"))?,
            )
        };
    }
    if op == "check" {
        return builder::check(&project, spec::name(args.get("name"))?);
    }
    let spec = args.get("spec").ok_or_else(|| invalid("Missing spec"))?;
    spec::validate(spec)?;
    let plan = builder::Plan::new(&project, spec);
    match op {
        "plan" => plan.preview(),
        _ => plan.create(
            args.get("plan_id")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid("Missing plan_id from plan"))?,
        ),
    }
}

fn read_spec(op: &str, value: &str) -> Result<Value> {
    let mut input = Vec::new();
    let reader: Box<dyn Read> = if value == "-" {
        Box::new(io::stdin().lock())
    } else if op == "flow-code" {
        return Err(invalid("Preview a flow via --spec - on stdin"));
    } else {
        Box::new(fs::File::open(project::spec_path(Path::new(value))?)?)
    };
    reader
        .take(flow::MAX_BYTES as u64 + 1)
        .read_to_end(&mut input)?;
    if input.len() > flow::MAX_BYTES {
        return Err(invalid("Expected a spec up to 1 MiB"));
    }
    serde_json::from_slice(&input).map_err(|e| error("SPEC_INVALID", e.to_string()))
}

fn cli(op: &str, mut tokens: impl Iterator<Item = String>) -> Result<Value> {
    let mut args = json!({});
    while let Some(flag) = tokens.next() {
        let key = match flag.as_str() {
            "--json" => continue,
            "--name" if op != "flow-project" => "name",
            "--spec" if !matches!(op, "flow-save" | "flow-project" | "flow-sync") => "spec",
            "--project" => "project",
            "--backend" if op == "project-inspect" => "backend",
            "--plan-id" if matches!(op, "create" | "project-create") => "plan_id",
            "--file" if matches!(op, "flow-code" | "flow-save" | "project-source") => "file",
            "--revision" if op == "flow-save" => "revision",
            "--bytes" if op == "flow-save" => "bytes",
            _ => return Err(invalid(format!("Unknown flag {flag}"))),
        };
        if args.get(key).is_some() {
            return Err(invalid(format!("Repeated flag {flag}")));
        }
        let value = tokens
            .next()
            .ok_or_else(|| invalid(format!("Missing value for {flag}")))?;
        args[key] = if key == "spec" {
            read_spec(op, &value)?
        } else {
            Value::String(value)
        };
    }
    if op == "project-revision" {
        if args.as_object().unwrap().keys().any(|key| key != "project") {
            return Err(invalid("Expected project-revision"));
        }
        let root = project::root(args.get("project"), None)?;
        return application::current_revision(&root);
    }
    if op == "project-edit" {
        if args.as_object().unwrap().keys().any(|key| key != "project") {
            return Err(invalid("Expected project-edit with JSON on stdin"));
        }
        let root = project::root(args.get("project"), None)?;
        return application::edit(&root, io::stdin().lock());
    }
    if op == "project-plan" || op == "project-create" {
        return execute(&op.replace('-', "_"), &args, None);
    }
    if op == "project-inspect" {
        return execute("project_inspect", &args, None);
    }
    if op == "project-source" {
        if args
            .as_object()
            .unwrap()
            .keys()
            .any(|key| !["project", "file"].contains(&key.as_str()))
        {
            return Err(invalid("Expected --file PATH"));
        }
        let root = project::root(args.get("project"), None)?;
        return application::read_source(
            &root,
            args["file"]
                .as_str()
                .ok_or_else(|| invalid("Missing --file"))?,
        );
    }
    // Code editing belongs to the local UI. Keep source text out of MCP.
    if op == "flow-sync" {
        let root = project::root(args.get("project"), None)?;
        return builder::flow_sync(&root, spec::name(args.get("name"))?, io::stdin().lock());
    }
    if op == "flow-project" {
        let root = project::root(args.get("project"), None)?;
        let spec = read_spec(op, "-")?;
        flow::validate(&spec)?;
        return builder::flow_project(&root, &flow::runtime(&spec));
    }
    if op == "flow-save" {
        let root = project::root(args.get("project"), None)?;
        let name = spec::name(args.get("name"))?;
        let file = args["file"]
            .as_str()
            .ok_or_else(|| invalid("Missing --file"))?;
        let revision = args["revision"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| invalid("Expected --revision from flow-code"))?;
        let size = args["bytes"]
            .as_str()
            .map(str::parse::<usize>)
            .transpose()
            .map_err(|_| invalid("Expected a byte count"))?;
        return builder::flow_save(&root, name, file, revision, size, io::stdin().lock());
    }
    if op == "flow-code" {
        let root = project::root(args.get("project"), None)?;
        let file = args["file"].as_str();
        return match (args.get("name"), args.get("spec")) {
            (Some(name), None) => builder::flow_code(&root, spec::name(Some(name))?, file),
            (None, Some(source)) => {
                flow::validate(source)?;
                builder::Plan::new(&root, source).code(file)
            }
            _ => Err(invalid("Expected exactly one of --name NAME or --spec -")),
        };
    }
    execute(op, &args, None)
}

fn main() {
    let mut tokens = env::args().skip(1);
    let op = tokens.next().unwrap_or_default();
    match op.as_str() {
        "-V" | "--version" => println!("langgraph-builder {VERSION}"),
        "" | "-h" | "--help" => println!("{HELP}"),
        "mcp" => {
            if let Err(e) = mcp::serve() {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        _ => {
            let response = match op.as_str() {
                "lab" => lab::cli(tokens.collect()),
                "application-db" => application_db::cli(tokens.collect()),
                "application-knowledge" => {
                    knowledge::cli(tokens.filter(|s| s != "--json").collect())
                }
                "application-postgres" => local_postgres::cli(tokens.collect()),
                "application-durable-live" => application_run::durable(tokens.collect()),
                "application-live" | "application-lab-live" => application_run::live(
                    tokens.filter(|s| s != "--json").collect(),
                    op == "application-live",
                ),
                "flow-live" | "flow-lab-live" => lab::live(
                    tokens.filter(|s| s != "--json").collect(),
                    op == "flow-live",
                ),
                _ => cli(&op, tokens),
            };
            match response {
                Ok(Value::Null) => (),
                Ok(output)
                    if matches!(
                        op.as_str(),
                        "project-inspect" | "project-edit" | "project-plan"
                    ) =>
                {
                    println!("{output}")
                }
                Ok(output) => println!("{output:#}"),
                Err(Error(payload)) => {
                    eprintln!("{payload}");
                    std::process::exit(1);
                }
            }
        }
    }
}
