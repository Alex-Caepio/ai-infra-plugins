"""Read and patch the TypedDict in agent/state.py without importing the project."""
import ast
from difflib import SequenceMatcher
import json
import re
import resource
import signal
import sys

resource.setrlimit(resource.RLIMIT_CPU, (3, 3))
resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
signal.alarm(6)

SYSTEM = {
    "ticket_id": "str", "question": "str", "text": "str", "revision": "int",
    "visits": "dict[str, int]", "iteration": "int", "fork": "str", "branch": "str",
    "branch_path": "list[str]", "branches": "dict[str, str]", "branch_states": "dict[str, dict]",
    "review": "dict | None", "last_resume_id": "str", "route": "str", "status": "str",
    "reason": "str", "trace": "list[dict]",
}
TYPES = {"str", "int", "float", "bool", "list", "list[str]", "list[int]", "list[float]",
         "list[dict]", "dict", "dict[str, str]", "dict[str, int]", "dict[str, float]", "dict[str, bool]",
         "list[AnyMessage]"}
ANY_MESSAGE = "langchain_core.messages.AnyMessage"
ADD_MESSAGES = "langgraph.graph.message.add_messages"
ALIASES = {"langchain.messages.AnyMessage": ANY_MESSAGE, "langgraph.graph.add_messages": ADD_MESSAGES}
REDUCERS = {"operator.add": "add", "operator.or_": "merge", ADD_MESSAGES: "add_messages"}
FUNCTIONS = {label: fn for fn, label in REDUCERS.items()}
PRIVATE = re.compile(r"(?:api|access|private)_?key|token|password|passwd|secret|credential|authorization|cookie", re.I)


class Invalid(Exception):
    pass


def require(ok, stmt, message):
    if not ok:
        raise Invalid(f"Строка {stmt.lineno}. {message}")


def imports(module):
    # Do not mistake a custom function called add for operator.add.
    names = {}
    for stmt in module.body:
        if isinstance(stmt, (ast.ImportFrom, ast.Import)):
            for item in stmt.names:
                root = item.name.split(".")[0]
                local = item.asname or root
                if isinstance(stmt, ast.Import):
                    target = item.name if item.asname else root
                else:
                    target = "." * stmt.level + (stmt.module or "") + "." + item.name
                if target.split(".")[0] == "typing_extensions":
                    target = "typing" + target[len("typing_extensions"):]
                names[local] = target if names.get(local, target) == target else None
        elif isinstance(stmt, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            names[stmt.name] = None
        elif isinstance(stmt, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            for target in stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]:
                if isinstance(target, ast.Name):
                    names[target.id] = None
    return names


def symbol(node, names):
    if isinstance(node, ast.Name):
        name = names.get(node.id, node.id if node.id in TYPES else None)
        return ALIASES.get(name, name)
    if isinstance(node, ast.Attribute):
        module = symbol(node.value, names)
        if module:
            name = module + "." + node.attr
            return ALIASES.get(name, name)
    return None


def annotation(node, names):
    if isinstance(node, ast.Subscript):
        base = annotation(node.value, names)
        args = node.slice.elts if isinstance(node.slice, ast.Tuple) else [node.slice]
        if base in ("list", "dict") and 1 <= len(args) <= 2:
            parts = [annotation(arg, names) for arg in args]
            if all(parts):
                return base + "[" + ", ".join(parts) + "]"
    elif (isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr)
          and symbol(node.left, names) == "dict"
          and isinstance(node.right, ast.Constant) and node.right.value is None):
        return "dict | None"
    else:
        name = symbol(node, names)
        return {"typing.List": "list", "typing.Dict": "dict", ANY_MESSAGE: "AnyMessage"}.get(name, name)


def decode(stmt, names):
    node, reducer = stmt.annotation, "replace"
    if isinstance(node, ast.Subscript) and symbol(node.value, names) == "typing.Annotated":
        if not isinstance(node.slice, ast.Tuple) or len(node.slice.elts) != 2:
            return None, None
        node, fn = node.slice.elts
        reducer = REDUCERS.get(symbol(fn, names))
    return annotation(node, names), reducer


def parse(text):
    module = ast.parse(text)
    names = imports(module)
    classes = {}
    for stmt in module.body:
        if isinstance(stmt, ast.ClassDef) and stmt.name in ("State", "Request"):
            require(stmt.name not in classes, stmt, "Класс объявлен дважды.")
            classes[stmt.name] = stmt
    if "State" not in classes:
        raise Invalid("В agent/state.py нужен класс State.")
    state = classes["State"]
    require(len(state.bases) == 1 and
            (symbol(state.bases[0], names) == "typing.TypedDict" or
             isinstance(state.bases[0], ast.Name) and state.bases[0].id == "Request" and "Request" in classes),
            state, "Используйте class State(Request, total=False) или class State(TypedDict).")
    fields, extra, seen = {}, [], set()
    if symbol(state.bases[0], names) == "typing.TypedDict":
        classes.pop("Request", None)
    else:
        request = classes["Request"]
        require(len(request.bases) == 1 and symbol(request.bases[0], names) == "typing.TypedDict",
                request, "Сохраните объявление class Request(TypedDict).")
        inputs = {s.target.id for s in request.body
                  if isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name)}
        require({"ticket_id", "question"} <= inputs, request, "Сохраните ticket_id и question в Request.")
    for cls in classes.values():
        for stmt in cls.body:
            if not isinstance(stmt, ast.AnnAssign) or not isinstance(stmt.target, ast.Name):
                continue
            key = stmt.target.id
            require(key not in seen, stmt, "Имя поля State повторяется.")
            seen.add(key)
            kind, reducer = decode(stmt, names)
            if key in SYSTEM:
                require(kind == SYSTEM[key] and reducer == ("add" if key == "trace" else "replace")
                        and stmt.value is None, stmt, f"Нельзя менять тип или редьюсер системного поля {key}.")
            elif (cls is state and stmt.simple and stmt.value is None and kind in TYPES and reducer
                  and key.isascii() and len(key) <= 64 and not key.startswith("_") and not PRIVATE.search(key)
                  and key not in ("metadata", "interrupt_id", "constructor", "prototype")):
                fields[key] = (stmt, {"name": key, "type": kind, "reducer": reducer})
            else:
                # Preserve custom reducers, forward references, nested types and defaults byte for byte.
                extra.append(key)
    # Older templates predate loops and forks. Keep each supported set intact.
    required = {"ticket_id", "question", "text", "revision", "review", "last_resume_id",
                "route", "status", "trace"}
    visits = {"visits", "iteration", "reason"}
    branches = {"fork", "branch", "branches", "branch_states"}
    if seen & (branches | {"branch_path"}):
        required.update(branches | visits)
    elif seen & visits:
        required.update(visits)
    missing = ", ".join(sorted(required - seen))
    require(not missing, state, f"Сохраните системные поля State ({missing}).")
    return state, names, fields, extra


def rewrite(text, parsed, desired):
    state, names, fields, extra = parsed
    old = list(fields)
    new = [field["name"] for field in desired]
    require(not set(new).intersection(extra), state,
            "Имя поля занято объявлением Python. Измените его в agent/state.py.")
    nl = "\r\n" if "\r\n" in text else "\n"
    buf = text.encode()
    offsets = [0]
    for line in buf.splitlines(True):
        offsets.append(offsets[-1] + len(line))
    patches, additions = [], []

    def span(node):
        return offsets[node.lineno-1] + node.col_offset, offsets[node.end_lineno-1] + node.end_col_offset

    def indent(stmt):
        pad = buf[offsets[stmt.lineno-1]:span(stmt)[0]].decode()
        require(not pad.strip(), stmt, "Разместите каждое поле State на отдельной строке.")
        return pad

    def reference(qualified):
        module, member = qualified.rsplit(".", 1)
        for local, value in names.items():
            if ALIASES.get(value, value) == qualified:
                return local
            if value == module or ALIASES.get(f"{value}.{member}") == qualified:
                return local + "." + member
        alias = member
        while alias in names:
            alias = "_" + alias
        names[alias] = qualified
        suffix = "" if alias == member else " as " + alias
        additions.append(f"from {module} import {member}{suffix}{nl}")
        return alias

    def type_name(kind):
        return f"list[{reference(ANY_MESSAGE)}]" if kind == "list[AnyMessage]" else kind

    def hint(field):
        kind = type_name(field["type"])
        if field["reducer"] == "replace":
            return kind
        fn = reference(FUNCTIONS[field["reducer"]])
        return f"{reference('typing.Annotated')}[{kind}, {fn}]"

    def replace(node, value):
        a, b = span(node)
        require(b"#" not in buf[a:b], node, "Перенесите комментарий из аннотации над полем перед правкой.")
        patches.append((a, b, value))

    # Common fields keep their positions and original spelling. Pair a rename
    # with its old statement so an inline explanation follows the new name.
    for _, i, stop, j, end in SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        while i < stop and j < end:
            stmt, prior = fields[old[i]]
            target = desired[j]
            if prior["name"] != target["name"]:
                replace(stmt.target, target["name"])
            if prior["reducer"] != "replace" and target["reducer"] != "replace":
                # Keep the original Annotated alias, spacing and inline comments.
                value, fn = stmt.annotation.slice.elts
                if prior["type"] != target["type"]:
                    replace(value, type_name(target["type"]))
                if prior["reducer"] != target["reducer"]:
                    replace(fn, reference(FUNCTIONS[target["reducer"]]))
            elif (prior["type"], prior["reducer"]) != (target["type"], target["reducer"]):
                replace(stmt.annotation, hint(target))
            i, j = i + 1, j + 1
        for name in old[i:stop]:
            stmt = fields[name][0]
            indent(stmt)
            a, b = span(stmt)
            tail = buf[b:offsets[stmt.end_lineno]].strip()
            require(not tail or tail.startswith(b"#"), stmt, "Разместите каждое поле State на отдельной строке.")
            if tail:
                replace(stmt, "")
            else:
                require(b"#" not in buf[a:b], stmt, "Перенесите комментарий из аннотации над полем перед удалением.")
                patches.append((offsets[stmt.lineno-1], offsets[stmt.end_lineno], ""))
        if j < end:
            if stop < len(old):
                anchor = fields[old[stop]][0]
                pos = offsets[anchor.lineno-1]
                pad = indent(anchor)
            else:
                pos = offsets[state.end_lineno]
                pad = indent(state.body[0])
            lines = "".join(f"{pad}{field['name']}: {hint(field)}{nl}" for field in desired[j:end])
            patches.append((pos, pos, ("" if buf[:pos].endswith(b"\n") else nl) + lines))
    if additions:
        line = min([state.lineno] + [d.lineno for d in state.decorator_list])
        pos = offsets[line-1]
        patches.append((pos, pos, "".join(additions) + nl))
    for a, b, value in sorted(patches, reverse=True):
        buf = buf[:a] + value.encode() + buf[b:]
    return buf.decode()


def main():
    request = json.load(sys.stdin.buffer)
    text = request["code"]
    parsed = parse(text)
    output = {}
    if "desired" in request:
        text = rewrite(text, parsed, request["desired"])
        parsed = parse(text)
        output["code"] = text
    output["fields"] = [field for _, field in parsed[2].values()]
    output["extra"] = parsed[3]
    return output


try:
    result = main()
except Invalid as exc:
    result = {"error": str(exc)}
except SyntaxError as exc:
    result = {"error": f"Строка {exc.lineno or 1}. Проверьте синтаксис Python в agent/state.py."}
sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode())
