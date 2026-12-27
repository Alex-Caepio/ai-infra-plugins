"""Run against an existing agent-service-toolkit checkout, without importing it."""
import argparse
import ast
import json
from pathlib import Path
import subprocess

EXPECTED = {
    "chatbot": "functional",
    "research-assistant": "react",
    "rag-assistant": "agentic-rag",
    "command-agent": "router",
    "bg-task-agent": "background",
    "langgraph-supervisor-agent": "supervisor",
    "langgraph-supervisor-hierarchy-agent": "hierarchical-supervisor",
    "interrupt-agent": "human-in-the-loop",
    "knowledge-base-agent": "rag",
    "github-mcp-agent": "mcp",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("project", type=Path)
    parser.add_argument("--backend", choices=["graphify", "ast"], default="graphify")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    root = args.project.resolve()
    tree = ast.parse((root/"src/agents/agents.py").read_bytes())
    # Extract the expected set independently, including any newly registered agent.
    registry = next(stmt.value for stmt in tree.body if isinstance(stmt, ast.AnnAssign)
                    and isinstance(stmt.target, ast.Name) and stmt.target.id == "agents")
    names = [ast.literal_eval(k) for k in registry.keys]
    assert set(names) == EXPECTED.keys(), ("Update expectations for this revision", names)
    cmd = [str(args.binary.resolve())]
    if args.binary.name == "ai-infra-mod":
        cmd.append("langgraph")
    run = subprocess.run(cmd + ["project-inspect", "--project", str(root), "--backend", args.backend, "--json"],
                         check=True, capture_output=True, timeout=100)
    data = json.loads(run.stdout)
    assert data["index"]["engine"] == args.backend, data["index"]
    assert not data["limited"]
    agents = {}
    for graph in data["graphs"]:
        for name in graph.get("registry_ids", []):
            assert name not in agents
            agents[name] = graph
    assert agents.keys() == EXPECTED.keys(), agents.keys()
    report = dict(project=root.name, revision=data["revision"], index=data["index"],
                  graphs=len(data["graphs"]), registered=len(names), agents={})
    for name in names:
        graph = agents[name]
        a = graph["architecture"]
        assert a["primary"] == EXPECTED[name], (name, a)
        patterns = {p["id"]: p for p in a["patterns"]}
        assert a["primary"] in patterns
        nodes = {n["id"]: n["role"] for n in graph["nodes"]}
        for pattern in patterns.values():
            assert pattern["confidence"] in ("high", "medium", "low")
            assert set(pattern["nodes"]) <= nodes.keys()
            assert pattern["evidence"]
            for ev in pattern["evidence"]:
                path = (root / ev["path"]).resolve()
                assert path.is_relative_to(root) and 1 <= ev["line"] <= len(path.read_bytes().splitlines())
        if name == "command-agent":
            assert {e["target"] for e in graph["edges"] if e["source"] == "node_a"} == {"node_b", "node_c"}
        if name == "research-assistant":
            assert {"guardrails", "tool-calling", "cycle"} <= patterns.keys()
            assert "rag" not in patterns and a["metrics"]["tools_min"] == 2
        if name == "github-mcp-agent":
            assert graph.get("inspection_only") and not graph["runtime_entry"]
        if "supervisor" in name:
            assert list(nodes.values()).count("supervisor") == (2 if "hierarchy" in name else 1)
        print(name, a["primary"], patterns[a["primary"]]["confidence"])
        report["agents"][name] = dict(kind=graph["kind"], analysis=a, nodes=nodes,
                                      edges=[{k:e[k] for k in ("source","target","kind")} for e in graph["edges"]],
                                      partial=graph["partial"], inspection_only=bool(graph.get("inspection_only")))
    if args.report:
        args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2)+"\n")
    print(f"{len(agents)} of {len(names)} registry entries verified using {args.backend}")


if __name__ == "__main__":
    main()
