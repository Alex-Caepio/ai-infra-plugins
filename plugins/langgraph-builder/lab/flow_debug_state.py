"""Project only public State fields, and build validated checkpoint updates."""
import json
import math
import re
import types
from typing import Annotated, Any, Literal, NotRequired, Required, Union, get_args, get_origin, get_type_hints


_HIDDEN = {"ticket_id", "last_resume_id", "trace", "metadata", "interrupt_id", "constructor", "prototype"}
_CONTROL = {"revision", "visits", "iteration", "fork", "branch", "branch_path", "branches",
            "branch_states", "review", "route", "status", "reason"}
_SENSITIVE = re.compile(r"(?:api|access|private)[_-]?key|token|password|passwd|secret|credential|authorization|cookie", re.I)
_INVALID = re.compile(r"[\0\ud800-\udfff]")
_LIMIT = 1024 * 1024


def _visible(key):
    return (type(key) is str and 0 < len(key) <= 128 and not key.startswith("_")
            and key not in _HIDDEN and not _SENSITIVE.search(key) and not _INVALID.search(key))


def _size(value):
    return len(json.dumps(value, ensure_ascii=False, allow_nan=False).encode())


def _public(value, mask, depth=0, budget=None):
    """Keep JSON data only. Do not stringify objects or expose hidden nested keys."""
    # Bound traversal before serialization, including nested collections.
    if budget is None:
        budget = [_LIMIT]
    budget[0] -= len(value) + 2 if type(value) is str else 8
    if depth < 16 and budget[0] >= 0:
        if value is None or type(value) is bool:
            return value
        if (type(value) is int and abs(value) < 2**53) or (type(value) is float and math.isfinite(value)):
            return value
        if type(value) is str and len(value) <= 65536 and not _INVALID.search(value):
            return mask(value)
        if type(value) is list and len(value) <= 4096:
            return [_public(item, mask, depth + 1, budget) for item in value]
        if type(value) is dict and len(value) <= 4096 and all(_visible(k) and mask(k) == k for k in value):
            budget[0] -= sum(map(len, value))
            return {k: _public(item, mask, depth + 1, budget) for k, item in value.items()}
    raise ValueError("Недопустимое значение State.")


def _matches(value, hint):
    """No coercion, arbitrary constructors, or writes to reducer-backed channels."""
    origin, args = get_origin(hint), get_args(hint)
    if hint is Any:
        return True
    if hint in (str, bool, int, float, type(None), list, dict):
        return type(value) is hint
    if origin in (NotRequired, Required):
        return _matches(value, args[0])
    if origin in (Union, types.UnionType):
        return any(_matches(value, item) for item in args)
    if origin is Literal:
        return any(type(value) is type(item) and value == item for item in args)
    if origin is list and len(args) == 1:
        return type(value) is list and all(_matches(item, args[0]) for item in value)
    if origin is dict and len(args) == 2 and args[0] is str:
        return type(value) is dict and all(_matches(item, args[1]) for item in value.values())
    return False


def _paths(spec):
    # Validated diagrams have one static stack of (fork, port) per node.
    kinds = {n["id"]: n["kind"] for n in spec["nodes"]}
    edges = {}
    for edge in spec["edges"]:
        if edge["in"] == "flow":
            edges.setdefault(edge["from"], []).append((edge["out"], edge["to"]))
    start = next(key for key, kind in kinds.items() if kind == "start")
    paths = {start: ()}
    stack = [start]
    while stack:
        key = stack.pop()
        for port, target in edges.get(key, ()):
            if target not in paths:
                path = paths[key]
                if kinds[key] == "fork":
                    path += ((key, port),)
                paths[target] = path[:-1] if kinds[target] == "join" else path
                stack.append(target)
    return {key: path for key, path in paths.items() if kinds[key] not in ("start", "end")}


def _scopes(values, spec, next_ids, branching=False):
    """Follow the same outer-to-inner slot overlay as agent.graph._step."""
    paths = _paths(spec)
    pending = values.get("_updates", {})
    branches = {key: paths[key] for key in next_ids if paths.get(key)}
    if branching:
        # A completed lane can still contribute its saved output at the next
        # barrier. Identify its innermost slot by the last committed visit.
        used = set(branches.values())
        parked = [part["pause"]["node_id"] for part in pending.values() if "pause" in part]
        for key in [*parked, *(step["id"] for step in reversed(values.get("trace", [])))]:
            path = paths.get(key)
            if not path or path in used or any(p[:len(path)] == path for p in used):
                continue
            fork, port = path[-1]
            if (f"{fork}:{port}" if len(path) > 1 else port) in pending:
                branches[key] = path
                used.add(path)
    # Never broadcast a branch edit into all its siblings through the root.
    writable = not pending and not branches and (branching or any(key in paths for key in next_ids))
    yield "", [], values, None, writable
    joins = {n["id"] for n in spec["nodes"] if n["kind"] == "join"}
    for key, path in branches.items():
        local = dict(values)
        visits = dict(values.get("visits", {}))
        # A join consumes its children's committed outputs, not the parent's draft.
        writable = key not in joins or branching and key not in next_ids
        for depth, (fork, port) in enumerate(path):
            slot = f"{fork}:{port}" if depth else port
            part = pending.get(slot, {})
            local.update(part.get("values", {}))
            visits.update(part.get("visits", {}))
            # A parked approval or a committed vote owns that draft.
            if part.get("exhausted") or "pause" in part and (
                    not branching or "decision" in part or "review_update" in part):
                writable = False
        names = [port for _, port in path]
        local.update(visits=visits, fork=fork, branch=port, branch_path=names)
        yield key, names, local, slot, writable


def _messages(value):
    """Project message text only. Keep tool arguments and provider metadata private."""
    from langchain_core.messages import BaseMessage

    if type(value) is not list or len(value) > 4096:
        raise ValueError
    result = []
    for item in value:
        if not isinstance(item, BaseMessage):
            raise ValueError
        text = item.content
        if type(text) is list:
            text = [part if type(part) is str else part["text"] for part in text
                    if type(part) is str or type(part) is dict and part.get("type") == "text"
                    and type(part.get("text")) is str]
        result.append({"id": item.id, "role": item.type, "content": text})
    return result


class StateTrace:
    """Public, bounded previews of one node's input and actual channel writes."""

    def __init__(self, spec, mask):
        self.mask = mask
        self.channels = {f["name"]: f["reducer"] for f in spec.get("state_fields", [])}
        self.public = {"question", "text", *self.channels}

    def _value(self, name, state):
        if name not in state:
            return {"unset": True}
        raw = state[name]
        try:
            if self.channels.get(name) == "add_messages":
                raw = _messages(raw)
            value = _public(raw, self.mask)
            if _size(value) <= 768:
                return {"value": value}
            text = value if type(value) is str else json.dumps(value, ensure_ascii=False)
            return {"preview": text[:180] + "…"}
        except (ValueError, TypeError, RecursionError):
            # Never repr() user objects, message internals or opaque nested keys.
            return {"hidden": True}

    def _sample(self, names, project, budget):
        values = {}
        truncated = False
        for key in names:
            if key not in self.public or not _visible(key) or self.mask(key) != key:
                continue
            if budget < 64:
                truncated = True
                break
            item = project(key)
            size = _size({key: item})
            if size > budget:
                truncated = True
                continue
            values[key] = item
            budget -= size
        return {"values": values, **({"truncated": True} if truncated else {})}

    def inputs(self, state, access):
        return self._sample(access["reads"], lambda key: self._value(key, state), 2048)

    def delta(self, state, update, reducers, access):
        def change(key):
            # Only the builder's known reducers run here. In a fork, state is
            # the effective parent + lane, and update is this step's delta.
            reducer = reducers.get(key)
            value = update[key]
            if reducer is not None and key in state:
                value = reducer(state[key], value)
            before, after = self._value(key, state), self._value(key, {key: value})
            return {"before": before, "after": after}

        wanted = (access or {}).get("writes", [])
        names = dict.fromkeys(k for k in [*wanted, *update] if k in update)
        writes = self._sample(names, change, 4096)
        if not access and not writes["values"] and not writes.get("truncated"):
            return None
        return {"reads": self.inputs(state, access) if access else {"values": {}}, "writes": writes}


def _rows(values, spec, next_ids, hints, mask, branching=False):
    scopes = list(_scopes(values, spec, next_ids, branching))
    declared = {f["name"]: f["reducer"] for f in spec.get("state_fields", [])}
    if branching and scopes[0][-1]:
        # A new thread starts from a complete root value. Reducers apply to
        # subsequent writes, never to the edited snapshot itself.
        for name, reducer in declared.items():
            if reducer in ("add", "merge") and get_origin(hints.get(name)) is Annotated:
                hints[name] = get_args(hints[name])[0]
    remaining = _LIMIT - 2
    for index, (key, path, state, slot, writable) in enumerate(scopes):
        fields, editable, truncated = {}, [], []
        row = {"id": key, "path": path, "values": fields, "editable": editable, "truncated": truncated}
        if writable and "text" not in state and _matches("", hints.get("text")):
            editable.append("text")
        # TypedDict optional fields need not exist yet. Allow initialization
        # only for declared plain channels before their first node update.
        if writable:
            for name, reducer in declared.items():
                if (name not in state and reducer == "replace" and name in hints and _visible(name)
                        and name not in _CONTROL and mask(name) == name):
                    editable.append(name)
        # Bound the entire inspector, including repeated values in wide forks.
        budget = remaining // (len(scopes) - index) - _size(row) - 2
        for name in dict.fromkeys(["question", "text", *state]):
            if (name not in state or not _visible(name) or mask(name) != name or
                    name not in hints and name not in _CONTROL):
                continue
            try:
                raw = _messages(state[name]) if declared.get(name) == "add_messages" else state[name]
                value = _public(raw, mask)
                size = _size(value) + 2 * _size(name) + 8
            except ValueError:
                continue
            if size > budget:
                value = value[:256] + "…" if type(value) is str else "…"
                size = _size(value) + 2 * _size(name) + 8
                if size > budget:
                    continue
                truncated.append(name)
            elif (writable and name not in _CONTROL and name.isascii() and name.isidentifier()
                  and value == state[name] and _matches(value, hints.get(name))):
                editable.append(name)
            fields[name] = value
            budget -= size
        remaining -= _size(row) + 2
        yield row, slot, state


def inspect_state(values, spec, next_ids, schema, mask, *, branching=False):
    hints = get_type_hints(schema, include_extras=True)
    return [row for row, _, _ in _rows(values, spec, next_ids, hints, mask, branching)]


def _json_numbers(value, hint):
    # JSON.stringify(2.0) is "2". Restore the declared floating-point type
    # without accepting booleans, strings or a fractional integer field.
    if hint is float and type(value) is int:
        return float(value)
    origin, args = get_origin(hint), get_args(hint)
    if origin is list and type(value) is list and args == (float,):
        return [_json_numbers(v, float) for v in value]
    if origin is dict and type(value) is dict and args == (str, float):
        return {k: _json_numbers(v, float) for k, v in value.items()}
    return value


def prepare_update(values, spec, next_ids, schema, patch, scope="", *, branching=False):
    """Validate against the current checkpoint, never a client-supplied field list."""
    if type(patch) is not dict or not 1 <= len(patch) <= 32:
        raise ValueError("Выберите от 1 до 32 полей State.")
    hints = get_type_hints(schema, include_extras=True)
    for row, slot, current in _rows(values, spec, next_ids, hints, lambda s: s, branching):
        if row["id"] == scope:
            break
    else:
        raise ValueError("Выбранная ветка уже не активна.")
    changes = {}
    for name, value in patch.items():
        if name not in row["editable"]:
            raise ValueError("Поле недоступно для редактирования на этом шаге.")
        _public(value, lambda s: s)
        value = _json_numbers(value, hints.get(name))
        if not _matches(value, hints.get(name)):
            raise ValueError("Тип значения не совпадает с объявлением State.")
        if name in ("question", "text") and (not isinstance(value, str) or not value.strip()
                                           or len(value) > (512 if name == "question" else 65536)):
            raise ValueError("Проверьте длину вопроса и текста ответа.")
        if name not in current or current[name] != value or type(current[name]) is not type(value):
            changes[name] = value
    if not changes or _size(patch) > _LIMIT // 2:
        raise ValueError("Нет изменений или превышен лимит размера State.")
    if "text" in changes:
        changes["revision"] = current.get("revision", 0) + 1
        if (current.get("review") or {}).get("decision") != "revise":
            changes["review"] = None
    if slot is None:
        return changes
    part = values.get("_updates", {}).get(slot, {"visits": {}, "exhausted": False})
    if branching and "pause" in part and "text" in changes:
        part = {**part, "pause": {**part["pause"], "draft": changes["text"],
                                  "text": changes["text"], "revision": changes["revision"]}}
    # The _updates reducer retains every untouched sibling slot.
    return {"_updates": {slot: {**part, "values": {**part.get("values", {}), **changes}}}}
