"""Recognize graph constructors which do not use StateGraph registrations.

Embedded alongside application.py. All references below are AST nodes in the
snapshot. A factory is followed only through an unambiguous return expression.
"""

_TEAM_BUILDERS = {
    "langgraph_supervisor.create_supervisor": "supervisor",
    "langgraph_supervisor.supervisor.create_supervisor": "supervisor",
    "langgraph_swarm.create_swarm": "swarm",
    "langgraph_swarm.swarm.create_swarm": "swarm",
}
_AGENT_BUILDERS = {
    "langchain.agents.create_agent",
    "langchain.agents.factory.create_agent",
    "langgraph.prebuilt.create_react_agent",
    "langgraph.prebuilt.chat_agent_executor.create_react_agent",
}


def _argument(call, name, pos=None):
    if not isinstance(call, ast.Call):
        return None
    if pos is not None and len(call.args) > pos:
        return call.args[pos]
    return next((k.value for k in call.keywords if k.arg == name), None)


def _string(expr):
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str) and 0 < len(expr.value) <= 256:
        return expr.value
    return None


def _decorated(app, module, fn, decorator):
    return any(app.api(module, d.func if isinstance(d, ast.Call) else d) == decorator
               for d in fn.decorator_list)


def _function_body(fn):
    """Skip local definitions. Their returns and calls belong to other scopes."""
    stack = list(reversed(fn.body))
    while stack:
        item = stack.pop()
        if not isinstance(item, FUNCTIONS + (ast.ClassDef, ast.Lambda)):
            yield item
            stack.extend(reversed(list(ast.iter_child_nodes(item))))


def _command_routes(app, graph, definitions):
    """Replace only the synthetic dynamic edges appended by Application.inspect.

    Declared destinations describe possible routes. Keep partial=True and
    leave mixed Send, parent graph and unresolved routes dynamic.
    """
    nodes = {n["id"]: n for n in graph["nodes"]}
    budget = MAX_GRAPH_ITEMS - len(nodes) - len(graph["edges"])
    expanded = []
    for edge in graph["edges"]:
        expanded.append(edge)
        if edge["kind"] != "dynamic" or edge.get("router"):
            continue
        callback = nodes.get(edge["source"], {}).get("callback", {})
        module, fn = definitions.get(callback.get("symbol"), (None, None))
        anno = fn.returns if fn else None
        if not (isinstance(anno, ast.Subscript) and app.api(module, anno.value) == "langgraph.types.Command"):
            continue
        literal = anno.slice
        if not (isinstance(literal, ast.Subscript)
                and app.api(module, literal.value) in ("typing.Literal", "typing_extensions.Literal")):
            continue
        values = literal.slice.elts if isinstance(literal.slice, ast.Tuple) else [literal.slice]
        if not values or len(values) > min(64, budget + 1):
            continue
        targets = list(dict.fromkeys(_string(x) for x in values))
        if any(t not in nodes and t != "__end__" for t in targets):
            continue
        calls = [(app.api(module, n.func), n) for n in _function_body(fn) if isinstance(n, ast.Call)]
        if not any(api == "langgraph.types.Command" and _argument(c, "goto") for api, c in calls):
            continue
        if any(api == "langgraph.types.Send" or (api == "langgraph.types.Command" and _argument(c, "graph"))
               for api, c in calls):
            continue
        budget -= len(targets) - 1
        location = ref(callback["definition"]["path"], anno)
        expanded[-1:] = [dict(source=edge["source"], target=t, kind="conditional", label="Command",
                              command=True, location=location) for t in targets]
    graph["edges"] = expanded


class _ArchitectureDiscovery:
    def __init__(self, app):
        self.app = app
        self.bindings, self.returns, self.lazy = {}, {}, {}
        self.registry, self.entries = [], []
        self.graphs = {app.sites[g["id"]]["call"]: g for g in app.graphs}
        self.consumed = set()
        self.added_nodes = 0

    def collect(self, module, scope, body):
        for stmt in body:
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                target = stmt.targets[0]
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                target = stmt.target
            else:
                continue
            if not isinstance(target, ast.Name):
                continue
            key = module, scope, target.id
            self.bindings[key] = stmt.value if key not in self.bindings else None
            if not scope and isinstance(stmt.value, ast.Dict):
                for k, v in zip(stmt.value.keys, stmt.value.values):
                    graph = _argument(v, "graph_like")
                    if graph and self.app.api(module, v.func).split(".")[-1] == "Agent":
                        self.registry.append((module, _string(k), graph))

    def index(self):
        functions = {}
        for graph in self.app.graphs:
            for export in graph["exports"]:
                module, _, name = export.partition(":")
                if name.isidentifier():
                    self.app.exports[module, name] = graph
        for module, info in self.app.modules.items():
            if info:
                self.collect(module, "", info[1].body)
        for (module, scope), defs in self.app.defs.items():
            if len(defs) != 1 or not self.app.modules.get(module):
                continue
            ident, fn = defs[0]
            if not isinstance(fn, FUNCTIONS):
                continue
            functions[ident] = module, fn
            self.collect(module, scope, fn.body)
            if "." not in scope and _decorated(self.app, module, fn, "langgraph.func.entrypoint"):
                self.entries.append((module, fn, ident))
            elif fn.body and isinstance(fn.body[-1], ast.Return) and not any(
                    isinstance(n, ast.Return) and n is not fn.body[-1] for n in _function_body(fn)):
                self.returns[ident] = module, scope, fn.body[-1].value
        # A lazy wrapper is an exported object, not an importable compiled graph.
        for (module, scope), defs in self.app.defs.items():
            if len(defs) != 1 or not self.app.modules.get(module):
                continue
            ident, cls = defs[0]
            if not isinstance(cls, ast.ClassDef) or not any(
                    isinstance(n, ast.AsyncFunctionDef) and n.name == "load" for n in cls.body):
                continue
            candidates = {}
            for fn in cls.body:
                if isinstance(fn, FUNCTIONS):
                    for stmt in fn.body:
                        if isinstance(stmt, (ast.Return, ast.Assign, ast.AnnAssign)) and stmt.value:
                            info = self.resolve(module, scope+"."+fn.name, stmt.value)
                            if self.api(info) in _AGENT_BUILDERS:
                                candidates[info[2]] = info
            if len(candidates) == 1:
                self.lazy[ident] = next(iter(candidates.values())), cls
        for graph in self.app.graphs:
            _command_routes(self.app, graph, functions)

    def binding(self, module, scope, expr):
        name = dotted(expr)
        if not name or len(name) > 1024:
            return None
        while scope:
            if (module, scope, name) in self.bindings:
                return module, scope, name
            scope = scope.rpartition(".")[0]
        # Follow imports and package re-exports, including module aliases.
        seen = set()
        while (module, name) not in seen and len(seen) < 32:
            seen.add((module, name))
            key = module, "", name
            if key in self.bindings or (module, name) in self.app.exports:
                return key
            first, _, tail = name.partition(".")
            alias = self.app.imports.get(module, {}).get(first)
            if not alias:
                break
            module, _, name = ".".join(filter(None, (alias, tail))).rpartition(".")
        return None

    def resolve(self, module, scope, expr):
        """Return the originating expression, retaining the outer compile site."""
        compiled, lazy = None, None
        seen = set()
        while expr and expr not in seen and len(seen) < 32:
            seen.add(expr)
            if isinstance(expr, ast.Call):
                if isinstance(expr.func, ast.Attribute) and expr.func.attr in ("compile", "with_config"):
                    if expr.func.attr == "compile":
                        compiled = expr
                    expr = expr.func.value
                    continue
                api = self.app.api(module, expr.func)
                if api in _TEAM_BUILDERS or api in _AGENT_BUILDERS:
                    break
                target = self.app.target(module, scope, expr.func)
                if target and target[0] in self.lazy:
                    origin, lazy = self.lazy[target[0]]
                    module, scope, expr, compiled, _ = origin
                    break
                if not target or target[0] not in self.returns:
                    break
                module, scope, expr = self.returns[target[0]]
                continue
            key = self.binding(module, scope, expr)
            if not key:
                break
            module, scope, name = key
            graph = self.app.exports.get((module, name))
            if not scope and graph and f"{module}:{name}" in graph["exports"]:
                site = self.app.sites[graph["id"]]
                module, scope, expr = site["module"], site["scope"], site["call"]
                break
            expr = self.bindings.get(key)
        return module, scope, expr, compiled, lazy

    def api(self, info):
        return self.app.api(info[0], info[2].func) if isinstance(info[2], ast.Call) else ""

    def location(self, module, expr):
        return ref(self.app.modules[module][0], expr)

    def create(self, info, name, kind, hints, exports):
        module, scope, expr, compiled, lazy = info
        path = self.app.modules[module][0]
        if len(self.app.graphs) >= MAX_GRAPHS:
            self.app.warn(path, "Graph count limit", expr)
            return None
        ident = f"{path}:{scope or '<module>'}:{name}:{expr.lineno}:{len(self.app.graphs)}"
        graph = dict(id=ident, name=module+":"+(scope+"." if scope else "")+name, kind=kind,
                     source=ref(path, expr), scope=scope, nodes=[], edges=[], schemas={},
                     exports=[], architecture_hints=hints, editable=False, partial=True)
        self.app.sites[ident] = dict(module=module, path=path, scope=scope, name=name, call=expr,
                                     nodes={}, edges={}, statement=None, compile=None, agents={}, agent_modules={})
        self.graphs[expr] = graph
        self.app.graphs.append(graph)
        if lazy or (hints[0] in ("supervisor", "swarm") and not compiled):
            graph["inspection_only"] = True
        for mod, symbol in exports:
            graph["exports"].append(f"{mod}:{symbol}")
            self.app.exports[mod, symbol] = graph
        return graph

    def functional(self, module, fn, ident):
        info = module, "", fn, None, None
        graph = self.create(info, fn.name, "Functional API", ["functional"], [(module, fn.name)])
        if not graph:
            return
        diagram = _DiscoveredDiagram(self, graph)
        entry = diagram.node(fn.name, "task", fn.name, graph["source"], symbol=ident)
        diagram.edge("__start__", entry, graph["source"])
        for call in _function_body(fn):
            if not diagram.room():
                break
            if not isinstance(call, ast.Call):
                continue
            target = self.app.target(module, fn.name, call.func)
            api = self.app.api(module, call.func)
            label = dotted(call.func)
            symbol = None
            if target and isinstance(target[1], FUNCTIONS):
                origin = module_name(self.app.symbols[target[0]]["source"]["path"])
                if not _decorated(self.app, origin, target[1], "langgraph.func.task"):
                    continue
                role, symbol = "task", target[0]
            elif api == "langgraph.types.interrupt":
                role = "human"
            elif api.endswith((".invoke", ".ainvoke")) and any(
                    x in api.lower() for x in ("model", "llm", "chat")):
                role = "model"
            else:
                continue
            loc = self.location(module, call)
            name = (label.rpartition(".")[0] if role == "model" else label).split(".")[-1] or label
            child = diagram.node(name, role, label, loc, symbol=symbol)
            diagram.edge(entry, child, loc, "call")
        diagram.edge(entry, "__end__", graph["source"])

    def discover(self):
        self.index()
        for entry in self.entries:
            self.functional(*entry)
        roots = {}
        for (module, scope, name), expr in self.bindings.items():
            if scope or not isinstance(expr, ast.Call):
                continue
            info = self.resolve(module, "", expr)
            api = self.api(info)
            if api not in _TEAM_BUILDERS and api not in _AGENT_BUILDERS:
                continue
            if info[2] in self.graphs:
                # Direct create_agent assignments already have an editable
                # graph. A module-level factory call may also export it.
                graph = self.graphs[info[2]]
                export = f"{module}:{name}"
                if graph["scope"] and export not in graph["exports"]:
                    graph["exports"].append(export)
                    self.app.exports[module, name] = graph
                    if info[4]:
                        graph["inspection_only"] = True
                continue
            root = roots.setdefault(info[2], [info, name, []])
            if api not in _TEAM_BUILDERS or info[3]:
                root[:2] = info, name
                root[2].append((module, name))
        for module, scope, expr in self.returns.values():
            if "." in scope or not isinstance(expr, (ast.Call, ast.Name)):
                continue
            info = self.resolve(module, scope, expr)
            api = self.api(info)
            if info[1] == scope and (api in _TEAM_BUILDERS or api in _AGENT_BUILDERS):
                roots.setdefault(info[2], [info, "workflow", []])

        registered = [(module, key, expr, self.resolve(module, "", expr)[2])
                      for module, key, expr in self.registry]
        public = {expr for _, _, _, expr in registered}
        for info, name, exports in roots.values():
            kind = _TEAM_BUILDERS.get(self.api(info))
            if kind:
                graph = self.create(info, name, kind.title(), [kind], exports)
                if graph:
                    graph["agent_count"] = 0
                    _DiscoveredDiagram(self, graph).team(info, kind)
        for info, name, exports in roots.values():
            module, scope, call, _, lazy = info
            if call in self.graphs or (call in self.consumed and call not in public):
                continue
            api = self.api(info)
            if api not in _AGENT_BUILDERS:
                continue
            hints = ["react"] if api.endswith("create_react_agent") else []
            tools, model = _argument(call, "tools", 1), _argument(call, "model", 0)
            if tools and not isinstance(tools, ast.Constant) and not (
                    isinstance(tools, (ast.List, ast.Tuple)) and not tools.elts):
                hints.append("tool-calling")
            if lazy and any(isinstance(n, ast.Call) and self.app.api(module, n.func) in (
                    "langchain_mcp_adapters.client.MultiServerMCPClient", "langchain_mcp_adapters.tools.load_mcp_tools",
                    "mcp.ClientSession") for n in ast.walk(lazy)):
                hints.append("mcp")
            graph = self.create(info, name, "LangChain agent", hints or ["agent"], exports)
            if graph:
                graph["agent"] = dict(model=_string(model), model_expression=dotted(model) or _string(model) or "",
                                      tools=[dotted(t) or "dynamic" for t in tools.elts[:64]]
                                      if isinstance(tools, (ast.List, ast.Tuple)) else ([] if tools is None else None),
                                      editable_tools=False, editable_model=False)
                graph["agent_count"] = 1
                _DiscoveredDiagram(self, graph).agent(info, api)

        for module, key, expr, origin in registered:
            graph = self.graphs.get(origin)
            if graph and key:
                aliases = graph.setdefault("registry_ids", [])
                if key not in aliases and len(aliases) < MAX_GRAPH_ITEMS:
                    aliases.append(key)
            else:
                self.app.warn(self.app.modules[module][0], "Unresolved agent registry entry: "+(key or "dynamic"), expr)


class _DiscoveredDiagram:
    """Keep schematic edges distinct from editable Python registrations."""
    def __init__(self, discovery, graph):
        self.reader, self.graph = discovery, graph
        self.site = discovery.app.sites[graph["id"]]
        self.ids = {"__start__", "__end__", "__dynamic__"}
        self.expanded = set()

    def room(self):
        if (self.reader.added_nodes < 2000 and
                len(self.graph["nodes"]) + len(self.graph["edges"]) < MAX_GRAPH_ITEMS - 4):
            return True
        if not self.graph.get("truncated"):
            self.graph["truncated"] = True
            self.reader.app.warn(self.site["path"], "Graph item limit", self.site["call"])
        return False

    def node(self, name, role, label, loc, symbol=None, info=None):
        name = name[:256]
        key, index = name, 1
        while key in self.ids:
            index += 1
            key = f"{name}-{index}"
        self.ids.add(key)
        self.reader.added_nodes += 1
        cb = dict(label=label[:256], partial=True)
        if symbol:
            cb.update(symbol=symbol, definition=self.reader.app.symbols[symbol]["source"])
        node = dict(id=key, kind="node", role=role, callback=cb, location=loc)
        if info and isinstance(info[2], ast.Call):
            self.site["agents"][key] = info[2]
            self.site["agent_modules"][key] = info[0]
            existing = self.reader.graphs.get(info[2])
            if existing and existing is not self.graph:
                node.update(kind="subgraph", subgraph=existing["id"])
        self.graph["nodes"].append(node)
        return key

    def edge(self, source, target, loc, label=None, conditional=False):
        if len(self.graph["nodes"])+len(self.graph["edges"]) >= MAX_GRAPH_ITEMS:
            return
        edge = dict(source=source, target=target, kind="conditional" if conditional else "edge",
                    location=loc, confidence="INFERRED")
        if label:
            edge["label"] = label
        self.graph["edges"].append(edge)

    def agent(self, info, api):
        loc = self.graph["source"]
        model = self.node("model", "model", dotted(_argument(info[2], "model", 0)) or api, loc)
        self.edge("__start__", model, loc)
        if "tool-calling" in self.graph["architecture_hints"]:
            tools = _argument(info[2], "tools", 1)
            tool = self.node("tools", "tools", dotted(tools) or "tools", self.reader.location(info[0], tools))
            self.edge(model, tool, loc, "tools", True)
            self.edge(tool, model, loc)
        self.edge(model, "__end__", loc, conditional="tool-calling" in self.graph["architecture_hints"])

    def team(self, info, kind, parent=None, depth=0):
        module, scope, call, _, _ = info
        self.expanded.add(call)
        loc = self.reader.location(module, call)
        if not parent and kind == "supervisor":
            name = _string(_argument(call, "supervisor_name")) or "supervisor"
            parent = self.node(name, "supervisor", self.reader.api(info), loc, info=info)
            self.edge("__start__", parent, loc)
            self.edge(parent, "__end__", loc, "finish", True)
        mod, level, agents, _, _ = self.reader.resolve(module, scope, _argument(call, "agents", 0))
        if not isinstance(agents, (ast.List, ast.Tuple)) or depth >= 16:
            self.edge(parent or "__start__", "__dynamic__", loc, "handoff", True)
            return
        handoffs = []
        for item in agents.elts:
            if not self.room():
                break
            child = self.reader.resolve(mod, level, item)
            origin, _, expr, compiled, _ = child
            api = self.reader.api(child)
            nested = _TEAM_BUILDERS.get(api) == "supervisor"
            name = (_string(_argument(expr, "supervisor_name")) or _string(_argument(compiled, "name"))
                    or _string(_argument(expr, "name")) or dotted(item))
            if not name or isinstance(item, ast.Starred) or (nested and expr in self.expanded):
                self.edge(parent or "__start__", "__dynamic__", loc, "handoff", True)
                continue
            child_loc = self.reader.location(origin, expr) if expr else self.reader.location(mod, item)
            role = "supervisor" if nested else "agent"
            key = self.node(name, role, api or name, child_loc, info=child)
            self.reader.consumed.add(expr)
            self.graph["agent_count"] += 1
            if parent:
                self.edge(parent, key, loc, "handoff", True)
                self.edge(key, parent, child_loc, "return")
            else:
                handoffs.extend(self.handoffs(child, key))
                self.edge(key, "__end__", child_loc, "finish", True)
            if nested:
                if "hierarchical-supervisor" not in self.graph["architecture_hints"]:
                    self.graph["architecture_hints"].insert(0, "hierarchical-supervisor")
                self.team(child, "supervisor", key, depth+1)
        if kind == "swarm":
            default = _string(_argument(call, "default_active_agent"))
            self.edge("__start__", default if default in self.ids else "__dynamic__", loc)
            for source, target, location in handoffs:
                if not self.room():
                    break
                self.edge(source, target if target in self.ids else "__dynamic__", location, "handoff", True)

    def handoffs(self, info, key):
        module, scope, expr, _, _ = info
        mod, level, tools, _, _ = self.reader.resolve(module, scope, _argument(expr, "tools", 1))
        if isinstance(tools, (ast.List, ast.Tuple)):
            for value in tools.elts[:64]:
                tool = self.reader.resolve(mod, level, value)
                if self.reader.api(tool) in ("langgraph_swarm.create_handoff_tool", "langgraph_swarm.handoff.create_handoff_tool"):
                    yield key, _string(_argument(tool[2], "agent_name", 0)), self.reader.location(tool[0], tool[2])


def discover_architectures(app):
    _ArchitectureDiscovery(app).discover()
