"""Instrument a trusted, revision-pinned Python application without rewriting it."""
import ast
import asyncio
from collections.abc import Mapping
from contextlib import redirect_stdout, redirect_stderr
import importlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import re
import sys
import threading
import time

# Only this writer is used for the NDJSON protocol. Native stdout/stderr is
# suppressed by the parent if it violates the protocol.
OUTPUT = sys.stdout
SECRET = ""
DATABASE_SECRETS = []
TRACE_STORE = None
LOCK = threading.Lock()
SEQUENCE = 0
TOOL_FIELD_LIMIT = 16384
SENSITIVE_TOOL_FIELD = re.compile(
    r"(?:api|access|private|signing|auth|encryption)[\W_]*key|token|password|passwd|passphrase|secret|"
    r"credential|authorization|cookie|header|database[\W_]*url|reasoning|thinking|"
    r"(?:^|[\W_])(?:key|auth|pwd|bearer|dsn)(?:$|[\W_])", re.I)
ASSIGNMENT = re.compile(r"""(?:^|[^\w.-])([\w.-]+)['"]?\s*[:=]""")
CREDENTIAL = re.compile(r"\b(?:Bearer|Basic)\s+\S+|://[^\s/@]+@|-----BEGIN [^-]*PRIVATE KEY-----", re.I)


def scrub(value, maximum=16000):
    text = str(value)
    if SECRET:
        text = text.replace(SECRET, "[redacted]")
    for secret in DATABASE_SECRETS:
        if secret:
            text = text.replace(secret, "[redacted]")
    text = re.sub(r"postgres(?:ql)?://[^\s]+", "[redacted PostgreSQL URL]", text)
    text = re.sub(r"sk-[A-Za-z0-9_-]{16,}", "[redacted]", text)
    return text if len(text) <= maximum else text[:maximum] + "…"


def message_text(content):
    if isinstance(content,str):
        return scrub(content)
    if isinstance(content,list):
        return scrub("".join(
            item if isinstance(item,str) else item.get("text","")
            for item in content
            if isinstance(item,str) or isinstance(item,dict) and item.get("type") in ("text","output_text")
        ))
    return ""


def tool_text(text):
    # ToolMessage content can contain serialized JSON, header lines or query
    # strings. Do not copy opaque credential-bearing text into any trace event.
    if CREDENTIAL.search(text) or any(SENSITIVE_TOOL_FIELD.search(m[1]) for m in ASSIGNMENT.finditer(text)):
        return "[redacted]"
    return text


def safe(value, depth=0, tool_budget=None):
    if tool_budget is not None:
        # Bound work before expanding nested collections, even with repeated
        # references. The serialized byte limit is checked separately.
        tool_budget[0]-=len(value)+2 if isinstance(value,str) else 32
        if tool_budget[0]<0:
            raise OverflowError
    if depth>7:
        return "[depth limit]"
    if value is None or isinstance(value,(bool,int)):
        return value
    if isinstance(value,float):
        return value if value==value and abs(value)!=float("inf") else None
    if isinstance(value,str):
        return tool_text(scrub(value)) if tool_budget is not None else scrub(value)
    from langchain_core.messages import BaseMessage
    if isinstance(value,BaseMessage):
        result={"type":value.type,"content":message_text(value.content)}
        if tool_budget is not None or value.type=="tool":
            result["content"]=tool_text(result["content"])
        if getattr(value,"name",None):
            result["name"]=scrub(value.name,200)
        if getattr(value,"tool_calls",None):
            result["tool_calls"]=[{"name":scrub(call.get("name",""),200),"id":scrub(call.get("id",""),200)}
                                  for call in value.tool_calls[:30]]
        return result
    if isinstance(value,Mapping):
        result={}
        for index,(key,item) in enumerate(value.items()):
            if index>=160:
                result["…"]="[item limit]"
                break
            field=key if isinstance(key,(str,int)) else type(key).__name__
            key=scrub(field,200)
            # LangGraph also embeds native ToolCall dictionaries in task
            # inputs. Apply the same preview there without masking user State.
            if tool_budget is None and key=="args" and value.get("type")=="tool_call":
                result[key]=tool_preview(item)
                continue
            if tool_budget is not None:
                key=tool_text(key)
                sensitive=SENSITIVE_TOOL_FIELD.search(str(field))
            else:
                lower=key.lower().replace("-","_")
                sensitive=lower in ("api_key","apikey","authorization","password","secret","access_token","refresh_token","private_key","reasoning_content","reasoning","thinking") or lower.endswith(("_api_key","_password","_secret"))
            result[key]="[redacted]" if sensitive else safe(item,depth+1,tool_budget)
        return result
    if isinstance(value,(list,tuple)):
        items=[safe(item,depth+1,tool_budget) for item in value[:160]]
        if len(value)>160:
            items.append("[item limit]")
        return items
    # Pydantic State schema instances are commonly returned by Graph API.
    # Only public fields, not private attributes or arbitrary repr methods.
    from pydantic import BaseModel
    if isinstance(value,BaseModel):
        return safe({k:v for k,v in vars(value).items() if not k.startswith("_")},depth+1,tool_budget)
    return "["+type(value).__name__+"]"


def tool_args(inputs, input_str):
    # LangChain filters injected arguments out of inputs. Even an empty dict
    # takes precedence over the string representation.
    if inputs is not None:
        return inputs
    if isinstance(input_str,str) and input_str.lstrip().startswith(("{","[")):
        if len(input_str)>TOOL_FIELD_LIMIT:
            return "[event size limit]"
        try:
            try:
                parsed=json.loads(input_str)
            except json.JSONDecodeError:
                parsed=ast.literal_eval(input_str)
        except (ValueError,SyntaxError,RecursionError,OverflowError):
            return "[redacted]"
        if isinstance(parsed,dict):
            return parsed
        return {"input":parsed}
    return {"input":input_str}


def tool_preview(value):
    try:
        preview=safe(value,tool_budget=[TOOL_FIELD_LIMIT])
        if len(json.dumps(preview,ensure_ascii=False).encode())<=TOOL_FIELD_LIMIT:
            return preview
    except (OverflowError,ValueError,TypeError):
        pass
    return "[event size limit]"


def event_data(kind, fields):
    global SEQUENCE
    SEQUENCE+=1
    event={"type":kind,"seq":SEQUENCE,"time_ms":int(time.time()*1000)}
    tool=fields.get("call_kind")=="tool"
    event.update({k:tool_preview(v) if tool and k in ("args","output") else safe(v) for k,v in fields.items()})
    if len(json.dumps(event,ensure_ascii=False).encode())>1024*1024:
        for field in ("state","input","args","update","output","data"):
            if field in event:
                event[field]="[event size limit]"
    return event


def write_event(event):
    OUTPUT.write(json.dumps(event,ensure_ascii=False,separators=(",",":"),allow_nan=False)+"\n")
    OUTPUT.flush()


def emit(kind, **fields):
    with LOCK:
        event=event_data(kind,fields)
        if TRACE_STORE is not None:
            TRACE_STORE.append(event)
        write_event(event)


def terminal(status, result, pending=(), error=None):
    with LOCK:
        event=event_data("error",{"code":error,"error":result}) if error else event_data("result",{"data":result})
        if TRACE_STORE is None or TRACE_STORE.finish(status,event,list(pending),error):
            write_event(event)
        else:
            write_event(event_data("result",{"data":{"status":"paused"}}))


def lab_audit(event,args):
    if event in ("socket.connect","socket.getaddrinfo","socket.gethostbyname","socket.gethostbyaddr",
                 "socket.getnameinfo","subprocess.Popen","os.system","os.posix_spawn","os.exec"):
        raise PermissionError("External networking and subprocesses are disabled by the Python Lab guard")


def install_model_adapters(req):
    """Select the run's model while leaving prompts, tools and graph logic intact."""
    from langchain_core.language_models.chat_models import BaseChatModel
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
    from langchain_core.outputs import ChatGeneration, ChatResult
    from langchain_core.utils.function_calling import convert_to_openai_tool

    class LabModel(BaseChatModel):
        lab_tools: list = []

        def __init__(self,*args,**kwargs):
            super().__init__()

        @property
        def _llm_type(self):
            return "application-lab"

        def bind_tools(self,tools,*,tool_choice=None,**kwargs):
            schemas=[]
            for tool in tools:
                try:
                    schemas.append(convert_to_openai_tool(tool))
                except (TypeError,ValueError):
                    continue
            return self.model_copy(update={"lab_tools":schemas})

        def _get_invocation_params(self,*args,**kwargs):
            # Providers expose their tools to model callbacks. Keep the same
            # contract for the offline model without including schema details.
            params=super()._get_invocation_params(*args,**kwargs)
            if self.lab_tools:
                params["tools"]=[{"name":name} for name in tool_names(self.lab_tools)]
            return params

        def _generate(self,messages,stop=None,run_manager=None,**kwargs):
            index=max((i for i,m in enumerate(messages) if isinstance(m,HumanMessage)),default=-1)
            question=message_text(messages[index].content) if index>=0 else ""
            results=[m for m in messages[index+1:] if isinstance(m,ToolMessage)]
            if self.lab_tools and not results:
                function=self.lab_tools[0].get("function",{})
                schema=function.get("parameters",{})
                values={}
                supported=True
                for name in schema.get("required",[]):
                    field=schema.get("properties",{}).get(name,{})
                    if "enum" in field and field["enum"]:
                        values[name]=field["enum"][0]
                    elif field.get("type")=="string":
                        values[name]=question
                    elif field.get("type")=="integer":
                        values[name]=1
                    elif field.get("type")=="number":
                        values[name]=1.0
                    elif field.get("type")=="boolean":
                        values[name]=False
                    elif field.get("type")=="array":
                        values[name]=[]
                    else:
                        supported=False
                if supported and function.get("name"):
                    message=AIMessage(content="",tool_calls=[dict(name=function["name"],args=values,id="lab-tool-call",type="tool_call")])
                    return ChatResult(generations=[ChatGeneration(message=message)])
            answer="Offline: "+question
            if results:
                answer+=" | "+message_text(results[-1].content)
            return ChatResult(generations=[ChatGeneration(message=AIMessage(content=answer))])

    os.environ["APP_PROVIDER"]="fake" if req["mode"]=="lab" else "deepseek"
    os.environ["LANGSMITH_TRACING"]="false"
    os.environ["LANGCHAIN_TRACING_V2"]="false"
    if req["mode"]=="lab":
        if req.get("isolation") in ("python-audit","postgres-lab"):
            sys.addaudithook(lab_audit)
        adapter=LabModel
        os.environ["APP_MODEL"]="offline"
    else:
        from langchain_deepseek import ChatDeepSeek
        os.environ["DEEPSEEK_API_KEY"]=SECRET
        os.environ["APP_MODEL"]=req["model"]

        class SelectedDeepSeek(ChatDeepSeek):
            def __init__(self,*args,**kwargs):
                common={name:kwargs[name] for name in ("temperature","max_tokens","top_p","stop","streaming") if name in kwargs}
                # Subagents and checkpoint restores can reconstruct AIMessage
                # from public content alone. Match the generated agent client
                # so the next turn never needs hidden provider reasoning.
                super().__init__(model=req["model"],api_key=SECRET,timeout=30,max_retries=2,
                                 extra_body={"thinking":{"type":"disabled"}},**common)

        adapter=SelectedDeepSeek

    # These are the standard LangChain provider entry points. Project-specific
    # SDK clients and arbitrary local code keep their original implementations.
    for module_name,attrs in (
        ("langchain_deepseek",("ChatDeepSeek",)),
        ("langchain_deepseek.chat_models",("ChatDeepSeek",)),
        ("langchain_openai",("ChatOpenAI",)),
        ("langchain_openai.chat_models",("ChatOpenAI",)),
        ("langchain_openai.chat_models.base",("ChatOpenAI",)),
        ("langchain_ollama",("ChatOllama",)),
        ("langchain_anthropic",("ChatAnthropic",)),
    ):
        try:
            module=importlib.import_module(module_name)
        except ImportError:
            continue
        for attr in attrs:
            if hasattr(module,attr):
                setattr(module,attr,adapter)
    def selected_model(*args,**kwargs):
        return adapter(*args,**kwargs)
    for module_name in ("langchain.chat_models","langchain.chat_models.base","langchain.agents.factory"):
        try:
            module=importlib.import_module(module_name)
        except ImportError:
            continue
        if hasattr(module,"init_chat_model"):
            module.init_chat_model=selected_model


def load_entry(source,req):
    module_name,symbol=req["entry"].split(":")
    parts=module_name.split(".")
    expected=[]
    for base in (source/"src",source):
        candidate=base.joinpath(*parts)
        for file in (candidate.with_suffix(".py"),candidate/"__init__.py"):
            if file.is_file():
                expected.append(file.resolve())
    if len(expected)!=1:
        raise ValueError("Selected entry module is missing or ambiguous in the reviewed source")
    sys.path[:0]=[str(source/"src"),str(source)]
    module=importlib.import_module(module_name)
    actual=Path(getattr(module,"__file__","")).resolve()
    if actual!=expected[0]:
        raise ValueError("The entry resolved outside the reviewed source snapshot")
    value=getattr(module,symbol)
    return value


async def make_entry(source,req):
    target=load_entry(source,req)
    if req["factory"]:
        inspect.signature(target).bind(*req["factory_args"],**req["factory_kwargs"])
        target=target(*req["factory_args"],**req["factory_kwargs"])
        if inspect.isawaitable(target):
            target=await target
    return target


def graph_input(target,req,is_graph):
    if req["input_kind"]=="json":
        return req["input"]
    question=req["input"]
    properties,required={},set()
    try:
        input_model=target.get_input_schema()
        fields=getattr(input_model,"model_fields",{})
        properties=dict(fields)
        required={name for name,field in fields.items() if field.is_required()}
        if not properties or set(properties)=={"root"}:
            schema=input_model.model_json_schema()
            if "$ref" in schema:
                schema=schema.get("$defs",{}).get(schema["$ref"].split("/")[-1],schema)
            properties=schema.get("properties",{})
            required=set(schema.get("required",[]))
    except (AttributeError,TypeError,ValueError):
        pass
    if is_graph and not properties:
        properties={name:None for name in getattr(target,"channels",{}) if not name.startswith(("__","branch:","join:"))}
    if is_graph and "messages" in properties:
        mapped={"messages":[{"role":"user","content":question}]}
    else:
        name=next((key for key in ("question","input","text","query","prompt","message") if key in properties),None)
        if name:
            mapped={name:question}
        elif properties:
            raise ValueError("This entry needs explicit JSON input: "+", ".join(properties)[:500])
        else:
            return question
    # Generated application chains use their own instruction, not a new
    # prompt supplied by the runner. Other required inputs belong in JSON.
    if "instruction" in properties:
        package=req["entry"].split(":")[0].split(".")[0]
        config=sys.modules.get(package+".config")
        instruction=getattr(config,"INSTRUCTION",None) if config else None
        if isinstance(instruction,str):
            mapped["instruction"]=instruction
    if required.difference(mapped):
        raise ValueError("Required input fields: "+", ".join(sorted(required.difference(mapped))))
    return mapped


def tool_names(tools):
    """Expose names only. Provider schemas may contain credentials and prompts."""
    if not isinstance(tools,(list,tuple)):
        return []
    names={}
    for tool in tools[:160]:
        if isinstance(tool,dict):
            tool=tool.get("function",tool)
            tool=tool.get("name") if isinstance(tool,dict) else None
        if (isinstance(tool,str) and re.fullmatch(r"[\w.:-]{1,160}",tool)
                and scrub(tool)==tool):
            names[tool]=None
    return list(names)


def graph_map(target,is_graph):
    if is_graph:
        from langchain_core.language_models import BaseChatModel
        from langgraph.pregel import Pregel
        # get_graph() can omit destinations created by Command and Send. It
        # describes possibilities, never proof that a particular route ran.
        try:
            drawable=target.get_graph()
        except Exception:
            drawable=None
        bindings=getattr(target,"nodes",{})
        ids=list(dict.fromkeys([*(drawable.nodes if drawable else ()),*bindings]))
        nodes=[]
        truncated=not drawable or len(ids)>160
        budget=320
        for name in ids[:160]:
            if not isinstance(name,str) or len(name)>240:
                truncated=True
                continue
            node=dict(id=name,label=name)
            binding=bindings.get(name)
            bound=getattr(binding,"bound",None)
            descriptor=drawable.nodes.get(name) if drawable else None
            registered=(descriptor.metadata or {}).get("__tools") if descriptor else None
            if registered is None and type(bound).__module__=="langgraph.prebuilt.tool_node":
                registered=list(bound.tools_by_name)
            if isinstance(registered,(list,tuple)):
                node["role"]="tools"
                names=tool_names(registered)
                node["tools"]=names[:budget]
                budget-=len(node["tools"])
                truncated|=len(registered)>len(node["tools"])
            elif isinstance(bound,BaseChatModel):
                node["role"]="model"
            elif isinstance(bound,Pregel) or getattr(binding,"subgraphs",None):
                node.update(kind="subgraph",role="agent")
            nodes.append(node)
        ids={n["id"] for n in nodes}
        edges=[]
        for edge in drawable.edges if drawable else ():
            if len(edges)>=160:
                truncated=True
                break
            if edge.source in ids and edge.target in ids:
                edges.append(dict(source=edge.source,target=edge.target,
                                  kind="conditional" if edge.conditional else "edge"))
        return dict(nodes=nodes,edges=edges,truncated=truncated)
    steps=getattr(target,"steps",None)
    if isinstance(steps,list):
        nodes=[dict(id=f"step-{i}",label=step.get_name()) for i,step in enumerate(steps[:120],1)]
        return dict(nodes=nodes,edges=[dict(source=a["id"],target=b["id"],kind="edge") for a,b in zip(nodes,nodes[1:])])
    return dict(nodes=[dict(id="runnable",label=target.get_name())],edges=[])


def trace_handler():
    from langchain_core.callbacks import BaseCallbackHandler
    from langgraph.errors import ParentCommand
    from langgraph.types import Command, Send
    calls={}
    chains={}
    routes={}
    parents={}
    handoffs={}
    lock=threading.Lock()

    class Trace(BaseCallbackHandler):
        def on_chain_start(self,serialized,inputs,*,run_id,metadata=None,**kwargs):
            # Task results in the public stream carry State writes, but no
            # Command.goto. Pair callbacks by task ID, never by arrival order.
            meta=metadata or {}
            ns=meta.get("langgraph_checkpoint_ns")
            if not isinstance(ns,str) or not ns:
                return
            path=meta.get("langgraph_path")
            parts=ns.split("|")
            task_id=parts[-1].rpartition(":")[2]
            with lock:
                chains[run_id]=(task_id,parts)
                if (isinstance(path,(tuple,list)) and len(path)>=4 and path[0]=="__pregel_push"
                        and path[-1] is True and len(parts)>1):
                    # A Functional API @task may start within the same
                    # superstep as its caller, alongside other sibling tasks.
                    parents[task_id]=parts[-2].rpartition(":")[0]

        def capture_routes(self,run_id,outputs,handoff=False):
            with lock:
                task=chains.pop(run_id,None)
                if not task:
                    return
                task_id,parts=task
                for item in outputs[:160] if isinstance(outputs,(tuple,list)) else (outputs,):
                    if not isinstance(item,(Command,Send)):
                        continue
                    owner=task_id
                    if isinstance(item,Command) and item.graph==Command.PARENT:
                        if len(parts)<2:
                            continue
                        owner=parts[-2].rpartition(":")[2]
                        if handoff:
                            child=parts[-1].rpartition(":")[0]
                            handoffs.setdefault(owner,{})[task_id]=(tuple(parts[:-1]),child)
                    goto=item.goto if isinstance(item,Command) else item
                    for target in goto[:160] if isinstance(goto,(list,tuple)) else (goto,):
                        if isinstance(target,Send):
                            target=target.node
                        if isinstance(target,str) and len(target)<=240:
                            routes.setdefault(owner,set()).add(target)

        def on_chain_end(self,outputs,*,run_id,**kwargs):
            self.capture_routes(run_id,outputs)

        def on_chain_error(self,error,*,run_id,**kwargs):
            if isinstance(error,ParentCommand) and error.args:
                self.capture_routes(run_id,error.args[0],handoff=True)
                return
            with lock:
                chains.pop(run_id,None)

        def task_evidence(self,task_id):
            with lock:
                return parents.pop(task_id,None),routes.pop(task_id,()),handoffs.pop(task_id,{})

        def begin(self,kind,name,run_id,metadata=None,**details):
            meta=metadata or {}
            scope=str(meta.get("langgraph_checkpoint_ns","")).split("|") if meta.get("langgraph_checkpoint_ns") else []
            node=meta.get("langgraph_node")
            with lock:
                calls[str(run_id)]=(kind,node,scope,name)
            emit("call_start",call_id=str(run_id),call_kind=kind,node=node,scope=scope,name=name,**details)

        def finish(self,run_id,error=None,output=None):
            with lock:
                start=calls.pop(str(run_id),None)
            if start:
                kind,node,scope,name=start
                emit("call_end",call_id=str(run_id),call_kind=kind,node=node,scope=scope,name=name,
                     error=type(error).__name__ if error is not None else None,output=output)

        def on_chat_model_start(self,serialized,messages,*,run_id,metadata=None,**kwargs):
            name=(serialized or {}).get("name") or "chat model"
            params=kwargs.get("invocation_params") or {}
            self.begin("model",name,run_id,metadata,tools=tool_names(params.get("tools")))

        def on_llm_start(self,serialized,prompts,*,run_id,metadata=None,**kwargs):
            self.begin("model",(serialized or {}).get("name") or "model",run_id,metadata)

        def on_llm_end(self,response,*,run_id,**kwargs):
            self.finish(run_id)

        def on_llm_error(self,error,*,run_id,**kwargs):
            self.finish(run_id,error)

        def on_tool_start(self,serialized,input_str,*,run_id,metadata=None,inputs=None,**kwargs):
            self.begin("tool",(serialized or {}).get("name") or "tool",run_id,metadata,
                       args=tool_args(inputs,input_str))

        def on_tool_end(self,output,*,run_id,**kwargs):
            self.finish(run_id,output=output)

        def on_tool_error(self,error,*,run_id,**kwargs):
            self.finish(run_id,error)

    return Trace()


class ScopeRoutes:
    """Track only edges justified by this invocation's scheduler and callbacks."""
    def __init__(self,target):
        self.target=target
        builder=getattr(target,"builder",None)
        self.explicit=getattr(builder,"edges",())
        self.joins=getattr(builder,"waiting_edges",())
        self.step=None
        self.previous={}
        self.finished={}
        self.pending={}

    def start(self,name,step,triggers):
        if not isinstance(step,int):
            return []
        if self.step!=step:
            self.previous=self.finished if self.step==step-1 else {}
            self.finished={}
            self.step=step
        if "__pregel_push" in triggers and self.target is not None and name not in self.target.nodes:
            # An @task is not a named StateGraph destination. The actual
            # caller is available from its callback by node_end.
            return []
        sources={src for src,targets in self.previous.items()
                 if name in targets or (src,name) in self.explicit}
        for starts,end in self.joins:
            if end==name and set(starts)<=self.pending.get((starts,end),set()):
                sources.update(starts)
                self.pending.pop((starts,end))
        # A normal StateGraph scheduler channel names the *destination*,
        # not the sender. A sole predecessor is conclusive. Two unrelated
        # parallel tasks must never be connected by chronological proximity.
        if not sources and len(self.previous)==1:
            sources.update(self.previous)
        if not sources and ("__start__" in triggers or step==1 and not self.previous):
            sources.add("__start__")
        return sorted(sources)

    def finish(self,name,targets,parent=None):
        if parent:
            return
        self.finished.setdefault(name,set()).update(targets)
        for starts,end in self.joins:
            if name in starts:
                self.pending.setdefault((starts,end),set()).add(name)


async def stream_graph(target,value,config,durable=False):
    latest={}
    interrupts={}
    active_tasks={}
    routes={():ScopeRoutes(target)}
    handler=next((cb for cb in config.get("callbacks",[]) if hasattr(cb,"task_evidence")),None)

    def scope_routes(scope):
        key=tuple(scope)
        if key not in routes:
            parent=scope_routes(scope[:-1]).target
            child=None
            if parent is not None:
                from langgraph.pregel import Pregel
                name=scope[-1].rpartition(":")[0]
                # Only a child already registered on a compiled graph can
                # provide a declaration. Dynamically constructed inner graphs
                # remain visible through their actual scoped task events.
                proc=parent.nodes.get(name)
                nested=getattr(proc,"subgraphs",None)
                if nested and isinstance(nested[0],Pregel):
                    child=nested[0]
                    emit("runtime_graph",scope=scope,graph=graph_map(child,True))
            routes[key]=ScopeRoutes(child)
        return routes[key]

    def paused(scope,items,node=None):
        # updates/values carry Interrupt objects, debug.task_result carries
        # dicts for the same IDs and also identifies the interrupted node.
        for item in items or []:
            if isinstance(item,dict) and "id" in item and "value" in item:
                ident,payload=str(item["id"]),item["value"]
            else:
                ident,payload=str(getattr(item,"id","interrupt")),getattr(item,"value",item)
            key=(tuple(scope),ident)
            if node or key not in interrupts:
                interrupts[key]=(node,payload)

    kwargs={"durability":"sync"} if durable else {}
    # Debug wraps the existing task/checkpoint payloads with the scheduler
    # step. Never forward the wrapper's metadata or raw checkpoint values.
    modes=["debug","updates","values","messages"]
    async for event in target.astream(value,config=config,
                                      stream_mode=modes,
                                      subgraphs=True,version="v2",**kwargs):
        scope=list(event.get("ns",()))
        kind=event.get("type")
        data=event.get("data")
        step=None
        if kind=="debug":
            step=data.get("step")
            kind={"checkpoint":"checkpoints","task":"tasks","task_result":"tasks"}.get(data.get("type"))
            data=data.get("payload")
        path=scope_routes(scope)
        if kind=="tasks" and isinstance(data,dict):
            name=data.get("name")
            task_id=data.get("id")
            task_key=(tuple(scope),name)
            running=active_tasks.setdefault(task_key,[])
            if "result" in data or "error" in data or "interrupts" in data:
                item=data.get("error")
                err=type(item).__name__ if item else None
                parent,targets,handoffs=handler.task_evidence(task_id) if handler else (None,(),{})
                if not err and not data.get("interrupts"):
                    # LangGraph unwinds an inner Command.PARENT without a
                    # task_result. Close only the matching still-open child
                    # after the enclosing task has handled that exact command.
                    for child_id,child_key in handoffs.items():
                        pending=active_tasks.get(child_key,[])
                        if child_id in pending:
                            pending.remove(child_id)
                            sub,child=child_key
                            emit("node_end",scope=list(sub),node=child,task_id=child_id,update=None,
                                 error=None,interrupted=False,step=routes[sub].step,handoff=True)
                    path.finish(name,targets,parent)
                emit("node_end",scope=scope,node=name,task_id=task_id,update=data.get("result"),
                     error=err,interrupted=bool(data.get("interrupts")),step=step,
                     **({"sources":[parent]} if parent else {}))
                if task_id in running:
                    running.remove(task_id)
                paused(scope,data.get("interrupts"),name)
            else:
                running.append(task_id)
                triggers=data.get("triggers",())
                emit("node_start",scope=scope,node=name,task_id=task_id,input=data.get("input"),
                     triggers=triggers,step=step,sources=path.start(name,step,triggers))
        elif kind=="updates" and isinstance(data,dict):
            cached=bool((data.get("__metadata__") or {}).get("cached"))
            for name,update in data.items():
                if name=="__interrupt__":
                    paused(scope,update)
                elif name!="__metadata__":
                    emit("node_update",scope=scope,node=name,update=update,cached=cached)
                    running=active_tasks.get((tuple(scope),name),[])
                    if cached and len(running)==1:
                        # LangGraph emits task starts even for restored pending
                        # writes, but intentionally omits the corresponding end.
                        path.finish(name,())
                        emit("node_end",scope=scope,node=name,task_id=running.pop(),update=update,
                             error=None,cached=True,interrupted=False)
        elif kind=="values":
            if not scope:
                latest=data
            # A pause repeats the previous values before the interrupted
            # task ends. Treating it as a commit fabricates a completed step.
            if not event.get("interrupts"):
                emit("state",scope=scope,state=data)
            paused(scope,event.get("interrupts"))
        elif kind=="checkpoints" and durable and isinstance(data,dict):
            conf=data.get("config") or {}
            emit("checkpoint",scope=scope,checkpoint_id=conf.get("configurable",{}).get("checkpoint_id"),
                 next=data.get("next",[]),step=data.get("metadata",{}).get("step"),
                 fork_checkpoint=data.get("metadata",{}).get("fork_checkpoint"))
        elif kind=="messages" and isinstance(data,(list,tuple)) and len(data)==2:
            message,meta=data
            from langchain_core.messages import AIMessage,AIMessageChunk
            if isinstance(message,(AIMessage,AIMessageChunk)):
                text=message_text(message.content)
                if text:
                    emit("token",scope=scope,node=meta.get("langgraph_node"),text=text)
    for (scope,ident),(node,payload) in interrupts.items():
        emit("interrupt",scope=list(scope),node=node,interrupt_id=ident,value=payload)
    return dict(status="waiting" if interrupts else "completed",state=latest,interrupts=len(interrupts))


async def stream_runnable(target,value,config):
    root_id=None
    steps={}
    output=None
    async for event in target.astream_events(value,config=config,version="v2"):
        event_type=event.get("event","")
        run_id=event.get("run_id")
        parents=event.get("parent_ids",[])
        data=event.get("data",{})
        if root_id is None and not parents:
            root_id=run_id
        node=None
        if root_id==run_id and not hasattr(target,"steps"):
            node="runnable"
        elif parents==[root_id]:
            for tag in event.get("tags",[]):
                if tag.startswith("seq:step:") and tag[9:].isdigit():
                    node="step-"+tag[9:]
                    break
        if event_type.endswith("_start") and node:
            steps[run_id]=node
            emit("node_start",node=node,scope=[],task_id=str(run_id),input=data.get("input"),triggers=[])
        if event_type=="on_chat_model_stream":
            chunk=data.get("chunk")
            text=message_text(getattr(chunk,"content",""))
            if text:
                emit("token",scope=[],node=node or next((steps[p] for p in reversed(parents) if p in steps),None),text=text)
        if event_type.endswith("_end"):
            if node:
                emit("node_end",node=node,scope=[],task_id=str(run_id),update=data.get("output"),error=None)
                emit("state",scope=[],state={"output":data.get("output"),"step":node})
            if run_id==root_id:
                output=data.get("output")
    return dict(status="completed",output=output,state={"output":output})



def checkpointed_runnable(target,saver):
    """Materialize Runnable stages at explicit durable graph boundaries."""
    from typing import Any, TypedDict
    from langgraph.graph import StateGraph, START, END
    class State(TypedDict):
        value: Any
    stages=getattr(target,"steps",None)
    stages=stages if isinstance(stages,list) else [target]
    builder=StateGraph(State)
    previous=START
    def callback(stage):
        from langchain_core.runnables import RunnableConfig
        async def invoke(state: State, config: RunnableConfig):
            return {"value":await stage.ainvoke(state["value"],config=config)}
        return invoke
    for index,stage in enumerate(stages,1):
        name=f"step-{index}" if hasattr(target,"steps") else "runnable"
        builder.add_node(name,callback(stage))
        builder.add_edge(previous,name)
        previous=name
    builder.add_edge(previous,END)
    return builder.compile(checkpointer=saver)


def edited_field(channel, previous, value):
    """Only materialize edited public values, never rehydrate a scrubbed trace."""
    from langchain_core.messages import BaseMessage, convert_to_messages
    from pydantic import TypeAdapter

    if safe(value) != value:
        raise ValueError("State has private or oversized fields")
    if isinstance(previous, list) and any(isinstance(v, BaseMessage) for v in previous):
        if not isinstance(value, list):
            raise ValueError("Expected a list of messages")
        # A trace deliberately omits IDs, tool arguments, reasoning and other
        # provider metadata. Retain the native message when editing its text.
        messages = []
        for i, item in enumerate(value):
            if not isinstance(item, dict):
                raise ValueError("Expected a message")
            if i < len(previous) and isinstance(previous[i], BaseMessage):
                original = previous[i]
                visible = safe(original)
                if visible == item:
                    messages.append(original)
                elif isinstance(item.get("content"), str) and {**visible, "content":item["content"]} == item:
                    messages.append(original.model_copy(update={"content": item["content"]}))
                else:
                    raise ValueError("Only message content can be edited")
            else:
                messages.extend(convert_to_messages([item]))
        return messages
    if previous is not None and safe(previous) != previous:
        raise ValueError("This State field cannot be edited as plain JSON")
    try:
        return TypeAdapter(channel.ValueType).validate_python(value, strict=True)
    except Exception:
        raise ValueError("State value does not match the field type") from None


async def seed_branch(target, saver, config, fork):
    """Materialize one independent scheduler boundary, without future writes."""
    from langgraph.checkpoint.base import create_checkpoint
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.channels.binop import BinaryOperatorAggregate
    from langgraph.types import Overwrite
    scope = fork.get("scope", [])
    namespace = "|".join(scope)
    root = target
    for segment in scope:
        name = segment.rsplit(":",1)[0]
        target = dict(target.get_subgraphs()).get(name)
        if target is None:
            raise ValueError("Nested graph unavailable")
    parent = {"configurable":{"thread_id":fork["parent_id"],"checkpoint_ns":namespace,
                             "checkpoint_id":fork["checkpoint_id"]}}
    record = await saver.aget_tuple(parent)
    if not record or record.metadata.get("step",-1) < 0:
        raise ValueError("Checkpoint unavailable in the selected run")
    keys = target.stream_channels
    public = {keys} if isinstance(keys,str) else set(keys or ())
    original = record.checkpoint
    values = original["channel_values"]
    patch = {}
    for key, raw in fork["patch"].items():
        if key not in public or key not in target.channels or safe({key:raw}) != {key:raw}:
            raise ValueError("Only public State fields can be edited")
        patch[key] = edited_field(target.channels[key], values.get(key), raw)
    sources = record.metadata.get("fork_sources", [])
    if record.parent_config:
        sources = list((await root.aget_state(record.parent_config)).next)
    step = record.metadata["step"]
    checkpoint = create_checkpoint(original, None, step)
    seed = {"configurable":{"thread_id":config["configurable"]["thread_id"],"checkpoint_ns":""}}
    branches = getattr(getattr(target,"builder",None),"branches",{})
    if patch and len(sources) == 1 and sources[0] in branches and branches[sources[0]]:
        # Let LangGraph run the node's routing writers against the new values.
        # Stage in memory: a crash here cannot leave an unedited child in PG.
        stage = InMemorySaver()
        await stage.aput(seed,checkpoint,record.metadata,checkpoint["channel_versions"])
        update = {k:Overwrite(v) if isinstance(target.channels[k], BinaryOperatorAggregate) else v
                  for k,v in patch.items()}
        graph = target.copy(update={"checkpointer":stage})
        await graph.aupdate_state(seed, update["__root__"] if keys=="__root__" else update,
                                  as_node=sources[0])
        checkpoint = (await stage.aget_tuple(seed)).checkpoint
    else:
        # Keep triggers, barrier counts and the scheduler's versions_seen.
        # This is a replacement, not another reducer write by a past node.
        checkpoint["channel_values"] = {**values, **patch}
        versions = checkpoint["channel_versions"] = dict(original["channel_versions"])
        for key in patch:
            versions[key] = saver.get_next_version(versions.get(key), None)
    # Nested task IDs are derived from ancestor checkpoint IDs. Preserve
    # those IDs under a NEW thread and publish the root last. LangGraph then
    # re-enters the correct invocation and resumes its edited checkpoint.
    layers = []
    while True:
        metadata = {**record.metadata, "source":"fork", "fork_checkpoint":record.checkpoint["id"]}
        if not layers:
            metadata["fork_sources"] = sources
        layers.append((namespace,checkpoint,metadata))
        if not namespace:
            break
        namespace = namespace.rpartition("|")[0]
        ancestor = record.metadata.get("parents",{}).get(namespace)
        if not ancestor:
            raise ValueError("Missing parent checkpoint")
        record = await saver.aget_tuple({"configurable":{"thread_id":fork["parent_id"],
                                       "checkpoint_ns":namespace,"checkpoint_id":ancestor}})
        if not record:
            raise ValueError("Missing parent invocation")
        checkpoint = record.checkpoint
    for namespace,checkpoint,metadata in layers:
        dest = {"configurable":{**seed["configurable"],"checkpoint_ns":namespace}}
        # A new thread needs *all* blobs, including unchanged reducer values.
        await saver.aput(dest, checkpoint, metadata, checkpoint["channel_versions"])


def snapshot_event(snapshot):
    pending=[str(item.id) for item in snapshot.interrupts]
    emit("checkpoint",scope=[],checkpoint_id=snapshot.config.get("configurable",{}).get("checkpoint_id"),
         next=list(snapshot.next),pending=pending,
         fork_checkpoint=(snapshot.metadata or {}).get("fork_checkpoint"))
    if snapshot.metadata is not None:
        emit("state",scope=[],state=snapshot.values)
    return pending


async def continue_native(req, target, is_graph, saver, row):
    from langgraph.types import Command
    value=graph_input(target,req,is_graph)
    if not is_graph:
        value={"value":value}
        target=checkpointed_runnable(target,saver)
    else:
        target=target.copy(update={"checkpointer":saver})
    config={"configurable":{"thread_id":req["run_id"]},"recursion_limit":100,"callbacks":[trace_handler()]}
    snapshot=await target.aget_state(config,subgraphs=True)
    if req.get("fork") and snapshot.metadata is None:
        await seed_branch(target,saver,config,req["fork"])
        snapshot=await target.aget_state(config,subgraphs=True)
        if snapshot.metadata is None:
            raise ValueError("Branch could not be initialized")
    pending=snapshot_event(snapshot)
    decision=row['decision']
    if snapshot.metadata is not None:
        if pending:
            if not decision or decision['id'] not in pending:
                # A human pause is never treated as work that may be retried automatically.
                for item in snapshot.interrupts:
                    emit("interrupt",scope=[],interrupt_id=str(item.id),value=item.value)
                return dict(status="waiting",state=snapshot.values,interrupts=len(pending)),pending
            value=Command(resume={decision['id']:decision['value']})
        elif snapshot.next or snapshot.tasks:
            value=None
        else:
            result=dict(status="completed",state=snapshot.values,interrupts=0)
            if not is_graph:
                result['output']=snapshot.values.get('value')
            return result,[]
    await stream_graph(target,value,config,durable=True)
    snapshot=await target.aget_state(config,subgraphs=True)
    pending=snapshot_event(snapshot)
    status="waiting" if pending or snapshot.next else "completed"
    result=dict(status=status,state=snapshot.values,interrupts=len(pending))
    if not is_graph:
        result['output']=snapshot.values.get('value')
    return result,pending


async def run_durable(req,source):
    global TRACE_STORE
    # Import the embedded helper before adding project directories to sys.path.
    spec=importlib.util.spec_from_file_location("_ai_infra_native_store",Path(__file__).with_name("application_db.py"))
    storage=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(storage)
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    from psycopg import OperationalError
    from psycopg.conninfo import conninfo_to_dict
    info=req.pop('durable')
    url=info['database_url']
    DATABASE_SECRETS.extend([url,conninfo_to_dict(url).get('password')])
    schema=storage.schema_for(info['workspace'])
    async with storage.async_connect(url,schema) as db:
        row=await storage.claim(db,schema,info['project'],info['request'])
        if row is None:
            emit("result",data={"status":"skipped"})
            return
        with storage.connect(url,schema) as journal:
            TRACE_STORE=storage.TraceStore(journal,req['run_id'],row['attempt'])
            async def execute():
                from langgraph.pregel import Pregel
                from langchain_core.runnables import Runnable
                emit("attempt_start",attempt=row['attempt'],recovered=row['attempt']>1)
                install_model_adapters(req)
                target=await make_entry(source,req)
                is_graph=isinstance(target,Pregel)
                if not is_graph and not isinstance(target,Runnable):
                    raise TypeError("Select a compiled LangGraph or LangChain Runnable entry")
                emit("run_start",entry=req['entry'],revision=req['revision'],mode=req['mode'],isolation=req['isolation'],
                     run_id=req['run_id'],runtime_kind="graph" if is_graph else "runnable",model=req.get('model'))
                emit("runtime_graph",scope=[],graph=graph_map(target,is_graph))
                return await continue_native(req,target,is_graph,AsyncPostgresSaver(db),row)
            task=asyncio.create_task(execute())
            async def monitor():
                while not task.done():
                    await asyncio.sleep(.5)
                    with LOCK:
                        active=TRACE_STORE.active()
                    if not active:
                        task.cancel()
                        return
            watcher=asyncio.create_task(monitor())
            try:
                result,pending=await task
                terminal(result['status'],result,pending)
            except asyncio.CancelledError:
                write_event(event_data("result",{"data":{"status":"paused"}}))
            except OperationalError:
                # Leave the claim recoverable when PostgreSQL disappears.
                raise
            except Exception as exc:
                terminal("failed",scrub(str(exc),500),row['pending'],type(exc).__name__)
            finally:
                watcher.cancel()
                await asyncio.gather(watcher,return_exceptions=True)
                TRACE_STORE=None


async def main(req,source):
    from langgraph.pregel import Pregel
    from langchain_core.runnables import Runnable
    install_model_adapters(req)
    target=await make_entry(source,req)
    is_graph=isinstance(target,Pregel)
    if not is_graph and not isinstance(target,Runnable):
        raise TypeError("Select a compiled LangGraph or LangChain Runnable entry, or a factory returning one")
    value=graph_input(target,req,is_graph)
    emit("run_start",entry=req["entry"],revision=req["revision"],mode=req["mode"],isolation=req["isolation"],
         run_id=req["run_id"],runtime_kind="graph" if is_graph else "runnable",model=req.get("model"))
    emit("runtime_graph",scope=[],graph=graph_map(target,is_graph))
    config={"configurable":{"thread_id":req["run_id"]},"recursion_limit":100,"callbacks":[trace_handler()]}
    store=req.get("session_store")
    if store:
        try:
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
        except ImportError:
            if req.get("fork"):
                raise ValueError("Install langgraph-checkpoint-sqlite to branch local runs") from None
        else:
            async with AsyncSqliteSaver.from_conn_string(store) as saver:
                if await saver.aget_tuple(config):
                    raise ValueError("Run ID already used in this Workbench")
                result,_=await continue_native(req,target,is_graph,saver,{"decision":None})
                emit("result",data=result)
                return
    if is_graph:
        result=await stream_graph(target,value,config)
    else:
        result=await stream_runnable(target,value,config)
    emit("result",data=result)


def attach_knowledge(fd):
    """Share one inherited, version-limited channel across parallel callbacks."""
    import socket
    import types
    endpoint = socket.socket(fileno=fd)
    endpoint.settimeout(90)
    endpoint.set_inheritable(False)
    stream = endpoint.makefile("rb")
    channel_lock = threading.Lock()
    connected = False

    def request(params):
        nonlocal connected
        with channel_lock:
            try:
                if not connected:
                    endpoint.sendall(b"\x01")
                    connected = True
                endpoint.sendall(json.dumps(params, ensure_ascii=False).encode() + b"\n")
                line = stream.readline(1024 * 1024)
            except OSError as exc:
                raise RuntimeError("База знаний недоступна. Проверьте PostgreSQL и модель E5.") from exc
        if not line.endswith(b"\n"):
            raise RuntimeError("База знаний недоступна. Проверьте PostgreSQL и модель E5.")
        reply = json.loads(line)
        if "error" in reply:
            raise ValueError(reply["error"])
        return reply["data"]

    channel = types.ModuleType("_ai_infra_knowledge")
    channel.request = request
    sys.modules[channel.__name__] = channel


if __name__=="__main__":
    req=json.load(sys.stdin)
    SECRET=req.pop("api_key","")
    source=Path(sys.argv[1]).resolve()
    try:
        with open(os.devnull,"w") as quiet,redirect_stdout(quiet),redirect_stderr(quiet):
            if "knowledge_fd" in req:
                attach_knowledge(req.pop("knowledge_fd"))
            asyncio.run(run_durable(req,source) if req.get("durable") else main(req,source))
    except Exception as exc:
        # Keep errors useful without printing provider responses, traceback
        # locals, arbitrary stdout or model reasoning.
        if DATABASE_SECRETS and type(exc).__module__.startswith("psycopg"):
            message="PostgreSQL connection unavailable"
        elif SECRET and SECRET in str(exc):
            message=scrub(str(exc),500)
        elif hasattr(exc,"status_code"):
            message="Provider HTTP "+str(getattr(exc,"status_code"))
        else:
            message=scrub(str(exc),500)
        emit("error",code=type(exc).__name__,error=message)
