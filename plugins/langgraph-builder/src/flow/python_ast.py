"""Static reader and surgical rewriter, embedded in the Rust executable.

Run in an isolated interpreter. No imports from the workspace, module loading,
evaluation, or execution of the supplied Python. Only literal graph operations
in one lexical scope can be synchronized.
"""
import ast
import io
import json
import resource
import signal
import sys
import tokenize

resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
signal.alarm(6)


class Invalid(Exception):
    pass


def require(ok, node, message="Проверьте аргументы вызова LangGraph."):
    if not ok:
        raise Invalid(f"Строка {node.lineno}. {message}")


def literal(node):
    require(isinstance(node, ast.Constant) and isinstance(node.value, str), node,
            "Укажите строковый идентификатор в кавычках.")
    return node.value


def ref(node):
    if isinstance(node, ast.Name) and node.id in ("START", "END"):
        return node.id
    key = literal(node)
    require(key not in ("START", "END"), node, "Укажите START и END без кавычек.")
    return key


def function(node):
    if isinstance(node, ast.Lambda):
        return "lambda"
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return function(node.value) + "." + node.attr
    require(False, node, "Укажите функцию узла или перехода по имени либо через lambda.")


def arguments(call, *fields):
    require(len(call.args) + len(call.keywords) == len(fields), call)
    args = dict(zip(fields, call.args))
    for arg in call.keywords:
        require(arg.arg in fields and arg.arg not in args, arg)
        args[arg.arg] = arg.value
    return [args[k] for k in fields]


def step_config(action):
    """Optional metadata on the Builder's own step() factory."""
    if not isinstance(action, ast.Call) or not action.keywords or action.keywords[0].arg == "key":
        return None
    require(len(action.keywords) == 1 and len(action.args) == 1, action)
    option = action.keywords[0]
    if option.arg == "branches":
        require(isinstance(option.value, ast.List), option, "В branches нужен список имён веток.")
        return "fork", {"branches": [literal(k) for k in option.value.elts]}
    if option.arg == "approval":
        require(isinstance(option.value, ast.Constant) and isinstance(option.value.value, str),
                option, "Укажите текст согласования в кавычках.")
        return "approval", {"prompt": option.value.value}
    require(option.arg == "merge", option, "Укажите branches, merge или approval.")
    return "join", {"merge": literal(option.value)}


def operation(call):
    method = call.func.attr
    if method == "add_node":
        if len(call.args) + len(call.keywords) == 1:
            action, = arguments(call, "node")
            require(isinstance(action, (ast.Name, ast.Attribute)), action)
            key = function(action).split(".")[-1]
        else:
            name, action = arguments(call, "node", "action")
            key = literal(name)
        if isinstance(action, ast.Call) and isinstance(action.func, ast.Name) and action.func.id == "step":
            arg = action.args[0] if step_config(action) else arguments(action, "key")[0]
            require(literal(arg) == key, arg, "В step нужен идентификатор этого же блока.")
            callback = None
        else:
            callback = function(action)
        return ("node", key), (callback, {}, action)
    if method == "add_edge":
        src, dst = arguments(call, "start_key", "end_key")
        if isinstance(src, ast.List):
            parents = [literal(n) for n in src.elts]
            require(2 <= len(parents) <= 8 and len(set(parents)) == len(parents), src,
                    "Для объединения укажите список из 2–8 разных последних узлов веток.")
            return ("wait", ref(dst)), (None, {"next": dst}, src)
        source, targets = ref(src), {"next": dst}
    elif method in ("set_entry_point", "set_finish_point"):
        key, = arguments(call, "key")
        if method == "set_entry_point":
            source, targets = "START", {"next": key}
        else:
            source, targets = literal(key), {"next": None}
    elif method == "add_conditional_edges":
        src, path, mapping = arguments(call, "source", "path", "path_map")
        require(isinstance(mapping, ast.Dict) and 1 <= len(mapping.keys) <= 8 and all(mapping.keys),
                mapping, "Задайте явный словарь из 1–8 строковых веток.")
        targets = {literal(k): v for k, v in zip(mapping.keys, mapping.values)}
        require(len(targets) == len(mapping.keys), mapping, "В словаре повторяется имя ветки.")
        return ("edge", ref(src)), (function(path), targets, path)
    else:
        require(False, call, "Поддерживаются add_node, add_edge и add_conditional_edges.")
    return ("edge", source), (None, targets, None)


def graph_scope(module):
    functions = [s for s in module.body if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef))]
    hooks = [s for s in functions if s.name == "configure"]
    if hooks:
        fn = hooks[0]
        require(len(hooks) == 1 and isinstance(fn, ast.FunctionDef) and not fn.decorator_list
                and len(fn.args.args) == 2 and fn.args.args[1].arg == "step", fn,
                "Нужна одна функция configure(graph, step).")
        return fn.body, fn.args.args[0].arg, True
    # A self-contained, hand-written StateGraph can use a different local
    # builder name. Never merge calls from two separate graphs.
    scopes = [(scope.body, s.targets[0].id) for scope in [module, *functions] for s in scope.body
              if isinstance(s, ast.Assign) and len(s.targets) == 1 and isinstance(s.targets[0], ast.Name)
              and isinstance(s.value, ast.Call) and isinstance(s.value.func, ast.Name)
              and s.value.func.id == "StateGraph"]
    if len(scopes) != 1:
        raise Invalid("Укажите один StateGraph или функцию configure(graph, step).")
    return scopes[0][0], scopes[0][1], False


def parse(text):
    module = ast.parse(text)
    body, builder, hook = graph_scope(module)
    ops, counts = {}, {}
    for stmt in body:
        call = stmt.value if isinstance(stmt, ast.Expr) else None
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and (
                isinstance(call.func.value, ast.Name) and call.func.value.id == builder):
            key, (action, targets, expr) = operation(call)
            if key[0] == "wait" or (key[0] == "edge" and key in ops and action is None and ops[key][1] is None):
                counts[key] = counts.get(key, 0) + 1
                require(counts[key] < 8 or key[0] == "wait", stmt, "Допускается до 8 параллельных веток.")
                key = ("wait" if key[0] == "wait" else "extra", (key[1], counts[key]))
            require(key not in ops, stmt, "Блок или его исходящий переход объявлен дважды.")
            require(len(ops) < 300, stmt, "Слишком много узлов или переходов.")
            ops[key] = (stmt, action, targets, expr)
        elif isinstance(stmt, (ast.Pass, ast.FunctionDef, ast.AsyncFunctionDef)) or (
                isinstance(call, ast.Constant) and isinstance(call.value, str)):
            continue
        else:
            nested = any(isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)
                         and n.value.id == builder and n.attr != "compile" for n in ast.walk(stmt))
            require(not nested and not hook, stmt,
                    "Объявляйте связи и узлы отдельными вызовами. Динамические конструкции не синхронизируются.")
    if not ops:
        raise Invalid("Добавьте узлы и связи в configure или StateGraph.")
    return module, builder, ops


def iteration_limit(module):
    found = None
    for stmt in module.body:
        targets = stmt.targets if isinstance(stmt, ast.Assign) else (
            [stmt.target] if isinstance(stmt, (ast.AnnAssign, ast.AugAssign)) else [])
        if not any(isinstance(t, ast.Name) and t.id == "MAX_ITERATIONS" for t in targets):
            continue
        require(found is None and len(targets) == 1 and not isinstance(stmt, ast.AugAssign) and
                isinstance(stmt.value, ast.Constant) and type(stmt.value.value) is int and
                1 <= stmt.value.value <= 50, stmt,
                "Укажите MAX_ITERATIONS один раз целым числом от 1 до 50.")
        found = stmt
    return found


def dictionary(expr):
    require(isinstance(expr, ast.Dict) and all(expr.keys), expr,
            "В STATE_ACCESS используйте явные словари со строковыми ключами.")
    pairs = {literal(k): v for k, v in zip(expr.keys, expr.values)}
    require(len(pairs) == len(expr.keys), expr, "В STATE_ACCESS повторяется ключ.")
    return pairs


def state_access(module):
    """Only a module-level literal can describe data flow without executing callbacks."""
    declaration, rules = None, {}
    for stmt in module.body:
        targets = stmt.targets if isinstance(stmt, ast.Assign) else (
            [stmt.target] if isinstance(stmt, ast.AnnAssign) else [])
        if not any(isinstance(t, ast.Name) and t.id == "STATE_ACCESS" for t in targets):
            continue
        require(declaration is None and len(targets) == 1 and stmt.value is not None, stmt,
                "Объявите STATE_ACCESS один раз на уровне модуля.")
        declaration = stmt
        for key, row in dictionary(stmt.value).items():
            ports = dictionary(row)
            require(ports.keys() == {"reads", "writes"}, row,
                    "Для узла в STATE_ACCESS укажите только reads и writes.")
            rules[key] = {}
            for port, fields in ports.items():
                require(isinstance(fields, ast.List), fields, "Для reads и writes нужны списки имён полей.")
                names = [literal(field) for field in fields.elts]
                require(len(set(names)) == len(names), fields, "В списке полей State есть повторы.")
                rules[key][port] = names
    # Do not silently drop non-literal updates, e.g. STATE_ACCESS[id] = rule.
    for stmt in module.body:
        if stmt is declaration:
            continue
        if "STATE_ACCESS" in bindings_from_statement(stmt):
            raise Invalid(f"Строка {stmt.lineno}. Имя STATE_ACCESS занято.")
        for expr in ast.walk(stmt):
            target = expr
            if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute):
                if expr.func.attr not in ("update", "setdefault", "pop", "clear", "extend", "append"):
                    continue
                target = expr.func.value
            elif not isinstance(getattr(expr, "ctx", None), (ast.Store, ast.Del)):
                continue
            while isinstance(target, (ast.Subscript, ast.Attribute)):
                target = target.value
            require(not (isinstance(target, ast.Name) and target.id == "STATE_ACCESS"), expr,
                    "Задайте STATE_ACCESS одним словарём на уровне модуля.")
    return declaration, rules


def project(parsed, spec, callbacks):
    module, _, ops = parsed
    limit = iteration_limit(module)
    spec = dict(spec)
    if limit is None:
        spec.pop("max_iterations", None)
    else:
        spec["max_iterations"] = limit.value.value
    _, access = state_access(module)
    if access:
        spec["state_access"] = access
    else:
        spec.pop("state_access", None)
    old = {n["id"]: n for n in spec["nodes"]}
    start = next(k for k, n in old.items() if n["kind"] == "start")
    ends = [k for k, n in old.items() if n["kind"] == "end"]
    nodes = {start: old[start]}
    for (op, key), (stmt, callback, _, expr) in ops.items():
        if op != "node":
            continue
        kind = old.get(key, {}).get("kind")
        require(kind not in ("start", "end", "model", "tool"), stmt, "Идентификатор блока уже занят.")
        metadata = step_config(expr)
        if metadata:
            nodes[key] = dict(id=key, kind=metadata[0], config=metadata[1])
        elif callback is None:
            require(kind is not None and kind not in ("python", "router"), stmt,
                    "Для нового узла укажите функцию вместо step. Создавайте встроенные блоки на схеме.")
            nodes[key] = old[key]
        else:
            nodes[key] = dict(id=key, kind="python", config={"action": callback})
            callbacks[key] = (expr, callback, False)
    edges = []
    routers = {e["from"]: e["to"] for e in spec["edges"] if old[e["to"]]["kind"] == "router"}
    for e in spec["edges"]:
        if e["in"] != "flow" and nodes.get(e["to"], {}).get("kind") in ("agent", "loop", "parallel", "subgraph"):
            edges.append(e)
            nodes[e["from"]] = old[e["from"]]

    def connect(src, out, dst):
        edges.append({"from": src, "out": out, "to": dst, "in": "flow"})

    def destination(dest):
        dst = "END" if dest is None else ref(dest)
        if dst == "END":
            dst = "end" if "end" in ends else ends[0]
        require(dst in ends or ("node", dst) in ops, stmt,
                "Цель связи должна ссылаться на объявленный узел или END.")
        if dst in ends:
            nodes[dst] = old[dst]
        return dst

    def synthetic(kind, anchor, previous=None):
        if previous and previous not in nodes:
            return previous
        prefix = kind + "_" + anchor[:50]
        key, index = prefix, 0
        while key in old or key in nodes:
            index += 1
            key = f"{prefix}_{index}"
        return key

    extras = {}
    for (op, key), (_, _, targets, _) in ops.items():
        if op == "extra":
            extras.setdefault(key[0], []).append(targets["next"])
    for (op, key), (stmt, path, targets, expr) in ops.items():
        if op == "wait":
            parents = [literal(s) for s in expr.elts]
            require(all(("node", p) in ops for p in parents), stmt,
                    "Все узлы в списке объединения должны быть объявлены.")
            dst = destination(targets["next"])
            if nodes[dst]["kind"] == "join":
                join = dst
            else:
                # A native barrier targeting a function runs the function
                # immediately after a visual join. Keep that function intact.
                prior = next((e["to"] for e in spec["edges"] if e["from"] in parents
                              and old[e["to"]]["kind"] == "join"), None)
                join = synthetic("join", dst, prior)
                nodes[join] = dict(id=join, kind="join", config={"merge": "join"})
                connect(join, "next", dst)
            for parent in parents:
                connect(parent, "next", join)
            continue
        if op != "edge":
            continue
        src = start if key == "START" else key
        require(src in nodes and (key == "START" or ("node", key) in ops), stmt,
                "Начало связи должно ссылаться на START или объявленный узел.")
        if key in extras or nodes[src]["kind"] == "fork":
            require(path is None, stmt, "Задайте параллельные ветки отдельными вызовами add_edge.")
            heads = [destination(d) for d in [targets["next"], *extras.get(key, [])]]
            require(len(set(heads)) == len(heads), stmt, "Укажите разные первые узлы параллельных веток.")
            if nodes[src]["kind"] != "fork":
                prior = next((e["to"] for e in spec["edges"] if e["from"] == src
                              and old[e["to"]]["kind"] == "fork"), None)
                fork = synthetic("fork", src, prior)
                ports = heads if not set(heads) & {"model","tool","next","exhausted"} else [
                    f"branch_{i+1}" for i in range(len(heads))]
                nodes[fork] = dict(id=fork, kind="fork", config={"branches": ports})
                connect(src, "next", fork)
                src = fork
            ports = nodes[src]["config"]["branches"]
            require(len(ports) == len(heads), stmt, "Число вызовов add_edge должно совпадать с branches.")
            for port, dst in zip(ports, heads):
                connect(src, port, dst)
            continue
        if nodes[src]["kind"] in ("condition", "approval"):
            require(path == "_builtin_route", stmt, "Для встроенного условия или согласования используйте _builtin_route.")
        elif path is not None:
            rid = synthetic("route", src, routers.get(src))
            nodes[rid] = dict(id=rid, kind="router", config={"router": path, "branches": list(targets)})
            callbacks[rid] = (expr, path, True)
            connect(src, "next", rid)
            src = rid
        for port, dest in targets.items():
            connect(src, port, destination(dest))
    return dict(spec, nodes=list(nodes.values()), edges=edges)


def bindings_from_statement(stmt):
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        yield stmt.name
    elif isinstance(stmt, (ast.ImportFrom, ast.Import)):
        for alias in stmt.names:
            yield alias.asname or alias.name.split(".")[0]
    elif isinstance(stmt, (ast.Assign, ast.AnnAssign)):
        for target in stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]:
            if isinstance(target, ast.Name):
                yield target.id


def callback_definitions(module):
    """Resolve only a single, direct definition in the graph's lexical scope."""
    local, _, _ = graph_scope(module)
    definitions = {}
    for body in [module.body] if local is module.body else [module.body, local]:
        seen = set()
        for stmt in body:
            for name in bindings_from_statement(stmt):
                fn = None
                if name not in seen:
                    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        fn = stmt
                    elif isinstance(stmt, (ast.Assign, ast.AnnAssign)) and isinstance(stmt.value, ast.Lambda):
                        fn = stmt.value
                definitions[name] = fn
                seen.add(name)
    return definitions


INTERNAL = {"iteration", "fork", "branch", "branch_path", "branches", "branch_states",
            "review", "revision", "status", "reason", "visits", "trace", "route"}
PORTS = ("reads", "writes")


def partial_access(fn, result, fields):
    return (result["partial"] or bool(getattr(fn, "decorator_list", []))
            or bool(set(result["reads"]) - fields - INTERNAL)
            or bool(set(result["writes"]) - fields))


def project_access(parsed, spec):
    callbacks = {}
    projected = project(parsed, spec, callbacks)
    definitions = callback_definitions(parsed[0]) if callbacks else {}
    fields = {"question", "text", *(f["name"] for f in spec.get("state_fields", []))}
    rules = projected.get("state_access", {})
    summary, sources, cache = {}, {}, {}
    for key, (expr, name, router) in callbacks.items():
        fn = expr if isinstance(expr, ast.Lambda) else definitions.get(name)
        if fn is None:
            summary[key] = dict(function=name, param=None, line=None, partial=True, manual=key in rules,
                                reads=[], writes=[], internal_reads=[])
            continue
        if (fn, router) not in cache:
            cache[fn, router] = analyze_access(fn, router=router)
        result = cache[fn, router]
        sources[key] = (fn, result)
        ports = {port: [k for k in result[port] if k in fields] for port in PORTS}
        # Don't expose arbitrary string literals, unknown keys or private data
        # in the inspector. Metadata is never an editable channel.
        partial = partial_access(fn, result, fields)
        summary[key] = dict(function=name, param=result["param"], line=fn.lineno, partial=partial, manual=key in rules,
                            internal_reads=[k for k in result["reads"] if k in INTERNAL], **ports)
        if key not in rules and any(ports.values()):
            rules[key] = dict(inferred=True, **ports)
    if rules:
        projected["state_access"] = rules
    return {"spec": projected, "state_analysis": summary}, sources


def same_ports(a, b):
    return all(set(a.get(p, [])) == set(b.get(p, [])) for p in PORTS)


def edit_callbacks(text, parsed, spec, previous):
    # Topology has already been rewritten. Resolve again so a lambda inside
    # a changed add_conditional_edges call has the right byte offsets.
    data, sources = project_access(parsed, spec)
    requested, old = spec.get("state_access", {}), previous.get("state_access", {})
    fields = {k: {"name": k, "type": "str", "reducer": "replace"} for k in ("question", "text")}
    fields.update((f["name"], f) for f in spec.get("state_fields", []))
    known = {*fields, *(f["name"] for f in previous.get("state_fields", []))}
    previous_nodes = {n["id"]: n for n in previous.get("nodes", [])}
    targets = {}
    for node in spec["nodes"]:
        key = node["id"]
        rule, prior = requested.get(key, {}), old.get(key, {})
        if prior == rule or not (rule.get("inferred") or (not rule and prior.get("inferred"))):
            continue
        # A renamed/rebound handler takes its own fields. Never transfer an
        # old function's permissions or body to the new one.
        old_config = previous_nodes.get(key, {}).get("config", {})
        attr = "action" if node["kind"] == "python" else "router"
        if key in previous_nodes and old_config.get(attr) != node["config"].get(attr):
            continue
        if key not in sources:
            if rule and prior != rule:
                raise Invalid("Не удалось найти функцию узла. Откройте её определение в agent/graph.py.")
            continue
        fn, result = sources[key]
        before = {p: [k for k in result[p] if k in known] for p in PORTS}
        after = {p: rule.get(p, []) for p in PORTS}
        if same_ports(before, after):
            continue
        require(not partial_access(fn, result, known), fn,
                "Поля функции определены частично. Измените их в редакторе Python.")
        targets[key] = (before, after)
    if not targets:
        return text, data
    buf, span, segment, nl, _ = source_spans(text)
    patches, visited = [], set()
    for key, (before, after) in targets.items():
        fn, analysis = sources[key]
        if fn in visited:
            continue
        visited.add(fn)
        for other, (candidate, _) in sources.items():
            if candidate is fn and other != key:
                require(other in targets and same_ports(targets[other][1], after), fn,
                        "Эту функцию используют несколько блоков. Измените общую функцию в Python.")
        patches.extend(patch_function(fn, analysis, before, after, fields, span, segment, nl))
    text = apply_patches(buf, patches)
    checked, _ = project_access(parse(text), spec)
    for key, (_, after) in targets.items():
        require(same_ports(checked["state_analysis"][key], after), sources[key][0],
                "Изменение затронет другие поля State. Отредактируйте выражение в Python.")
    return text, checked


def retain_native_edges(current, desired):
    """Keep the original shorthand when it expresses the full configuration.

    Only transform generated single-line statements, never user source. New
    labels or a custom reducer need explicit Builder step() declarations.
    """
    fan_sources = {key[0] for op, key in current if op == "extra"}
    barriers = {key[0] for op, key in current if op == "wait"}
    if not fan_sources and not barriers:
        return desired
    _, _, ops = parse(desired)
    lines = desired.splitlines(keepends=True)
    for (op, key), (stmt, _, _, action) in ops.items():
        if op != "node" or ("node", key) in current:
            continue
        meta = step_config(action)
        if not meta or meta[0] == "approval":
            continue
        if meta[0] == "fork":
            incoming = [(src, s) for (typ, src), (s, path, targets, _) in ops.items()
                        if typ == "edge" and not path and ref(targets["next"]) == key]
            if len(incoming) != 1 or incoming[0][0] not in fan_sources:
                continue
            src, link = incoming[0]
            paths = [(s, t["next"]) for (typ, name), (s, _, t, _) in ops.items()
                     if (typ == "edge" and name == key) or (typ == "extra" and name[0] == key)]
            if meta[1]["branches"] != [ref(dst) for _, dst in paths]:
                continue
            for path, target in paths:
                source = "START" if src == "START" else json.dumps(src)
                lines[path.lineno-1] = f'    graph.add_edge({source}, {json.dumps(ref(target))})\n'
        else:
            # A nested join can itself be a source in its parent's list.
            # Alternative conditional exits do not form a static barrier.
            if ("edge", key) not in ops or ("wait", (key, 1)) not in ops:
                continue
            link, path, targets, _ = ops["edge", key]
            if path or meta[1]["merge"] != "join" or ref(targets["next"]) not in barriers:
                continue
            barrier, _, _, parents = ops["wait", (key, 1)]
            ends = ast.get_source_segment(desired, parents)
            dest = ast.get_source_segment(desired, targets["next"])
            lines[barrier.lineno-1] = f'    graph.add_edge({ends}, {dest})\n'
        lines[link.lineno-1] = lines[stmt.lineno-1] = ""
    return "".join(lines)


def source_spans(text):
    # AST offsets count UTF-8 bytes, not codepoints. Leave untouched regions,
    # including CRLF, inline comments and function bodies, byte-for-byte intact.
    nl = "\r\n" if "\r\n" in text else "\n"
    buf = text.encode()
    offsets = [0]
    for line in buf.splitlines(True):
        offsets.append(offsets[-1] + len(line))

    def span(node):
        return offsets[node.lineno-1]+node.col_offset, offsets[node.end_lineno-1]+node.end_col_offset

    def segment(node):
        a, b = span(node)
        return buf[a:b].decode()

    return buf, span, segment, nl, offsets


def apply_patches(buf, patches):
    limit = len(buf)
    for a, b, replacement in sorted(patches, reverse=True):
        if not 0 <= a <= b <= limit:
            raise Invalid("Правки пересекаются. Измените эту функцию в Python.")
        buf = buf[:a] + replacement.encode() + buf[b:]
        limit = a
    return buf.decode()


def rewrite(text, parsed, desired):
    module, builder, current = parsed
    functions = {s.name for s in module.body if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef))}
    supports_approval = "_branch_approval" in functions
    legacy = "_builtin_route" in functions and not supports_approval
    desired = retain_native_edges(current, desired)
    template, _, wanted = parse(desired)
    buf, span, segment, nl, offsets = source_spans(text)

    def replace_access(expr, value):
        # A list resize or a change in the set of configured nodes can
        # invalidate the position of embedded notes. Keep them inside the
        # enclosing list/dict, even if the linked item is being removed.
        original = segment(expr)
        if "#" in original:
            notes = [t.string for t in tokenize.generate_tokens(io.StringIO(original).readline)
                     if t.type == tokenize.COMMENT]
            if notes:
                pad = " " * (expr.col_offset + 4)
                value = value[0] + "\n" + "".join(pad + line + "\n" for line in notes) + value[1:]
        patches.append((*span(expr), value.replace("\n", nl)))

    def patch_access():
        old, before = state_access(module)
        new, after = state_access(template)
        if before == after:
            return
        if old is None:
            line = ast.get_source_segment(desired, new).replace("\n", nl)
            patches.append((module_pos, module_pos, line + nl * 3))
        elif new is None:
            a, b = span(old)
            end = offsets[old.end_lineno]
            if old.col_offset or b"#" in buf[a:b] or buf[b:end].strip() or isinstance(old, ast.AnnAssign):
                replace_access(old.value, "{}")
            else:
                extra = len(nl) * 2 if buf[end:].startswith((nl * 2).encode()) else 0
                patches.append((a, end + extra, ""))
        elif before.keys() != after.keys():
            replace_access(old.value, ast.get_source_segment(desired, new.value))
        else:
            # Updating one port leaves every other node, comment and quoted
            # spelling alone. For a rename, patch only the renamed literals.
            for key, row in dictionary(old.value).items():
                for port, fields in dictionary(row).items():
                    names = after[key][port]
                    if len(fields.elts) != len(names):
                        replace_access(fields, json.dumps(names))
                    else:
                        for item, name in zip(fields.elts, names):
                            if literal(item) != name:
                                replace_access(item, json.dumps(name))

    def toggle_revision(stmt, targets, dests):
        # Only the optional port changes. A literal mapping may have comments
        # between entries, parenthesized values, a trailing comma or all three.
        _, _, mapping = arguments(stmt.value, "source", "path", "path_map")
        start, end = span(mapping)
        lines = [start]
        for line in buf[start:end].splitlines(True):
            lines.append(lines[-1] + len(line))
        tokens = []
        for token in tokenize.generate_tokens(io.StringIO(segment(mapping)).readline):
            if token.type in (tokenize.STRING, tokenize.NAME, tokenize.OP):
                row, col = token.start
                a = lines[row-1] + len(token.line[:col].encode())
                tokens.append((token.string, a, a + len(token.string.encode())))
        # Keys and destinations are literals or END. Every comma separates
        # entries even if a string or a comment itself contains a comma.
        if "revise" in dests:
            pair = '"revise": ' + ast.get_source_segment(desired, dests["revise"])
            trailing = tokens[-2][0] == ","
            pos = tokens[-3 if trailing else -2][2]
            close = offsets[mapping.end_lineno-1]
            if not buf[close:end-1].strip():
                key = mapping.keys[-1]
                pad = buf[offsets[key.lineno-1]:span(key)[0]].decode()
                if pad.strip():
                    pad = buf[close:end-1].decode() + "    "
                if not trailing:
                    patches.append((pos, pos, ","))
                patches.append((close, close, pad + pair + ("," if trailing else "") + nl))
            else:
                patches.append((pos, pos, ", " + pair))
            return
        i = list(targets).index("revise")
        bounds = [j for j, t in enumerate(tokens) if t[0] in ("{", ",", "}")]
        first, stop = bounds[i] + 1, bounds[i+1]
        if tokens[stop][0] == ",":
            stop += 1
        elif tokens[first-1][0] == ",":
            first -= 1
        a, b = tokens[first][1], tokens[stop-1][2]
        if b"#" in buf[a:b]:
            # Keep all notes in place, including those inside a removed pair.
            patches.extend((left, right, "") for _, left, right in tokens[first:stop])
        else:
            begin = offsets[mapping.keys[i].lineno-1]
            finish = offsets[mapping.values[i].end_lineno]
            if begin <= a < b <= finish and not (buf[begin:a] + buf[b:finish]).strip():
                a, b = begin, finish
            patches.append((a, b, ""))

    patches = []
    last = next(reversed(current.values()))[0]
    indent = buf[offsets[last.lineno-1]:span(last)[0]].decode()
    additions, declarations = [], []
    for key, (stmt, action, targets, expr) in current.items():
        if key not in wanted:
            # Even a removed multiline declaration may contain handwritten notes.
            comments = [t.string for t in tokenize.generate_tokens(io.StringIO(segment(stmt)).readline)
                        if t.type == tokenize.COMMENT]
            patches.append((*span(stmt), (nl + indent).join(comments)))
            continue
        desired_stmt, callback, dests, new_expr = wanted[key]
        if key[0] == "node" and action is None and callback is None:
            old_meta, new_meta = step_config(expr), step_config(new_expr)
            if new_meta and new_meta[0] == "approval":
                # Upgrade a bare step(key) only with a compatible engine.
                # Otherwise its prompt continues to come from agent.json.
                if not old_meta:
                    if supports_approval and expr.args:
                        pos = span(expr.args[0])[1]
                        option = ast.get_source_segment(desired, new_expr.keywords[0])
                        patches.append((pos, pos, ", " + option))
                    continue
                if old_meta == new_meta:
                    continue
                if old_meta[0] == "approval":
                    prompt = expr.keywords[0].value
                    # Preserve notes around the arguments of a multiline call.
                    # A comment between concatenated literals needs manual care.
                    if prompt.lineno != prompt.end_lineno:
                        tokens = tokenize.generate_tokens(io.StringIO("(" + segment(prompt) + ")").readline)
                        require(not any(t.type == tokenize.COMMENT for t in tokens), prompt,
                                "Перенесите комментарий за пределы текста согласования.")
                    patches.append((*span(prompt), ast.get_source_segment(desired, new_expr.keywords[0].value)))
                    continue
        # The order of built-in decisions in a handwritten map is immaterial.
        if (action == callback == "_builtin_route" and targets.keys() ^ dests.keys() == {"revise"}
                and targets.keys() & dests.keys() == {"approve", "reject"}):
            toggle_revision(stmt, targets, dests)
            targets = {port: dest for port, dest in targets.items() if port != "revise"}
            dests = {port: dest for port, dest in dests.items() if port != "revise"}
        same_ports = targets.keys() == dests.keys() if action == "_builtin_route" else list(targets) == list(dests)
        if (action == callback and same_ports
                and (key[0] != "node" or step_config(expr) == step_config(new_expr))
                and (key[0] != "wait" or len(expr.elts) == len(new_expr.elts))
                and not (any(t is None for t in targets.values()) and ref(dests["next"]) != "END")):
            if key[0] == "wait":
                for old, new in zip(expr.elts, new_expr.elts):
                    if ref(old) != ref(new):
                        patches.append((*span(old), ast.get_source_segment(desired, new)))
            for name, old in targets.items():
                if old is not None and ref(old) != ref(dests[name]):
                    patches.append((*span(old), ast.get_source_segment(desired, dests[name])))
            continue
        # A change in the kind or count of ports replaces only that statement.
        # Avoid erasing comments embedded in arguments on this less common edit.
        require(not any(t.type == tokenize.COMMENT for t in tokenize.generate_tokens(io.StringIO(segment(stmt)).readline)),
                stmt, "Перенесите комментарий из аргументов над вызовом перед заменой перехода.")
        call = ast.get_source_segment(desired, desired_stmt).replace("graph.", builder + ".", 1)
        if callback == "lambda":
            require(action == "lambda", stmt, "Задайте lambda в редакторе Python.")
            call = call.replace(ast.get_source_segment(desired, new_expr), segment(expr), 1)
        patches.append((*span(stmt), call))

    for key, (stmt, callback, _, expr) in wanted.items():
        if key not in current:
            require(callback != "lambda", stmt, "Добавьте lambda в коде Python.")
            line = ast.get_source_segment(desired, stmt).replace("graph.", builder + ".", 1)
            if legacy and key[0] == "node" and (meta := step_config(expr)) and meta[0] == "approval":
                line = line.replace(ast.get_source_segment(desired, expr), f"step({json.dumps(key[1])})", 1)
            (declarations if key[0] == "node" else additions).append(line)
    if declarations:
        # StateGraph checks that list-valued edge sources are already
        # registered. Add a new branch tail before the first existing edge.
        first = next((v[0] for k, v in current.items() if k[0] != "node"), None)
        if first:
            pos = offsets[first.lineno-1]
            pad = buf[pos:span(first)[0]].decode()
            require(not pad.strip(), first, "Поместите каждый вызов на отдельную строку.")
            patches.append((pos, pos, "".join(pad + line + nl for line in declarations)))
        else:
            additions = declarations + additions
    if additions:
        require(not indent.strip(), last, "Поместите каждый вызов на отдельную строку.")
        end = offsets[last.end_lineno]
        extra = "".join(indent + s + nl for s in additions)
        patches.append((end, end, ("" if buf[:end].endswith(b"\n") else nl) + extra))
    existing = {name for stmt in module.body for name in bindings_from_statement(stmt)}
    # Keep module declarations outside a local StateGraph and its decorators.
    first = next(iter(current.values()))[0]
    parent = next(s for s in module.body if s.lineno <= first.lineno <= s.end_lineno)
    line = min([parent.lineno] + [d.lineno for d in getattr(parent, "decorator_list", [])])
    module_pos = offsets[line-1]
    patch_access()
    # Generate a stub only for functions newly introduced from the canvas.
    referenced = {op[1] for op in current.values()}
    stubs = [ast.get_source_segment(desired, fn) for fn in template.body
             if isinstance(fn, ast.FunctionDef) and fn.name not in existing | referenced and fn.name != "configure"]
    old_limit, new_limit = iteration_limit(module), iteration_limit(template)
    if old_limit and not new_limit:
        patches.append((*span(old_limit), ""))
    elif old_limit and new_limit:
        if old_limit.value.value != new_limit.value.value:
            patches.append((*span(old_limit.value), str(new_limit.value.value)))
    elif new_limit:
        require("MAX_ITERATIONS" not in existing, last, "Имя MAX_ITERATIONS уже занято.")
        patches.append((module_pos, module_pos, f"MAX_ITERATIONS = {new_limit.value.value}" + nl * 3))
    if stubs:
        before = next((s for s in module.body if getattr(s, "name", "") == "configure"), None)
        pos = offsets[before.lineno-1] if before else offsets[next(iter(current.values()))[0].lineno-1]
        patches.append((pos, pos, ("\n\n\n".join(stubs) + "\n\n\n").replace("\n", nl)))
    return apply_patches(buf, patches)


def main():
    request = json.load(sys.stdin.buffer)
    text, spec = request["code"], request["spec"]
    parsed = parse(text)
    if request["desired"] is None:
        return project_access(parsed, spec)[0]
    text = rewrite(text, parsed, request["desired"])
    text, result = edit_callbacks(text, parse(text), spec, request.get("previous", {}))
    result["code"] = text
    return result


try:
    output = main()
except Invalid as exc:
    output = {"error": str(exc)}
except SyntaxError as exc:
    output = {"error": f"Строка {exc.lineno or 1}. Проверьте синтаксис Python."}
sys.stdout.buffer.write(json.dumps(output, ensure_ascii=False).encode())
