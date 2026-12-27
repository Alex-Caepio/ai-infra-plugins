use crate::{VERSION, execute, scaffold, spec};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
};

fn tools() -> Value {
    let project = json!({"type":"string","description":"Absolute project root. Defaults to AI_INFRA_ROOT or the MCP workspace root."});
    // Local JSON pointers in the nested editor schema must resolve against
    // the root inputSchema, not against its properties.spec subdocument.
    let mut legacy = spec::SCHEMA.clone();
    let mut flow: Value = serde_json::from_str(include_str!("../flow.schema.json")).unwrap();
    let defs = flow.as_object_mut().unwrap().remove("$defs").unwrap();
    for doc in [&mut legacy, &mut flow] {
        doc.as_object_mut().unwrap().remove("$schema");
    }
    let schema = json!({"type":"object","oneOf":[legacy, flow]});
    let tool = |name: &str, description: &str, properties: Value, required: Vec<&str>| {
        let mut input = json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        if matches!(name, "langgraph_plan" | "langgraph_create") {
            input["$defs"] = defs.clone();
        }
        json!({
            "name":name,"description":description,
            "inputSchema":input,
            "annotations":{"readOnlyHint":!matches!(name,"langgraph_create"|"langgraph_project_create"),"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}
        })
    };
    json!({"tools":[
        tool("langgraph_plan","Preview a Python agent from a template or visual flow_version 1 document, with graph, limits and files. Does not write.",
            json!({"project":project,"spec":schema}), vec!["spec"]),
        tool("langgraph_create","Create agents/<name> from an unchanged plan. Never overwrite local changes.",
            json!({"project":project,"spec":schema,"plan_id":{"type":"string"}}),vec!["spec","plan_id"]),
        tool("langgraph_check","Verify generated files and report local edits without running Python.",
            json!({"project":project,"name":legacy["properties"]["name"]}),vec!["name"]),
        tool("langgraph_project_inspect","Inspect an ordinary Python package statically. Discover LangGraph entries, nodes, routes, state, agent registry IDs and architecture patterns with evidence, confidence and Graphify dependencies. Does not import or modify application files.",
            json!({"project":project,"backend":{"type":"string","enum":["auto","graphify","ast","import"],"default":"auto"}}),vec![]),
        tool("langgraph_project_plan","Preview a standalone multi-file Python application from a workflow, parallel graph, LCEL chain or LangChain agent design. Includes sources, dependencies, tests and a static diagram.",
            json!({"project":project,"spec":scaffold::schema()}),vec!["spec"]),
        tool("langgraph_project_create","Create a standalone Python package in a new child directory from the exact reviewed project plan. Preserve existing files.",
            json!({"project":project,"spec":scaffold::schema(),"plan_id":{"type":"string"}}),vec!["spec","plan_id"])
    ]})
}

fn host_root(msg: &Value) -> Option<PathBuf> {
    let roots = msg.pointer("/result/roots")?.as_array()?;
    if roots.len() != 1 {
        return None;
    }
    let uri = roots[0]["uri"].as_str()?.strip_prefix("file://")?;
    let path = uri
        .strip_prefix("localhost/")
        .or_else(|| uri.strip_prefix('/'))?;
    let decoded = percent_encoding::percent_decode_str(path)
        .decode_utf8()
        .ok()?;
    Some(PathBuf::from(format!("/{decoded}")))
}

pub fn serve() -> io::Result<()> {
    let mut writer = io::stdout().lock();
    let mut send = |v: Value| {
        writeln!(writer, "{v}")?;
        writer.flush()
    };
    let mut root = None;
    let mut supports_roots = false;
    let mut requested = None;
    let mut seq = 0;
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            send(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON"}}),
            )?;
            continue;
        };
        let method = msg["method"].as_str().unwrap_or("");
        if msg.get("method").is_none()
            && requested.is_some()
            && requested.as_deref() == msg["id"].as_str()
        {
            root = host_root(&msg);
            requested = None;
            continue;
        }
        let Some(id) = msg.get("id") else {
            if supports_roots
                && matches!(
                    method,
                    "notifications/initialized" | "notifications/roots/list_changed"
                )
            {
                root = None;
                seq += 1;
                requested = Some(format!("langgraph-roots-{seq}"));
                send(json!({"jsonrpc":"2.0","id":requested,"method":"roots/list","params":{}}))?;
            }
            continue;
        };
        let params = &msg["params"];
        let result = match method {
            "initialize" => {
                supports_roots = params.pointer("/capabilities/roots").is_some();
                json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},
                    "serverInfo":{"name":"langgraph-builder","version":VERSION}})
            }
            "ping" => json!({}),
            "tools/list" => tools(),
            "tools/call" => {
                let op = params["name"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("langgraph_"))
                    .unwrap_or("");
                let res = execute(op, &params["arguments"], root.as_deref());
                let failed = res.is_err();
                let data = res.unwrap_or_else(|e| e.0);
                json!({"content":[{"type":"text","text":data.to_string()}],"structuredContent":data,"isError":failed})
            }
            _ => {
                send(
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Unknown method"}}),
                )?;
                continue;
            }
        };
        send(json!({"jsonrpc":"2.0","id":id,"result":result}))?;
    }
    Ok(())
}
