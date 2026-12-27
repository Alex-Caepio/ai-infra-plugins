"""Byte patches for the State accesses of a single, statically resolved callback.

Embedded with access_reader.py and python_ast.py. The enclosing graph rewriter
re-parses the result and compares it with the requested drawing before saving.
"""
import ast
import io
import json
import tokenize


_READ_MARK = "  # State · чтение"


def _output_placeholder(field):
    kind = field["type"].split("[")[0]
    return {"str": '"…"', "int": "1", "float": "1.0", "bool": "True",
            "list": "[]", "dict": "{}"}[kind]


def _entry_tokens(text):
    # Use tokens for delimiters. AST spans omit grouping parentheses, and a
    # comma in a nested expression, a string or a comment isn't a separator.
    lines = [0]
    for line in text.encode().split(b"\n"):
        lines.append(lines[-1] + len(line) + 1)
    groups, depth = [[]], 0
    for token in tokenize.generate_tokens(io.StringIO(text).readline):
        if token.type in (tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT, tokenize.ENDMARKER):
            continue
        if token.type == tokenize.OP:
            depth += int(token.string in "([{") - int(token.string in ")]}")
        if not depth or token.start == (1, 0):
            continue
        row, col = token.start
        pos = lines[row-1] + len(token.line[:col].encode())
        groups[-1].append((pos, pos + len(token.string.encode())))
        if depth == 1 and token.type == tokenize.OP and token.string == ",":
            groups.append([])
    trailing = not groups[-1]
    if trailing:
        groups.pop()
    return groups, trailing


def _edit_output(fn, removed, added, analysis, fields, span, segment, nl):
    # Never guess which exit should produce an update. A one-to-one
    # substitution, handled separately, can safely affect multiple exits.
    result = fn.body if isinstance(fn, ast.Lambda) else (
        fn.body[-1].value if isinstance(fn.body[-1], ast.Return)
        and sum(isinstance(n, ast.Return) for n in ast.walk(fn)) == 1 else None)
    message = "Измените запись поля в Python. Для правки на схеме нужен один return с явным словарём."
    require(isinstance(result, ast.Dict) and all(
        isinstance(k, ast.Constant) and isinstance(k.value, str) for k in result.keys), fn, message)
    keys = [k.value for k in result.keys]
    require(len(set(keys)) == len(keys) and not set(added).intersection(keys), result, message)
    text = segment(result)
    raw = text.encode()
    base = span(result)[0]
    groups, trailing = _entry_tokens(text)
    require(len(groups) == len(keys), result, message)
    patches = []
    if added:
        pairs = [f"{json.dumps(k)}: {_output_placeholder(fields[k])}" for k in added]
        close = raw.rfind(b"\n") + 1
        if close and not raw[close:-1].strip():
            pad = raw[close:-1].decode() + "    "
            if groups:
                pos = groups[-1][0][0]
                indent = raw[raw.rfind(b"\n", 0, pos)+1:pos]
                if not indent.strip():
                    pad = indent.decode()
                if not trailing:
                    pos = base + groups[-1][-1][1]
                    patches.append((pos, pos, ","))
            patches.append((base + close, base + close, "".join(pad + p + "," + nl for p in pairs)))
        else:
            pos = base + (groups[-1][-1][0 if trailing else 1] if groups else 1)
            patches.append((pos, pos, (", " if groups else "") + ", ".join(pairs)))
    for name in sorted(removed):
        require(name in keys, result, message)
        i = keys.index(name)
        value = result.values[i]
        require(analysis["write_sites"][name] == [result.keys[i]], value, message)
        # Dropping an expression can drop a side effect or another field
        # read. Leave those decisions to the author of the Python function.
        require(all(isinstance(n, (ast.Constant, ast.Name, ast.Load, ast.List, ast.Dict, ast.Tuple))
                    and not (isinstance(n, ast.Dict) and None in n.keys)
                    for n in ast.walk(value)), value,
                "У поля вычисляемое значение. Удалите его из return в Python.")
        group = groups[i]
        a, b = group[0][0], group[-1][1]
        if i and keys[i-1] not in removed and removed.issuperset(keys[i:]):
            comma = groups[i-1][-1][0]
            if not raw[comma+1:a].strip() and b"\n" not in raw[comma+1:a]:
                a = comma + int(trailing)
        while raw[b:b+1] in (b" ", b"\t"):
            b += 1
        if b"#" in raw[a:b]:
            patches.extend((base + x, base + y, "") for x, y in group)
        else:
            line = raw.rfind(b"\n", 0, a) + 1
            if not raw[line:a].strip() and raw[b:].startswith(nl.encode()):
                a, b = line, b + len(nl)
            patches.append((base + a, base + b, ""))
    return patches


def _edit_input(fn, removed, added, analysis, span, segment, nl):
    param = analysis["param"]
    require(param and not isinstance(fn, ast.Lambda), fn,
            "Для lambda измените чтение в Python или используйте именованную функцию.")
    patches = []
    source, base = segment(fn).encode(), span(fn)[0]

    def line_start(node):
        return span(node)[0] - node.col_offset

    for name in sorted(removed):
        sites = analysis["read_sites"][name]
        for stmt in fn.body:
            call = stmt.value if isinstance(stmt, ast.Expr) else None
            if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and isinstance(call.func.value, ast.Name) and call.func.value.id == param
                    and call.func.attr == "get" and len(sites) == 1 and call.args == sites
                    and not call.keywords):
                continue
            a, end = span(stmt)
            start = line_start(stmt)
            marker = (_READ_MARK + nl).encode()
            if (start >= base and not source[start-base:a-base].strip() and stmt.lineno == stmt.end_lineno
                    and source.startswith(marker, end-base)):
                patches.append((start, end + len(marker), ""))
                break
        else:
            require(False, sites[0], "Чтение используется в функции. Измените выражение в Python "
                    "или выберите другое поле вместо текущего.")
    if added:
        index = int(ast.get_docstring(fn) is not None)
        require(index < len(fn.body), fn, "Добавьте тело функции в Python.")
        stmt = fn.body[index]
        pos = span(stmt)[0]
        require(not getattr(stmt, "decorator_list", []), stmt,
                "Добавьте чтение в Python перед декоратором.")
        pad = source[max(0, line_start(stmt)-base):pos-base].decode()
        prefix = ""
        if stmt.lineno == fn.lineno or pad.strip():
            require(not index and pad.rstrip().endswith(":"), stmt,
                    "Разместите тело функции Python на отдельных строках.")
            pos -= len(pad) - len(pad.rstrip())
            pad = " " * (fn.col_offset + 4)
            prefix = nl + pad
        lines = [f"{param}.get({json.dumps(name)}){_READ_MARK}" for name in added]
        patches.append((pos, span(stmt)[0], prefix + "".join(line + nl + pad for line in lines)))
    return patches


def patch_function(fn, analysis, before, after, fields, span, segment, nl):
    """Return non-overlapping edits, or refuse the entire ambiguous change."""
    patches, replacements = [], {}
    for port, sites in (("reads", "read_sites"), ("writes", "write_sites")):
        removed = set(before[port]) - set(after[port])
        added = [name for name in after[port] if name not in before[port]]
        if removed or added:
            require(not analysis["partial"], fn,
                    "Доступ к State определён частично. Измените поля в Python.")
        if removed and added:
            require(len(removed) == len(added) == 1, fn,
                    "Замените по одному полю или измените функцию в Python.")
            old, new = removed.pop(), added.pop()
        else:
            old = new = None
            if removed or added:
                if port == "reads":
                    patches.extend(_edit_input(fn, removed, added, analysis, span, segment, nl))
                else:
                    patches.extend(_edit_output(fn, removed, added, analysis, fields, span, segment, nl))
        # An augmented assignment can read and write through a single key.
        # Treat both roles atomically, even when only one checkbox changed.
        for name in before[port]:
            for site in analysis[sites][name]:
                target = new if name == old else name
                require(replacements.setdefault(site, target) == target, site,
                        "Поле читается и записывается в одном выражении. Измените обе отметки или код Python.")
    for site, target in replacements.items():
        a, b = span(site)
        if isinstance(site, ast.keyword):
            if target != site.arg:
                require(segment(site).startswith(site.arg), site, "Измените ключ в Python.")
                patches.append((a, a + len(site.arg.encode()), target))
        elif target != site.value:
            text = segment(site)
            tokens = tokenize.generate_tokens(io.StringIO("(" + text + ")").readline)
            require(sum(t.type == tokenize.STRING for t in tokens) == 1, site,
                    "Для замены поля укажите его имя одним строковым литералом в Python.")
            patches.append((a, b, text[-1] + target + text[-1]))
    return patches
