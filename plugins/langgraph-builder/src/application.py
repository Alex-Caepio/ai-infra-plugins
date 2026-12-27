"""Static project inspection. This module is embedded after access_reader.py.

All paths refer to a temporary copy. No project imports, eval, or graph compilation.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys


def ref(path, node):
    return {"path": path, "line": node.lineno, "end_line": getattr(node, "end_lineno", node.lineno)}


def dotted(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted(node.value)
        return f"{base}.{node.attr}" if base else None
    return None


def module_name(path):
    parts = list(Path(path).with_suffix("").parts)
    if parts[0] == "src":
        parts.pop(0)
    if parts[-1] == "__init__":
        parts.pop()
    return ".".join(parts)


FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
MAX_SYMBOLS = 4500
MAX_GRAPHS = 200
MAX_GRAPH_ITEMS = 800


class Application:
    def __init__(self, source):
        self.source = source
        self.files, self.diagnostics = [], []
        self.modules, self.defs, self.symbols, self.links = {}, {}, {}, []
        self.imports, self.graphs, self.factories = {}, [], {}
        self.exports = {}
        self.pending_exports = []
        self.ids = {}
        self.operations = 0
        self.sites = {}

    def warn(self, path, reason, node=None):
        if len(self.diagnostics) < 300:
            self.diagnostics.append({"path": path, "line": getattr(node, "lineno", 1), "message": reason})

    def add_symbol(self, ident, label, kind, path, node):
        if len(self.symbols) >= MAX_SYMBOLS:
            return
        self.symbols[ident] = dict(id=ident, label=label, kind=kind, source=ref(path, node))

    def load(self):
        digest = hashlib.sha256()
        for file in sorted(self.source.rglob("*")):
            if not file.is_file():
                continue
            path = file.relative_to(self.source).as_posix()
            raw = file.read_bytes()
            rev = hashlib.sha256(raw).hexdigest()
            digest.update(path.encode() + b"\0" + rev.encode())
            self.files.append(dict(path=path, revision=rev, bytes=len(raw)))
            if file.suffix != ".py":
                continue
            try:
                tree = ast.parse(raw, filename=path)
            except (SyntaxError, ValueError, RecursionError):
                self.warn(path, "Python syntax/encoding could not be parsed")
                continue
            name = module_name(path)
            if name in self.modules:
                self.warn(path, "Ambiguous import name: " + name)
                self.modules[name] = None
                continue
            self.modules[name] = (path, tree)
            ident = "file:" + path
            self.symbols[ident] = dict(id=ident, label=path, kind="module", source=dict(path=path, line=1))
            self.collect(name, path, tree.body, "")
        self.revision = digest.hexdigest()
        for name, module in self.modules.items():
            if module is not None:
                self.read_imports(name, *module)

    def collect(self, module, path, body, scope):
        for stmt in body:
            if not isinstance(stmt, FUNCTIONS + (ast.ClassDef,)):
                continue
            qual = scope + stmt.name
            ident = f"{path}:{qual}:{stmt.lineno}"
            if len(self.symbols) >= MAX_SYMBOLS:
                self.warn(path, "Symbol limit", stmt)
                return
            self.defs.setdefault((module, qual), []).append((ident, stmt))
            self.add_symbol(ident, qual, "class" if isinstance(stmt, ast.ClassDef) else "function", path, stmt)
            self.collect(module, path, stmt.body, qual + ".")

    def read_imports(self, module, path, tree):
        aliases = {}
        for stmt in tree.body:
            if isinstance(stmt, ast.Import):
                for item in stmt.names:
                    aliases[item.asname or item.name.split(".")[0]] = item.name if item.asname else item.name.split(".")[0]
            elif isinstance(stmt, ast.ImportFrom):
                package = module.split(".") if path.endswith("/__init__.py") else module.split(".")[:-1]
                if stmt.level > len(package) + 1:
                    self.warn(path, "Unresolved relative import", stmt)
                    continue
                base = ".".join(package[:len(package)-stmt.level+1] + ([stmt.module] if stmt.module else [])) if stmt.level else (stmt.module or "")
                for item in stmt.names:
                    if item.name != "*":
                        aliases[item.asname or item.name] = (base + "." + item.name).strip(".")
                    else:
                        self.warn(path, "Wildcard import requires manual resolution", stmt)
        self.imports[module] = aliases

    def target(self, module, scope, expr):
        name = dotted(expr)
        if not name or self.modules.get(module) is None:
            return None
        # Find definitions in the lexical scope before resolving module imports.
        parts = scope.split(".") if scope else []
        for i in range(len(parts), -1, -1):
            values = self.defs.get((module, ".".join(parts[:i] + [name])), [])
            if values:
                return values[0] if len(values) == 1 else None
        first, *rest = name.split(".")
        full = ".".join([self.imports.get(module, {}).get(first, first), *rest])
        return self.qualified(full)

    def qualified(self, full):
        visited = set()
        while full not in visited and len(visited)<64 and len(full)<=4096:
            # Imported modules are namespaces, not callable definitions. Once
            # the longest known module is found, falling back to a package
            # re-export can grow a name indefinitely (core.settings.settings...).
            if self.modules.get(full) is not None:
                return None
            visited.add(full)
            parts = full.split(".")
            found_alias = False
            for i in range(len(parts)-1, -1, -1):
                mod, name = ".".join(parts[:i]), ".".join(parts[i:])
                if self.modules.get(mod) is None:
                    continue
                values = self.defs.get((mod, name), [])
                if values:
                    return values[0] if len(values) == 1 else None
                first, *rest = name.split(".")
                alias = self.imports.get(mod, {}).get(first)
                if alias:
                    full = ".".join([alias, *rest])
                    found_alias = True
                break
            if not found_alias:
                break
        return None

    def api(self, module, node):
        name = dotted(node) or ""
        head, _, tail = name.partition(".")
        return ".".join(filter(None, [self.imports.get(module, {}).get(head, head), tail]))

    def fallback_links(self):
        for module, aliases in self.imports.items():
            path, tree = self.modules[module]
            for stmt in tree.body:
                if not isinstance(stmt, (ast.Import, ast.ImportFrom)):
                    continue
                for item in stmt.names:
                    key = item.asname or item.name.split(".")[0]
                    target = self.qualified(aliases.get(key, ""))
                    if target and target[0] in self.symbols:
                        self.links.append(dict(source="file:"+path, target=target[0], relation="imports", confidence="EXTRACTED", location=ref(path, stmt)))
                    elif (mod := self.modules.get(aliases.get(key))) is not None:
                        self.links.append(dict(source="file:"+path, target="file:"+mod[0], relation="imports", confidence="EXTRACTED", location=ref(path, stmt)))
        # Connect resolved calls from function bodies to their definitions.
        for (module, qual), definitions in self.defs.items():
            if self.modules.get(module) is None:
                continue
            for ident, fn in definitions:
                if not isinstance(fn, FUNCTIONS):
                    continue
                if ident not in self.symbols:
                    continue
                for call in ast.walk(fn):
                    if not isinstance(call, ast.Call):
                        continue
                    target = self.target(module, qual, call.func)
                    if target and target[0] in self.symbols:
                        path = self.symbols[ident]["source"]["path"]
                        self.links.append(dict(source=ident, target=target[0], relation="calls", confidence="EXTRACTED", location=ref(path, call)))
                    if len(self.links) >= 8000:
                        return

    def callback(self, module, scope, expr, router=False):
        if isinstance(expr, ast.Lambda):
            fn, ident = expr, None
        else:
            resolved = self.target(module, scope, expr.func if isinstance(expr, ast.Call) else expr)
            fn, ident = (resolved[1], resolved[0]) if resolved else (None, None)
        expression = expr.func if isinstance(expr, ast.Call) else expr
        label = "lambda" if isinstance(expr, ast.Lambda) else (dotted(expression) or "dynamic")
        result = {"label": label, "symbol": ident}
        if ident in self.symbols:
            result["definition"] = self.symbols[ident]["source"]
        if isinstance(fn, FUNCTIONS + (ast.Lambda,)) and not isinstance(expr, ast.Call):
            access = analyze_access(fn, router)
            result["access"] = {key: access[key] for key in ("reads", "writes", "partial")}
            definition_module = module_name(result["definition"]["path"]) if "definition" in result else module
            result["interrupt"] = any(isinstance(n, ast.Call) and self.api(definition_module, n.func).endswith(".interrupt") for n in ast.walk(fn))
            result["dynamic_route"] = any(isinstance(n, ast.Call) and self.api(definition_module, n.func).endswith((".Command", ".Send")) for n in ast.walk(fn))
        elif ident and isinstance(expr, ast.Call):
            result["factory"] = ident
        else:
            result["partial"] = True
        return result

    @staticmethod
    def literal(node, values):
        if isinstance(node, ast.Constant) and isinstance(node.value, (str, int, bool)):
            return node.value
        if isinstance(node, ast.Name):
            return values.get(node.id)
        if isinstance(node, (ast.Tuple, ast.List)):
            result = [Application.literal(x, values) for x in node.elts]
            return result if all(isinstance(x, str) for x in result) and len(result) <= 64 else None
        if isinstance(node, ast.Call) and dotted(node.func) in ("list", "tuple") and len(node.args) == 1 and not node.keywords:
            return Application.literal(node.args[0], values)
        return None

    def state(self, module, scope, expr, visited=None):
        if expr is None:
            return None
        resolved = self.target(module, scope, expr)
        result = dict(name=dotted(expr) or "dynamic", fields=[], partial=True)
        if not resolved or not isinstance(resolved[1], ast.ClassDef):
            return result
        ident, cls = resolved
        visited = set(visited or ())
        if ident in visited or len(visited)>16:
            return result
        visited.add(ident)
        result.update(definition=self.symbols[ident]["source"], partial=False)
        origin = module_name(result["definition"]["path"])
        fields = {}
        for base in cls.bases:
            if self.api(origin, base) in ("typing.TypedDict", "typing_extensions.TypedDict", "pydantic.BaseModel", "object"):
                continue
            inherited = self.state(origin, "", base, visited)
            result["partial"] |= inherited["partial"]
            fields.update((field["name"], field) for field in inherited["fields"])
        for stmt in cls.body:
            if isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                annotation = ast.unparse(stmt.annotation)[:240]
                fields[stmt.target.id] = dict(name=stmt.target.id, annotation=annotation, source=ref(result["definition"]["path"], stmt))
        result["fields"] = list(fields.values())
        return result

    def scan(self, module, path, body, scope="", inherited=None, inherited_runnables=None):
        values = dict(inherited or {})
        runnables = set(inherited_runnables or ())
        builders = {}
        active = []
        def incomplete(graph, stmt, message):
            graph["partial"] = True
            self.warn(path, message, stmt)

        def endpoint(expr):
            name = self.api(module, expr)
            if name in ("langgraph.graph.START", "langgraph.graph.state.START", "langgraph.graph.END", "langgraph.graph.state.END"):
                return "__start__" if name.endswith(".START") else "__end__"
            value = self.literal(expr, values)
            return value if isinstance(value, str) and len(value) <= 256 else None

        def new_graph(name, call, kind):
            if len(self.graphs) >= MAX_GRAPHS:
                self.warn(path, "Graph count limit", call)
                return None
            ident = f"{path}:{scope or '<module>'}:{name}:{call.lineno}:{len(self.graphs)}"
            graph = dict(id=ident, name=f"{module}:{scope+'.' if scope else ''}{name}", kind=kind,
                         source=ref(path, call), scope=scope, nodes=[], edges=[], partial=False, exports=[], schemas={})
            self.graphs.append(graph)
            self.sites[ident] = dict(module=module, path=path, scope=scope, name=name,
                                     call=call, nodes={}, edges={}, statement=None, compile=None)
            active.append(graph)
            return graph

        def compile_graph(call, export, stmt, nesting):
            if not isinstance(call.func, ast.Attribute) or call.func.attr != "compile":
                return False
            graph = builders.get(dotted(call.func.value))
            if not graph:
                return False
            if export:
                graph["exports"].append(f"{module}:{scope+'.' if scope else ''}{export}")
                self.exports[(module, export)] = graph
            if scope:
                found = self.defs.get((module, scope), [])
                if len(found) == 1:
                    self.factories.setdefault(found[0][0], []).append(graph["id"])
            graph["compile"] = ref(path, call)
            if nesting == 0:
                site = self.sites[graph["id"]]
                if site["compile"] is None:
                    site["compile"] = (stmt, call)
                    graph["editable"] = True
                else:
                    graph["editable"] = False
            return True

        def add_edge(graph, a, b, call, editable_site=None, **extra):
            if a is None or b is None:
                incomplete(graph, call, "Dynamic transition target")
                return
            index = len(graph["edges"])
            edge = dict(source=a, target=b, location=ref(path, call), **extra)
            if editable_site is not None:
                self.sites[graph["id"]]["edges"][index] = editable_site
                edge["editable"] = True
                edge["redirectable"] = editable_site[2] is not None
            graph["edges"].append(edge)

        def statements(items, nesting=0):
            if nesting > 12:
                for graph in active:
                    graph["partial"] = True
                self.warn(path, "Nested control flow limit")
                return
            for stmt in items:
                self.operations += 1
                if self.operations > 100_000:
                    for graph in active:
                        graph["partial"] = True
                    self.warn(path, "Static analysis operation limit", stmt)
                    return
                if isinstance(stmt, FUNCTIONS):
                    self.scan(module, path, stmt.body, scope + "." + stmt.name if scope else stmt.name, values, runnables)
                    continue
                if isinstance(stmt, ast.ClassDef):
                    self.scan(module, path, stmt.body, scope + "." + stmt.name if scope else stmt.name, values, runnables)
                    continue
                if isinstance(stmt, ast.For) and isinstance(stmt.target, ast.Name):
                    collection = self.literal(stmt.iter, values)
                    if isinstance(collection, list) and len(collection) <= 32 and not stmt.orelse:
                        old = values.get(stmt.target.id)
                        for item in collection:
                            values[stmt.target.id] = item
                            statements(stmt.body, nesting+1)
                        values[stmt.target.id] = old
                    elif any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr.startswith("add_") for n in ast.walk(stmt)):
                        for graph in active:
                            incomplete(graph, stmt, "Dynamic loop: registrations require inspection")
                    continue
                if isinstance(stmt, (ast.If, ast.While, ast.Try, ast.With, ast.Match)):
                    if any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in ("add_node","add_edge","add_conditional_edges","compile") for n in ast.walk(stmt)):
                        for graph in active:
                            incomplete(graph, stmt, "Registration inside dynamic control flow")
                        if not active:
                            self.warn(path, "Graph construction inside dynamic control flow", stmt)
                    continue
                target, call = None, None
                if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                    target, call = stmt.targets[0].id, stmt.value
                elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
                    target, call = stmt.target.id, stmt.value
                elif isinstance(stmt, (ast.Expr, ast.Return)):
                    call = stmt.value
                if target:
                    values[target] = self.literal(call, values)
                if target and isinstance(call,ast.BinOp) and isinstance(call.op,ast.BitOr):
                    def steps(expr):
                        if isinstance(expr,ast.BinOp) and isinstance(expr.op,ast.BitOr):
                            return steps(expr.left)+steps(expr.right)
                        return [expr]
                    parts=steps(call)
                    names=[dotted(part) for part in parts]
                    if any(name in runnables or (name and self.api(module,part).startswith(("langchain.","langchain_core.","langchain_openai.","langchain_deepseek.","langchain_community."))) for name,part in zip(names,parts)):
                        if len(parts)<=64:
                            graph=new_graph(target,call,"RunnableSequence")
                            if graph:
                                self.sites[graph["id"]]["statement"]=stmt
                                graph["exports"].append(f"{module}:{scope+'.' if scope else ''}{target}")
                                graph["sequence"]=[ast.unparse(part)[:500] for part in parts]
                                graph["editable_sequence"]=nesting==0 and all(names)
                                graph["partial"]=not all(names)
                                for index,part in enumerate(parts):
                                    node_id="step-"+str(index+1)
                                    graph["nodes"].append(dict(id=node_id,kind="runnable",callback=dict(label=ast.unparse(part)[:240]),location=ref(path,part)))
                                    if index:
                                        graph["edges"].append(dict(source="step-"+str(index),target=node_id,kind="edge",location=ref(path,call)))
                            runnables.add(target)
                        else:
                            self.warn(path,"Runnable sequence limit",stmt)
                    continue
                if not isinstance(call, ast.Call):
                    if target:
                        alias = builders.get(dotted(call))
                        if alias:
                            builders[target] = alias
                        else:
                            builders.pop(target, None)
                    continue
                api = self.api(module, call.func)
                if target:
                    if api.startswith(("langchain.","langchain_core.","langchain_openai.","langchain_deepseek.","langchain_community.","langchain_anthropic.","langgraph.prebuilt.")):
                        runnables.add(target)
                    else:
                        runnables.discard(target)
                if target and api in ("langgraph.graph.StateGraph", "langgraph.graph.state.StateGraph"):
                    graph = new_graph(target, call, "StateGraph")
                    if graph is None:
                        continue
                    builders[target] = graph
                    self.sites[graph["id"]]["statement"] = stmt
                    schema = call.args[0] if call.args else next((kw.value for kw in call.keywords if kw.arg=="state_schema"), None)
                    graph["schemas"]["state"] = self.state(module, scope, schema)
                    for kw in call.keywords:
                        if kw.arg in ("input_schema", "output_schema", "context_schema"):
                            graph["schemas"][kw.arg] = self.state(module, scope, kw.value)
                    continue
                if target and api in ("langchain.agents.create_agent", "langgraph.prebuilt.create_react_agent"):
                    graph = new_graph(target, call, "LangChain agent")
                    if graph:
                        graph["partial"] = True
                        graph["exports"].append(f"{module}:{scope+'.' if scope else ''}{target}")
                        self.sites[graph["id"]]["statement"] = stmt
                        keywords = {kw.arg: kw.value for kw in call.keywords}
                        model = call.args[0] if call.args else keywords.get("model")
                        tools = call.args[1] if len(call.args)>1 else keywords.get("tools")
                        graph["agent"] = {
                            "model": model.value if isinstance(model, ast.Constant) and isinstance(model.value, str) else None,
                            "model_expression": ast.unparse(model)[:240] if model is not None else "",
                            "tools": [ast.unparse(tool)[:240] for tool in tools.elts] if isinstance(tools, (ast.List, ast.Tuple)) else ([] if tools is None else None),
                            "editable_model": nesting == 0 and model is not None and not any(kw.arg is None for kw in call.keywords),
                            "editable_tools": nesting == 0 and (tools is None or (isinstance(tools, (ast.List, ast.Tuple)) and not any(isinstance(x, ast.Starred) for x in tools.elts))) and not any(kw.arg is None for kw in call.keywords)
                        }
                        graph["nodes"].append(dict(id=target, kind="agent", callback={"label":api, "partial":True}, location=ref(path, call)))
                    continue
                if compile_graph(call, target, stmt, nesting):
                    continue
                if target and scope == "":
                    resolved = self.target(module, scope, call.func)
                    if resolved:
                        self.pending_exports.append((module, target, resolved[0]))
                method = call.func.attr if isinstance(call.func, ast.Attribute) else None
                graph = builders.get(dotted(call.func.value)) if method else None
                if graph is None:
                    if target:
                        builders.pop(target, None)
                    continue
                if len(graph["nodes"]) + len(graph["edges"]) >= MAX_GRAPH_ITEMS:
                    incomplete(graph, call, "Graph item limit")
                    continue
                args = call.args
                keywords = {kw.arg: kw.value for kw in call.keywords if kw.arg is not None}
                def argument(position, name, default=None):
                    return args[position] if len(args)>position else keywords.get(name, default)

                if method == "add_node":
                    first = argument(0, "node")
                    action = argument(1, "action")
                    callback = action if action is not None else first
                    if callback is None:
                        incomplete(graph, call, "Dynamic node registration")
                        continue
                    if action is not None:
                        name = endpoint(first) if first is not None else None
                    else:
                        resolved = self.target(module, scope, callback)
                        name = resolved[1].name if resolved and isinstance(resolved[1], FUNCTIONS) else dotted(callback)
                        if name and "." in name:
                            name = name.rsplit(".", 1)[-1]
                    if name is None or isinstance(callback, ast.Constant):
                        incomplete(graph, call, "Dynamic node name")
                        continue
                    if any(n["id"] == name for n in graph["nodes"]):
                        incomplete(graph, call, "Duplicate or conditional registration: " + name)
                        continue
                    node = dict(id=name, kind="node", callback=self.callback(module, scope, callback), location=ref(path, call))
                    if nesting == 0 and isinstance(stmt, ast.Expr):
                        self.sites[graph["id"]]["nodes"][name] = (stmt, call, first, action)
                        node["editable"] = True
                    graph["nodes"].append(node)
                elif method == "add_edge":
                    first, last = argument(0, "start_key"), argument(1, "end_key")
                    starts = self.literal(first, values)
                    if isinstance(starts, list) and starts:
                        site = (stmt, call, last, None) if nesting == 0 and isinstance(stmt, ast.Expr) else None
                        add_edge(graph, starts, endpoint(last), call, site, kind="join")
                    else:
                        site = (stmt, call, last, None) if nesting == 0 and isinstance(stmt, ast.Expr) else None
                        add_edge(graph, endpoint(first), endpoint(last), call, site, kind="edge")
                elif method in ("add_conditional_edges", "set_conditional_entry_point"):
                    if method == "add_conditional_edges":
                        start = endpoint(argument(0, "source"))
                        route_expr = argument(1, "path")
                        mapping = argument(2, "path_map")
                    else:
                        start = "__start__"
                        route_expr = argument(0, "path")
                        mapping = argument(1, "path_map")
                    router = self.callback(module, scope, route_expr, True)
                    if isinstance(mapping, ast.Dict):
                        for key, value in zip(mapping.keys, mapping.values):
                            if key is not None and (branch := endpoint(key)) is not None:
                                site = (stmt, call, value, (mapping,key)) if nesting == 0 and isinstance(stmt, ast.Expr) else None
                                add_edge(graph, start, endpoint(value), call, site, kind="conditional", label=branch, router=router)
                            else:
                                incomplete(graph, call, "Dynamic routing key")
                    elif isinstance(mapping, (ast.List, ast.Tuple)):
                        for value in mapping.elts:
                            name = endpoint(value)
                            add_edge(graph, start, name, call, kind="conditional", label=name, router=router)
                    else:
                        incomplete(graph, call, "Conditional route without a static path map")
                        add_edge(graph, start, "__dynamic__", call, kind="dynamic", router=router)
                elif method in ("set_entry_point", "set_finish_point"):
                    point = endpoint(argument(0, "key"))
                    # set_finish_point cannot be redirected by replacing its
                    # argument; removal still has a precise source statement.
                    site = (stmt, call, argument(0, "key") if method=="set_entry_point" else None, None) if nesting == 0 and isinstance(stmt, ast.Expr) else None
                    add_edge(graph, "__start__" if method=="set_entry_point" else point, point if method=="set_entry_point" else "__end__", call, site, kind="edge")
        statements(body)

    def inspect(self):
        self.load()
        self.fallback_links()
        for module, info in self.modules.items():
            if info is not None:
                path, tree = info
                self.scan(module, path, tree.body)
        by_id = {graph["id"]: graph for graph in self.graphs}
        for module, name, symbol in self.pending_exports:
            candidates = list(dict.fromkeys(self.factories.get(symbol, [])))
            if len(candidates) == 1:
                graph = by_id[candidates[0]]
                graph["exports"].append(f"{module}:{name}")
                self.exports[(module, name)] = graph
        for graph in self.graphs:
            for node in graph["nodes"]:
                cb = node["callback"]
                candidates = list(dict.fromkeys(self.factories.get(cb.get("factory"), [])))
                if len(candidates) == 1 and candidates[0] != graph["id"]:
                    node["subgraph"] = candidates[0]
                    node["kind"] = "subgraph"
                elif cb.get("factory"):
                    cb["partial"] = True
                if cb.get("partial"):
                    graph["partial"] = True
                if cb.get("dynamic_route"):
                    graph["partial"] = True
                    graph["edges"].append(dict(source=node["id"], target="__dynamic__", kind="dynamic", location=node["location"]))
            endpoints = {node["id"] for node in graph["nodes"]}
            for edge in graph["edges"]:
                for name in (edge["source"] if isinstance(edge["source"], list) else [edge["source"]]) + [edge["target"]]:
                    if name not in endpoints and name not in ("__start__", "__end__", "__dynamic__"):
                        graph["nodes"].append(dict(id=name, kind="unknown", callback={"label":"Unresolved", "partial":True}, location=edge["location"]))
                        endpoints.add(name)
                        graph["partial"] = True
            if graph["kind"] == "StateGraph":
                inspect_rag(self, graph)
        # Append newly discovered entries after the existing graphs. Their
        # registration IDs must remain stable for previously persisted runs.
        discover_architectures(self)
        by_id = {graph["id"]: graph for graph in self.graphs}
        config = self.source / "langgraph.json"
        if config.is_file():
            try:
                entries = json.loads(config.read_bytes()).get("graphs", {})
                for name, export in entries.items():
                    if not isinstance(export, str) or ":" not in export:
                        self.warn("langgraph.json", "Dynamic or unsupported entry")
                        continue
                    path, symbol = export.rsplit(":", 1)
                    normalized = module_name(path.removeprefix("./")) if path.endswith(".py") else path
                    graph = self.exports.get((normalized, symbol))
                    if graph is None:
                        candidates = [g for g in self.graphs if g["name"].startswith(normalized+":"+symbol+".")]
                        graph = candidates[0] if len(candidates)==1 else None
                    if graph:
                        graph["exports"].append(name)
                    else:
                        self.warn("langgraph.json", "Unresolved export: " + name[:128])
            except (ValueError, AttributeError, TypeError):
                self.warn("langgraph.json", "Invalid graph configuration")
        return by_id


def local_graphify():
    configured = os.environ.get("GRAPH_MAP_GRAPHIFY")
    if configured:
        path = Path(configured)
        return str(path) if path.is_absolute() and path.is_file() and os.access(path, os.X_OK) else None
    home = os.environ.get("HOME")
    if home:
        path = Path(home) / ".local/bin/graphify"
        if path.is_file() and os.access(path, os.X_OK):
            return str(path)
    return shutil.which("graphify")


def index_command(args, tmp, env, timeout, capture=False):
    with subprocess.Popen(args, cwd=tmp, env=env, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, start_new_session=True) as process:
        try:
            stdout, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
            raise
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, args)
        return stdout


def graphify_index(tmp, backend, graph_map):
    if backend == "ast":
        return None, dict(engine="ast", status="selected")
    if backend == "import":
        try:
            return json.loads((tmp/"import.json").read_bytes()), dict(engine="graphify-import", status="unverified")
        except (ValueError, OSError):
            return None, dict(engine="ast", status="invalid_import")
    program = local_graphify()
    if not program:
        return None, dict(engine="ast", status="graphify_missing")
    home = tmp / "home"
    home.mkdir()
    out = tmp / "output"
    out.mkdir()
    # Do not expose the real project, its environment, or user credentials.
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=str(home), GRAPHIFY_OUT=str(out),
               GRAPH_MAP_GRAPHIFY=program, GRAPH_MAP_BACKEND="graphify", GRAPHIFY_BACKEND="none",
               GRAPHIFY_NO_TIPS="1", GRAPHIFY_NO_AUTO_REFRESH="1", PYTHONUNBUFFERED="1",
               XDG_CACHE_HOME=str(home/"cache"))
    try:
        if graph_map.is_file():
            state = tmp / "graph-state"
            args = [str(graph_map), "--project", str(tmp/"source"), "--state", str(state), "--json", "build", "--rebuild"]
            result = json.loads(index_command(args, tmp, env, 40, capture=True))
            files = list(state.glob("graphs/*/live/graph.json"))
            if len(files) != 1 or result.get("state") != "ready" or not result.get("tool", {}).get("path") or Path(result["tool"]["path"]).resolve() != Path(program).resolve():
                return None, dict(engine="ast", status="graphify_failed")
            graph_file = files[0]
            version = result["tool"].get("version")
        else:
            version = index_command([program, "--version"], tmp, env, 5, capture=True).decode(errors="replace").strip()[:100]
            index_command([program, "update", str(tmp/"source")], tmp, env, 35)
            graph_file = out/"graph.json"
        if graph_file.stat().st_size > 32*1024*1024:
            return None, dict(engine="ast", status="graphify_limit")
        return json.loads(graph_file.read_bytes()), dict(engine="graphify", status="ready", version=version)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None, dict(engine="ast", status="graphify_failed")


def normalize_graphify(app, raw, index):
    if not isinstance(raw, dict):
        return None
    nodes, edges = raw.get("nodes"), raw.get("links", raw.get("edges"))
    if not isinstance(nodes, list) or not isinstance(edges, list):
        return None
    allowed = {file["path"] for file in app.files}
    symbols_at = {}
    for symbol in app.symbols.values():
        loc = symbol["source"]
        symbols_at.setdefault((loc["path"], loc["line"]), []).append(symbol["id"])
    by_id, output_nodes, output_edges = {}, [], []
    for node in nodes[:MAX_SYMBOLS]:
        if not isinstance(node, dict) or not isinstance(node.get("id"), str):
            continue
        key = node["id"]
        if key in by_id:
            continue
        path = node.get("source_file")
        if isinstance(path, str) and path.startswith(str(app.source)+"/"):
            path = path[len(str(app.source))+1:]
        location = str(node.get("source_location") or "").lstrip("Ll").split(":")[0]
        line = int(location) if location.isascii() and location.isdigit() and len(location)<9 else 1
        source = dict(path=path, line=line) if isinstance(path, str) and path in allowed else None
        matches = symbols_at.get((path,line), []) if source else []
        label = str(node.get("label") or key)[:200]
        if len(matches) > 1:
            matches = [ident for ident in matches if app.symbols[ident]["label"].split(".")[-1] == label.removesuffix("()")]
        ident = "graphify:"+key[:500]
        by_id[key] = ident
        output_nodes.append(dict(id=ident,label=label,kind="code" if source else "external",source=source,
                                 symbol=matches[0] if len(matches)==1 else None))
    for edge in edges[:8000]:
        if not isinstance(edge, dict) or not isinstance(edge.get("source"), str) or not isinstance(edge.get("target"), str):
            continue
        source, target = by_id.get(edge["source"]), by_id.get(edge["target"])
        if source is None or target is None:
            continue
        path = edge.get("source_file")
        if isinstance(path, str) and path.startswith(str(app.source)+"/"):
            path = path[len(str(app.source))+1:]
        line = str(edge.get("source_location") or "").lstrip("Ll").split(":")[0]
        loc = dict(path=path,line=int(line) if line.isascii() and line.isdigit() and len(line)<9 else 1) if isinstance(path,str) and path in allowed else None
        output_edges.append(dict(source=source,target=target,relation=str(edge.get("relation") or "related")[:100],
                                 confidence=str(edge.get("confidence") or "UNKNOWN")[:40],location=loc))
    index.update(nodes=len(nodes),edges=len(edges),directed=raw.get("directed") is True,
                 truncated=len(nodes)>MAX_SYMBOLS or len(edges)>8000)
    return dict(nodes=output_nodes, edges=output_edges)


def runtime_entry(app, graph):
    """Offer importable exports or top-level factories from the parsed project."""
    if graph.get("inspection_only"):
        return None
    module = app.sites[graph["id"]]["module"]
    def valid(value):
        return isinstance(value, str) and all(part.isidentifier() for part in value.split("."))
    if not valid(module):
        return None
    for exported in graph["exports"]:
        if ":" not in exported:
            continue
        name, symbol = exported.rsplit(":", 1)
        if valid(name) and symbol.isidentifier() and app.modules.get(name) is not None:
            return dict(entry=name+":"+symbol, factory=False, required=[])
    scope = graph.get("scope", "")
    if scope and scope.isidentifier():
        defs = app.defs.get((module, scope), [])
        if len(defs)==1 and isinstance(defs[0][1], FUNCTIONS):
            fn=defs[0][1]
            args=fn.args
            positional=args.posonlyargs+args.args
            required=[arg.arg for arg in positional[:len(positional)-len(args.defaults)]]
            required += [arg.arg for arg,default in zip(args.kwonlyargs,args.kw_defaults) if default is None]
            return dict(entry=module+":"+scope, factory=True, required=required)
    return None


def project_result(app, raw, index, meta):
    code_map = normalize_graphify(app, raw, index)
    if code_map is None:
        if raw is not None:
            index = dict(engine="ast",status="graphify_invalid")
        code_map = dict(nodes=list(app.symbols.values()),edges=app.links)
    # Connect each semantic occurrence to its corresponding code-index node.
    # A common function can appear in several graphs; all use the same
    # Graphify symbol while retaining their separate registration IDs.
    mapped = {}
    for symbol in code_map["nodes"]:
        key = symbol.get("symbol") if index["engine"] != "ast" else symbol["id"]
        if key:
            mapped.setdefault(key, []).append(symbol["id"])
    for graph in app.graphs:
        graph["runtime_entry"] = runtime_entry(app,graph)
        for node in graph["nodes"]:
            ids = mapped.get(node["callback"].get("symbol"), [])
            if len(ids) == 1:
                node["index_symbol"] = ids[0]
        for edge in graph["edges"]:
            if edge.get("router"):
                ids = mapped.get(edge["router"].get("symbol"), [])
                if len(ids) == 1:
                    edge["router"]["index_symbol"] = ids[0]
    detect_architectures(app)
    index["source_revision"] = app.revision if index["engine"] != "graphify-import" else None
    callbacks = [
        dict(symbol=ident, module=module, name=name.rsplit(".",1)[-1], qualified=name, scope=name.rpartition(".")[0], source=app.symbols[ident]["source"])
        for (module, name), defs in app.defs.items() if len(defs)==1
        for ident, fn in defs if isinstance(fn, FUNCTIONS) and ident in app.symbols
    ]
    result = dict(application_version=1, revision=app.revision, files=app.files, graphs=app.graphs, callbacks=callbacks,
                  code_map=code_map, index=index, diagnostics=app.diagnostics, **meta)
    encoded = json.dumps(result,ensure_ascii=False,separators=(",",":"))
    if len(encoded.encode()) > 3_900_000:
        result["code_map"] = dict(nodes=code_map["nodes"][:1000], edges=[])
        result["index"]["truncated"] = True
        visible = {node["id"] for node in result["code_map"]["nodes"]}
        for graph in result["graphs"]:
            for node in graph["nodes"]:
                if node.get("index_symbol") not in visible:
                    node.pop("index_symbol", None)
            for edge in graph["edges"]:
                router = edge.get("router", {})
                if router.get("index_symbol") not in visible:
                    router.pop("index_symbol", None)
            for pattern in graph["architecture"]["patterns"]:
                for evidence in pattern["evidence"]:
                    if evidence.get("index_symbol") not in visible:
                        evidence.pop("index_symbol", None)
        result["limited"] = True
        encoded = json.dumps(result,ensure_ascii=False,separators=(",",":"))
    if len(encoded.encode()) > 3_900_000:
        raise ValueError("Project result exceeds limit")
    return result


def main():
    tmp = Path(sys.argv[1])
    app = Application(tmp/"source")
    app.inspect()
    raw, index = graphify_index(tmp, sys.argv[2], Path(sys.argv[3]))
    meta = json.loads((tmp/"metadata.json").read_bytes())
    print(json.dumps(project_result(app, raw, index, meta), ensure_ascii=False, separators=(",",":")))
