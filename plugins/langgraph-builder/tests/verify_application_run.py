"""Exercise native project entry points, task traces and merged State in Lab."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


BINARY = Path(sys.argv[1]).resolve()
ENV = {**os.environ, "AI_INFRA_LAB_PYTHON": sys.executable}


def call(root, command, *args, payload=None):
    return subprocess.run([BINARY, command, "--project", root, *args],
                          input=json.dumps(payload) if payload is not None else None,
                          text=True, capture_output=True, timeout=40, env=ENV)


def result(root, command, *args, payload=None):
    proc = call(root, command, *args, payload=payload)
    proc.check_returncode()
    return json.loads(proc.stdout)


def inspect(root, kind):
    analysis = result(root, "project-inspect", "--backend", "ast", "--json")
    graph = next(g for g in analysis["graphs"] if g["kind"] == kind and g.get("runtime_entry"))
    entry = graph["runtime_entry"]
    return dict(revision=analysis["revision"], entry=entry["entry"], factory=entry["factory"],
                factory_args=[], factory_kwargs={}, input_kind="text", input="shipping",
                environment="lab", run_id="verify-application", trusted=True)


def execute(root, request):
    proc = call(root, "application-lab-live", payload=request)
    proc.check_returncode()
    events = [json.loads(line) for line in proc.stdout.splitlines()]
    assert events[-1]["type"] == "result", events[-1]
    assert any(e["type"] == "node_start" for e in events)
    assert any(e["type"] == "state" for e in events)
    return events


def main():
    with tempfile.TemporaryDirectory() as temporary:
        workspace = Path(temporary)
        for kind, graph_kind in [("workflow", "StateGraph"), ("parallel", "StateGraph"),
                                 ("chain", "RunnableSequence"), ("agent", "LangChain agent")]:
            spec = dict(name="run-" + kind, kind=kind, provider="deepseek",
                        goal="Answer the question and use the reference tool.")
            if kind == "workflow":
                spec["steps"] = [dict(id="prepare",kind="normalize"),dict(id="answer",kind="model")]
            plan = result(workspace,"project-plan","--spec","-","--json",payload=spec)
            root = Path(result(workspace,"project-create","--spec","-","--plan-id",plan["plan_id"],"--json",payload=spec)["target"])
            events = execute(root, inspect(root, graph_kind))
            terminal = events[-1]["data"]
            assert terminal["status"] == "completed"
            if kind == "parallel":
                starts = [e["node"] for e in events if e["type"] == "node_start"]
                assert "facts" in starts and "policy" in starts
                assert len(terminal["state"]["reviews"]) == 2
            if kind == "agent":
                assert any(e.get("node") == "tools" for e in events if e["type"] == "node_start")
            if kind == "chain":
                assert terminal["output"] and len([e for e in events if e["type"] == "node_start"]) == 3
            print(kind, "OK")
        root = workspace / "custom"
        root.mkdir()
        (root / "nodes.py").write_text('def count(state):\n    return {"counter":state.get("counter",0)+1}\ndef route(state):\n    return "again" if state["counter"]<3 else "done"\n')
        (root / "graph.py").write_text('''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt
from langgraph.checkpoint.memory import InMemorySaver
from nodes import count, route
class State(TypedDict, total=False):
    question: str
    counter: int
    approval: str
child=StateGraph(State)
child.add_node(count)
child.add_edge(START,"count")
child.add_conditional_edges("count",route,{"again":"count","done":END})
subgraph=child.compile()
def approve(state):
    return {"approval":interrupt({"counter":state["counter"]})}
builder=StateGraph(State)
builder.add_node("nested",subgraph)
builder.add_node("approve",approve)
builder.add_edge(START,"nested")
builder.add_edge("nested","approve")
builder.add_edge("approve",END)
graph=builder.compile(checkpointer=InMemorySaver())
''')
        analysis=result(root,"project-inspect","--backend","ast","--json")
        request=inspect(root,"StateGraph")
        request.update(entry="graph:graph",revision=analysis["revision"],factory=False)
        store=workspace/"session"
        store.mkdir(mode=0o700)
        ENV["AI_INFRA_APPLICATION_SESSION"]=str(store)
        events=execute(root,request)
        visits=[e for e in events if e["type"]=="node_start" and e["node"]=="count"]
        assert len(visits)==3 and all(e["scope"] for e in visits)
        assert len({e["task_id"] for e in visits})==3
        assert events[-1]["data"]["status"]=="waiting"
        assert any(e["type"]=="interrupt" for e in events)
        # Resume at the first finished iteration inside the subgraph. Its
        # router sees the edit and returns directly to the outer gate.
        point=next(e for e in events if e["type"]=="checkpoint" and e["scope"] and e.get("step")==1)
        fork=dict(parent_id=request["run_id"],checkpoint_id=point["checkpoint_id"],
                  scope=point["scope"],patch={"counter":9})
        child=execute(root,{**request,"fork":fork,"run_id":"nested-branch"})
        assert [e["node"] for e in child if e["type"]=="node_start"]==["nested","approve"], [(e.get("node"),e.get("state")) for e in child if e["type"] in ("node_start","state")]
        assert child[-1]["data"]["status"]=="waiting"
        assert child[-1]["data"]["state"]["counter"]==9
        again=execute(root,{**request,"fork":{**fork,"patch":{"counter":2}},"run_id":"nested-again"})
        assert [e["node"] for e in again if e["type"]=="node_start"]==["nested","count","approve"]
        assert events[-1]["data"]["state"]["counter"]==3
        print("nested branch, conditional loop and parent interrupt OK")
        (root/"nodes.py").write_text('raise RuntimeError("stale code must never execute")\n')
        stale=call(root,"application-lab-live",payload=request)
        assert stale.returncode!=0 and "STALE_APPLICATION" in stale.stderr and not stale.stdout
        print("subgraph loop, interrupt and stale revision OK")


if __name__ == "__main__":
    main()
