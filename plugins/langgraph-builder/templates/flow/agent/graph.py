"""Редактируйте граф в configure. Функции узлов и переходов можно объявить рядом.

Узел получает state и возвращает словарь изменений, например {"text": "Готово"}.
Функция перехода возвращает ключ из словаря add_conditional_edges.
В обоих случаях state["iteration"] — номер текущего посещения блока, начиная с 1.
Внутри ветки state["branch"] хранит её имя, state["branch_path"] — путь от внешней
ветки до текущей. После объединения в state["branches"]
доступны тексты всех веток, в state["branch_states"] — их изменения.
"""
import asyncio as _asyncio
from functools import partial as _partial
import inspect as _inspect

from langgraph.graph import END, START, StateGraph

from .model import limits as _limits
from .nodes import MAX_TEXT, execute as _execute, preview as _preview
from .state import Request, State

TEMPLATE = "flow"


def configure(graph, step):
    pass


def _builtin_route(state):
    """Выход встроенного блока «Условие» или «Согласование»."""
    # LangGraph infers a separate input schema from a router annotation.
    # Use the graph's active schema, including its current field reducers.
    return state["route"]


class _Bindings:
    """Collect callables without looking up names supplied in a JSON document."""

    def __init__(self):
        self.actions = {}
        self.paths = {}
        self.edges = {}

    def add_node(self, node, action=None):
        if action is None:
            action, node = node, node.__name__
        self.actions[node] = action
        return self

    def add_edge(self, start_key, end_key):
        if not isinstance(start_key, list):
            self.edges[start_key] = {"next": end_key}
        return self

    def set_entry_point(self, key):
        return self.add_edge(START, key)

    def set_finish_point(self, key):
        return self.add_edge(key, END)

    def add_conditional_edges(self, source, path, path_map):
        self.paths[source] = path
        self.edges[source] = path_map
        return self


def _bind(nodes, names, routes):
    # Built-in blocks work with a standalone spec in the offline Lab as well.
    if not any(n["kind"] in ("python", "router") for n in nodes.values()):
        return {}
    declared = _Bindings()
    configure(declared, lambda key, **options: key)
    callbacks = {}
    routers = {names[k]: k for k, n in nodes.items() if n["kind"] == "router"}
    for key, node in nodes.items():
        kind = node["kind"]
        if kind in ("model", "tool", "end", "router"):
            continue
        source = START if kind == "start" else key
        if kind == "python":
            callbacks[key] = declared.actions[key]
        # A custom branch appears as its own checkpointed step on the canvas.
        # Its incoming edge is implicit in add_conditional_edges(source, ...).
        router = routers.get(routes[key].get("next"))
        if router:
            callbacks[router] = declared.paths[source]
        # A manual fan-out and a list-valued barrier have implicit canvas
        # blocks. Their adjacency is checked by the static reader before staging.
        if kind not in ("fork", "join") and not any(
                nodes[dst.removeprefix("node_")]["kind"] in ("fork", "join")
                for dst in routes[router or key].values() if dst != END):
            targets = {port: END if dst == END else names[dst]
                       for port, dst in declared.edges[source].items()}
            if targets != routes[router or key]:
                raise ValueError("Synchronize configure and agent.json before running")
    return callbacks


_INTERNAL = {"trace", "status", "review", "revision", "ticket_id", "last_resume_id",
             "iteration", "visits", "reason", "branch", "fork", "branch_path", "_updates",
             "branches", "branch_states"}


def _state_access(spec, nodes, fields):
    """Direct CLI/worker runs must agree with the editable Python declaration."""
    from langgraph.errors import InvalidUpdateError

    access = spec.get("state_access", {})
    declared = globals().get("STATE_ACCESS")
    manual = {key: rule for key, rule in access.items() if not rule.get("inferred")}
    if declared is not None and declared != manual:
        raise InvalidUpdateError("State: Синхронизируйте STATE_ACCESS в agent/graph.py и agent.json.")
    available = {"question", "text", *fields}
    for key, rule in access.items():
        kind = nodes.get(key, {}).get("kind")
        writable = {"python": available, "router": set()}.get(kind, fields)
        if (kind in (None, "start", "end", "model", "tool")
                or (rule.get("inferred") and kind not in ("python", "router"))
                or not set(rule["reads"]) <= available or not set(rule["writes"]).issubset(writable)):
            raise InvalidUpdateError("State: Проверьте поля чтения и записи в STATE_ACCESS.")
    return access


def _state_input(state, names, live):
    """Render only selected data. Never forward provider metadata, tool calls or repr()."""
    import json
    import math
    import re

    from langchain_core.messages import BaseMessage
    from langgraph.errors import InvalidUpdateError

    hidden = re.compile(r"(?:api|access|private)[_-]?key|token|password|passwd|secret|credential|authorization|cookie", re.I)
    remaining = MAX_TEXT

    def public(value, depth=0):
        nonlocal remaining
        remaining -= max(1, len(value)) if type(value) is str else 1
        if depth > 16 or remaining < 0:
            raise InvalidUpdateError("State: Слишком большой объём входных данных.")
        if isinstance(value, BaseMessage):
            return public({"role": value.type, "content": str(value.text)}, depth + 1)
        if type(value) is str and not re.search(r"[\0\ud800-\udfff]", value):
            return live.mask(value) if live else value
        if value is None or type(value) is bool or (type(value) is int and abs(value) < 2**53):
            return value
        if type(value) is float and math.isfinite(value):
            return value
        if type(value) is list:
            return [public(item, depth + 1) for item in value]
        if type(value) is dict:
            for name in value:
                if (type(name) is not str or not 1 <= len(name) <= 128 or name.startswith("_")
                        or name in {"ticket_id", "last_resume_id", "trace", "metadata", "interrupt_id",
                                    "constructor", "prototype"}
                        or hidden.search(name) or public(name, depth + 1) != name):
                    raise InvalidUpdateError("State: В данных для узла есть скрытые поля.")
            return {k: public(v, depth + 1) for k, v in value.items()}
        raise InvalidUpdateError("State: Вход узла должен содержать текст, сообщения или данные JSON.")

    lines = []
    for name in names:
        if name not in state:
            continue
        value = public(state[name])
        text = value if type(value) is str else json.dumps(value, ensure_ascii=False)
        lines.append(text if len(names) == 1 else f"{name}: {text}")
    text = "\n".join(lines)
    if not text.strip():
        raise InvalidUpdateError("State: Заполните выбранные поля до выполнения узла.")
    if len(text) > MAX_TEXT:
        raise InvalidUpdateError("State: Слишком большой объём входных данных.")
    return text


def _state_output(field, key, text, out):
    """Return one contribution. The State channel applies the reducer exactly once."""
    if field["reducer"] == "add_messages":
        from langchain_core.messages import AIMessage
        return [AIMessage(content=text)]
    kind = field["type"]
    item = kind.removeprefix("list[").removesuffix("]") if kind.startswith("list[") else kind
    scalar = item.removeprefix("dict[str, ").removesuffix("]")
    success = out not in ("no", "reject", "revise", "exhausted")
    value = {"int": 1, "float": 1.0, "bool": success}.get(scalar, text)
    if item.startswith("dict"):
        value = {key: value}
    return [value] if kind.startswith("list") else value


def _nested_groups(nodes, routes):
    """Every reachable block has one static stack of (fork, port) pairs.

    Enter a branch by pushing one pair, leave it by popping at its join.
    Revisiting a node on the same stack is a local loop or convergence.
    """
    from collections import deque

    paths, joins, endings, barriers = {}, {}, {}, {}
    start = next(key for key, node in nodes.items() if node["kind"] == "start")
    queue = deque([(start, ())])
    while queue:
        key, path = queue.popleft()
        if key in paths:
            if paths[key] != path:
                raise ValueError("Parallel branches must be disjoint")
            continue
        paths[key] = path
        kind = nodes[key]["kind"]
        for port, dest in routes[key].items():
            child = path + ((key, port),) if kind == "fork" else path
            if dest == END:
                if child:
                    raise ValueError("A branch must reach its join")
                continue
            target = dest.removeprefix("node_")
            if nodes[target]["kind"] == "join":
                if not child or kind == "fork":
                    raise ValueError("Expected a non-empty branch before a join")
                fork, branch = child[-1]
                if (joins.setdefault(target, fork) != fork
                        or barriers.setdefault(fork, target) != target):
                    raise ValueError("Expected a common join for each fork")
                endings.setdefault((fork, branch), set()).add(key)
                child = child[:-1]
            queue.append((target, child))
    for key, node in nodes.items():
        if node["kind"] == "fork" and any(
                (key, port) not in endings for port in node["config"]["branches"]):
            raise ValueError("Every branch needs an exit to its join")
        if node["kind"] == "join" and key not in joins:
            raise ValueError("Missing fork for join")
    return paths, joins, endings


def _parallel_groups(nodes, routes):
    """Use a native LangGraph barrier with one completion per named branch."""
    paths, joins, endings = _nested_groups(nodes, routes)
    finishes, synthetic = {}, set()
    for (fork, port), sources in endings.items():
        tail = next(iter(sources))
        if len(sources) == 1 and nodes[tail]["kind"] not in ("condition", "router", "approval"):
            endpoint = "node_" + tail
        else:
            # Mutually exclusive exits must signal the same barrier input.
            # Waiting for all possible source nodes would deadlock the group.
            endpoint = f"_finish_{fork}_{nodes[fork]['config']['branches'].index(port)}"
            synthetic.add(endpoint)
        finishes[fork, port] = endpoint
    return paths, joins, finishes, synthetic


def _merge_updates(left, right):
    # The outer split/join resets the channel. A nested join consumes only
    # its own slots, leaving other in-flight branches in the checkpoint.
    if not right:
        return {}
    return {k: v for k, v in (left | right).items() if v is not None}


async def _split(state):
    return {"text": state.get("text", state["question"]), "_updates": {}}, "all", []


def _message_update(value):
    """Keep the caller's messages intact. All previews and checkpoints share one ID."""
    from uuid import uuid4
    from langchain_core.messages import convert_to_messages

    messages = convert_to_messages(value if isinstance(value, list) else [value])
    return [m.model_copy(update={"id": str(uuid4())}) if m.id is None else m for m in messages]


def _branch_fields(shared, previous, update, changes, fields):
    from langgraph.graph import add_messages

    # Callbacks and the debugger see the full local value. Keep only the
    # contribution since this fork for the barrier, excluding inherited State.
    deltas = previous.get("deltas", {}).copy()
    for name, reduce in fields.items():
        if reduce is None or name not in update:
            continue
        value = update[name]
        if reduce is add_messages:
            from langchain_core.messages import RemoveMessage
            from langgraph.errors import InvalidUpdateError

            messages = _message_update(value)
            if any(isinstance(message, RemoveMessage) for message in messages):
                raise InvalidUpdateError(
                    "Примените RemoveMessage до разветвления или после объединения веток."
                )
            value = update[name] = changes[name] = add_messages([], messages)
        if name in shared:
            changes[name] = reduce(shared[name], value)
        deltas[name] = reduce(deltas[name], value) if name in deltas else value
    return deltas


def _join_fields(pending, ports, fields):
    from langgraph.errors import InvalidUpdateError

    # Port order, independent of task completion order. The outer StateGraph
    # (or the parent branch for a nested join) applies this update once.
    result = {}
    for port in ports:
        part = pending[port]
        for name, reduce in fields.items():
            source = part["values"] if reduce is None else part.get("deltas", {})
            if name not in source:
                continue
            if name not in result:
                result[name] = source[name]
            elif reduce is None:
                raise InvalidUpdateError(
                    f"Несколько веток изменили поле State {name!r}. Задайте редьюсер или оставьте одну запись."
                )
            else:
                result[name] = reduce(result[name], source[name])
    return result


async def _join(state, *, ports, merge, fields):
    pending = state["_updates"]
    # Never publish a partial answer or dispatch another model after a
    # branch has exhausted its call budget.
    for part in pending.values():
        if part["exhausted"]:
            values = part["values"]
            update = {"text": values["text"], "_updates": {}}
            if "reason" in values:
                update["reason"] = values["reason"]
            return update, "exhausted", []
    states = {port: pending[port]["values"] for port in ports}
    answers = {port: values["text"] for port, values in states.items()}
    if merge == "join":
        text = "\n\n".join(answers.values())
    else:
        text = answers[ports[0] if merge == "first" else ports[-1]]
    if len(text) > MAX_TEXT:
        raise ValueError("Invalid or oversized text")
    revision = max(v.get("revision", state.get("revision", 0)) for v in states.values())
    return {**_join_fields(pending, ports, fields),
            "text": text, "revision": revision + 1, "review": None, "route": "next",
            "branches": answers, "branch_states": states, "_updates": {}}, "next", []


def _apply_review(pause, vote, live):
    """Apply one vote to the exact draft shown at this interrupt."""
    if isinstance(vote, str):  # Direct LangGraph resumes of sequential approvals.
        vote = {"decision": vote}
    if not isinstance(vote, dict) or vote.get("decision") not in ("approve", "reject", "revise"):
        raise ValueError("Invalid decision")
    decision = vote["decision"]
    revision = pause["revision"]
    review = {"id": pause["node_id"], "decision": decision, "revision": revision, "edited": False}
    update = {"route": decision, "review": review}

    def checked(field, limit):
        text = vote.get(field)
        if not isinstance(text, str) or not text.strip() or "\x00" in text or len(text) > limit:
            raise ValueError("Invalid review text")
        return live.mask(text) if live else text

    if decision == "revise":
        if not pause.get("can_revise"):
            raise ValueError("Missing revision route")
        review["comment"] = checked("comment", 2000)
    elif "comment" in vote:
        raise ValueError("Only revision requests accept a comment")
    if "edited_text" in vote:
        if decision == "reject" or not pause.get("can_edit"):
            raise ValueError("Editing is unavailable")
        text = checked("edited_text", MAX_TEXT)
        if text != pause["draft"]:
            review["edited"] = True
            update.update(text=text, revision=revision + 1)
    if decision == "reject":
        update.update(text="Ответ отклонён.", revision=revision + 1)
    return update


def _branch_approval(state, *, node, targets, previous, scope, iteration, live):
    """Sequential requests interrupt directly. Branches park until the shared gate."""
    from uuid import uuid4
    from langgraph.types import interrupt

    if previous and "review_update" in previous:
        return previous["review_update"]
    if previous and "decision" in previous:  # Committed gate in an earlier checkpoint.
        return _apply_review(previous["pause"], previous["decision"], live)
    text, prompt = state["text"], node["config"]["prompt"]
    if live:
        text, prompt = live.mask(text), live.mask(prompt)
    pause = {"node_id": node["id"], "prompt": prompt, "iteration": iteration,
             "text": text, "draft": text, "revision": state.get("revision", 0),
             "can_edit": True, "can_revise": "revise" in targets, **scope}
    if previous is None:
        vote = interrupt(pause)
        update = _apply_review(pause, vote, live)
        if isinstance(vote, dict) and "interrupt_id" in vote:
            update["last_resume_id"] = vote["interrupt_id"]
        return update
    pause["interrupt_id"] = uuid4().hex
    if live:
        live.emit("branch_wait", **pause)
    return {"pause": pause}


async def _python_step(state: State, *, node, targets, callback, live, access):
    from copy import deepcopy
    from langgraph.errors import InvalidUpdateError

    kind = node["kind"]
    inputs = state
    # Inference is a static observation. A dynamic key or helper can access
    # more channels. Only an explicit rule restricts the callback's contract.
    if access and access.get("inferred"):
        inputs = deepcopy(state)
        access = None
    elif access is not None:
        # A callback may mutate a list in place. Copy the selected data so
        # reading alone cannot change a channel or its before/after display.
        keys = {*access["reads"], "iteration", "fork", "branch", "branch_path", "review"}
        inputs = deepcopy({k: state[k] for k in keys if k in state})
    try:
        if _inspect.iscoroutinefunction(callback):
            value = await callback(inputs)
        else:
            value = await _asyncio.to_thread(callback, inputs)
        if _inspect.isawaitable(value):
            value = await value
    except KeyError as exc:
        if (access is not None and exc.args and type(exc.args[0]) is str
                and exc.args[0] in state and exc.args[0] not in inputs):
            raise InvalidUpdateError("State: Включите чтение нужного поля в настройках узла Python.") from None
        raise
    revision = state.get("revision", 0)
    if kind == "python":
        if not isinstance(value, dict):
            raise ValueError("A Python step must return a state update")
        if access is not None and not value.keys() <= set(access["writes"]):
            raise InvalidUpdateError("State: Узел Python вернул поле без разрешения на запись.")
        # Preserve custom State fields while keeping execution metadata internal.
        update = {k: v for k, v in value.items() if k not in _INTERNAL}
        out = "next"
    else:
        if not isinstance(value, str) or value not in targets:
            raise ValueError("Unknown conditional branch")
        out = value
        update = {"route": out}

    if "text" not in state and (kind == "python" or targets[out] == END):
        update.setdefault("text", update.get("question", state["question"]))
    for field in ("text", "question"):
        if field not in update:
            continue
        text = update[field]
        if not isinstance(text, str) or not text.strip() or "\x00" in text or len(text) > MAX_TEXT:
            raise ValueError("Invalid or oversized text")
        if live:
            update[field] = live.mask(text)
    if "text" in update:
        update.update(revision=revision + 1, review=None)
    elif kind == "python" and (state.get("review") or {}).get("decision") == "revise":
        # A Python callback receives the draft and comment separately.
        # Consume the request even when its update keeps the original text.
        update["review"] = None
    return update, out, []


async def _step(state: State, *, action, node, targets, limit, trace, live, scope, slots, children,
                fields, access, definitions):
    from copy import deepcopy

    key, kind = node["id"], node["kind"]
    # LangGraph re-enters an interrupted node and retries failed attempts.
    # Only a successful state update commits the visit alongside its trace.
    visits = dict(state.get("visits", {}))
    pending = state.get("_updates", {})
    local_visits = {}
    if slots:
        if any(part["exhausted"] for part in pending.values()):
            # Drain the barriers without dispatching more callbacks or models.
            return {}
        # Read parent changes down the current path, never a sibling's state.
        # Only the innermost delta will be written back to the checkpoint.
        shared = {k: v for k, v in state.items() if k not in ("_updates", "trace")}
        for slot in slots:
            previous = pending.get(slot, {})
            values = previous.get("values", {})
            local_visits = previous.get("visits", {})
            visits.update(local_visits)
            shared.update(values)
        state = deepcopy({**shared, "visits": visits, **scope})
    if kind == "join":
        # At the outer barrier, include a failure from *any* depth, even
        # when the intervening groups were drained without publishing text.
        if slots:
            pending = {port: pending[slot] for port, slot in children.items()}
        state = {**state, "_updates": pending}
        local_visits = dict(local_visits)
        for part in pending.values():
            local_visits.update(part["visits"])
        visits.update(local_visits)
    iteration = visits[key] = visits.get(key, 0) + 1
    if live:
        extra = {}
        if access is not None and hasattr(live, "state_inputs"):
            extra["state_inputs"] = live.state_inputs(state, access)
        live.emit("node_start", id=key, kind=kind, iteration=iteration, **scope, **extra)
    builtin = access is not None and kind not in ("python", "router")
    selected = _state_input(state, access["reads"], live) if builtin and access["reads"] else None
    inputs = {**state, "iteration": iteration}
    if selected is not None:
        field = node["config"]["field"] if kind == "condition" else "text"
        inputs[field] = selected
        if kind == "agent" and (state.get("review") or {}).get("decision") == "revise":
            # Keep the draft the human actually reviewed, even if the user
            # routed another field into the model on the initial visit.
            if selected != state["text"]:
                inputs[field] = state["text"] + "\n\n" + selected
    if kind == "approval":
        update = _branch_approval(inputs, node=node, targets=targets, previous=previous if slots else None,
                                  scope=scope, iteration=iteration, live=live)
        out, calls = update.get("route"), []
        if out is None:
            # Keep the visit uncommitted until this particular vote arrives.
            part = {**previous, "values": values, "visits": local_visits, "exhausted": False, **update}
            return {"_updates": {slots[-1]: part}}
        if selected is not None and "text" not in update and state.get("text") != selected:
            update.update(text=selected, revision=state.get("revision", 0) + 1)
    else:
        update, out, calls = await action(inputs)
    # LangChain's message.text can be a TextAccessor (a str subclass).
    # Store plain strings for typed projections and the public trace.
    if "text" in update and isinstance(update["text"], str):
        update["text"] = str.__str__(update["text"])
    if builtin:
        if kind == "join" and selected is not None and out != "exhausted":
            update["text"] += "\n\n" + selected
            if len(update["text"]) > MAX_TEXT:
                raise ValueError("Invalid or oversized text")
        text = out if kind == "condition" else update.get("text", inputs.get("text", ""))
        for name in access["writes"]:
            value = _state_output(definitions[name], key, text, out)
            # A join can both publish branch updates and write its own result.
            if name in update and fields[name] is not None:
                value = fields[name](update[name], value)
            update[name] = value
    target = None if kind == "fork" else targets[out]
    status = "running"
    if target == END:
        review = update.get("review", state.get("review")) or {}
        status = "rejected" if review.get("decision") == "reject" else "completed"
        if out == "exhausted" and kind != "router":
            status = "exhausted"
    elif any(visits.get(dst.removeprefix("node_"), 0) >= limit
             for dst in (targets.values() if kind == "fork" else [target])):
        # Stop on the last completed step, before dispatching another model,
        # Python function or approval. Keep the chosen port in the trace.
        status = "exhausted"
        update["reason"] = "iteration_limit"
    if slots:
        update.pop("_updates", None)
        changes = {**values, **update}
        changes.setdefault("text", state["text"])
        part = {"values": changes, "visits": {**local_visits, key: iteration}, "exhausted": status == "exhausted"}
        if fields and (deltas := _branch_fields(shared, previous, update, changes, fields)):
            part["deltas"] = deltas
        result = {"_updates": {**dict.fromkeys(children.values()), slots[-1]: part}}
    else:
        if live and hasattr(live, "state_delta"):
            from langgraph.graph import add_messages

            for name, reduce in fields.items():
                if reduce is add_messages and name in update:
                    update[name] = _message_update(update[name])
        result = {**update, "visits": visits, "status": status}
    if trace:
        frame = {"id": key, "kind": kind, "iteration": iteration, "out": out, **scope,
                 "status": status, "calls": calls,
                 "revision": update.get("revision", state.get("revision", 0)),
                 **_preview(update.get("text", state.get("text", "")), 512)}
        if "reason" in update:
            frame["reason"] = update["reason"]
        if kind == "approval":
            frame["review"] = update["review"]
        if live and hasattr(live, "state_delta"):
            delta = live.state_delta(state, update, fields, access)
            if delta:
                frame["state_delta"] = delta
        result["trace"] = [frame]
        if live:
            live.emit("node_end", frame=frame)
    return result


def _route(state: State, *, direct=False, slot=None):
    if slot is not None:
        pending = state["_updates"]
        if any(part["exhausted"] for part in pending.values()):
            return "_limit"
        if "pause" in pending[slot]:
            return "_wait"
        return pending[slot]["values"]["route"]
    if state.get("status") == "exhausted" and state.get("reason") != "iteration_limit":
        return "exhausted"
    if state.get("reason") == "iteration_limit":
        return "_limit"
    return "next" if direct else _builtin_route(state)


def build_graph(saver, spec, directory, get_model, *, receiver=None, lab=False, live=None):
    from collections import Counter
    from operator import add, or_
    from langgraph.graph import add_messages

    reducers = {"replace": None, "add": add, "merge": or_, "add_messages": add_messages}
    definitions = {f["name"]: f for f in spec.get("state_fields", [])}
    fields = {name: reducers[f["reducer"]] for name, f in definitions.items()}
    limit = spec.get("max_iterations", 10)
    if type(limit) is not int or not 1 <= limit <= 50:
        raise ValueError("max_iterations must be an integer from 1 to 50")
    nodes = {n["id"]: n for n in spec["nodes"]}
    access = _state_access(spec, nodes, fields)
    names = {key: END if node["kind"] == "end" else "node_" + key
             for key, node in nodes.items()}
    routes = {key: {} for key in nodes}
    models = {}
    tools = {key: {} for key in nodes}
    # Explicit specs (including tests and Lab) can supply their own routes.
    for edge in spec["edges"]:
        src, dst = edge["from"], edge["to"]
        if edge["in"] == "flow":
            routes[src][edge["out"]] = names[dst]
        elif edge["in"] == "model":
            models[dst] = src
        elif edge["in"] == "tool":
            tools[dst][nodes[src]["config"]["name"]] = src
        else:
            raise ValueError("Unsupported port")

    callbacks = _bind(nodes, names, routes)
    paths, joins, finishes, synthetic = _parallel_groups(nodes, routes)
    incoming = Counter(target for ports in routes.values() for target in ports.values())
    # A graph.py upgrade must leave the project's state.py and nodes.py intact.
    schema = State
    if "visits" not in State.__annotations__:
        class VisitState(State, total=False):
            visits: dict[str, int]
            reason: str
        schema = VisitState
    if joins:
        from typing import Annotated

        class ParallelState(schema, total=False):
            _updates: Annotated[dict[str, dict], _merge_updates]
            branches: dict[str, str]
            branch_states: dict[str, dict]

        schema = ParallelState
    legacy = "targets" in _inspect.signature(_execute).parameters
    if legacy:
        class CallsOnly:
            # _step now owns node events. Keep streaming model and tool calls.
            def emit(self, *args, **kwargs):
                pass

            def __getattr__(self, name):
                return getattr(live, name)

        async def old_action(state, **kwargs):
            update = await _execute(state, **kwargs)
            frames = update.pop("trace", [])
            return update, update["route"], frames[0]["calls"] if frames else []

    graph = StateGraph(schema, input_schema=Request)
    for endpoint in sorted(synthetic):
        graph.add_node(endpoint, lambda state: {})

    order = {key: tuple(nodes[fork]["config"]["branches"].index(port) for fork, port in path)
             for key, path in paths.items() if path and nodes[key]["kind"] == "approval"}
    if order:
        from langgraph.types import Command, interrupt

        async def gate(state):
            # Deferred until all runnable siblings finish. The LangGraph
            # interrupt ID changes on each resume. IDs in the branch slots
            # stay stable across decisions, recoveries and worker restarts.
            pending = state["_updates"]
            waiting = [(slot, part["pause"]) for slot, part in pending.items() if "pause" in part]
            if any(part["exhausted"] for part in pending.values()):
                # The waiting paths still need to signal their barriers.
                # _step drains them without invoking any action or review.
                return Command(goto=[names[p["node_id"]] for _, p in waiting])
            waiting.sort(key=lambda item: order[item[1]["node_id"]])
            vote = interrupt({"approvals": [pause for _, pause in waiting]})
            if not isinstance(vote, dict):
                raise ValueError("Invalid decision")
            for slot, pause in waiting:
                if vote.get("interrupt_id") == pause["interrupt_id"]:
                    selected = {**pending[slot], "review_update": _apply_review(pause, vote, live)}
                    destinations = [names[pause["node_id"]]]
                    if len(waiting) > 1:
                        destinations.append("_branch_gate")
                    return Command(update={"_updates": {slot: selected},
                                           "last_resume_id": pause["interrupt_id"]}, goto=destinations)
            raise ValueError("Stale or invalid decision")

        graph.add_node("_branch_gate", gate, defer=True,
                       destinations=tuple(names[key] for key in order))

    def launch(state, *, destinations):
        return END if state.get("status") == "exhausted" else destinations

    async def agent_step(state, *, invoke, demo):
        review = state.get("review") or {}
        if review.get("decision") != "revise":
            return await invoke(state)
        # Only the selected agent's HumanMessage gets this context. Keep
        # the original question, stored draft and system prompt unchanged.
        question, draft = state["question"], state["text"]
        if demo:
            # FakeModel echoes its input. Bound the echo even for a compound
            # agent, and skip keyword tools that would hide the feedback.
            if len(question) > 1024:
                question = question[:1024] + "…"
            if len(draft) > 16384:
                draft = draft[:16384] + "…"
        message = (
            "Исправь ответ с учётом замечания и верни новую версию.\n\n"
            f"Вопрос: {question}\n\nЧерновик: {draft}\n\n"
            f"Комментарий: {review['comment']}"
        )
        return await invoke({**state, "text": message}, **({"tools": {}} if demo else {}))

    for key, node in nodes.items():
        kind = node["kind"]
        if kind in ("model", "tool", "end"):
            continue
        targets = routes[key]
        if kind == "start":
            graph.add_edge(START, targets["next"])
            continue
        is_agent = kind in ("agent", "loop", "parallel", "subgraph")
        path = paths.get(key, ())
        # Retain the original unqualified keys for simple groups and old
        # checkpoints. Nested forks can reuse the same public branch names.
        slots = [f"{fork}:{port}" if depth else port
                 for depth, (fork, port) in enumerate(path)]
        scope, children = {}, {}
        if path or kind in ("fork", "join"):
            scope["branch_path"] = [port for _, port in path]
        if path:
            scope.update(fork=path[-1][0], branch=path[-1][1])
        if is_agent or kind == "join":
            targets["exhausted"] = END
        if kind == "fork":
            scope["branches"] = node["config"]["branches"]
            action = _split
        elif kind == "join":
            fork = joins[key]
            ports = nodes[fork]["config"]["branches"]
            scope.update(fork=fork, branches=ports)
            children = {port: f"{fork}:{port}" if path else port for port in ports}
            action = _partial(_join, ports=ports, merge=node["config"]["merge"], fields=fields)
        elif kind in ("python", "router"):
            action = _partial(_python_step, node=node, targets=targets, callback=callbacks[key],
                              live=live, access=access.get(key))
        elif legacy:
            action = _partial(old_action, node=node, targets=targets, get_model=get_model, lab=lab,
                              live=CallsOnly() if live else None, model_id=models.get(key), tools=tools[key])
        else:
            action = _partial(_execute, node=node, get_model=get_model, lab=lab, live=live,
                              model_id=models.get(key), tools=tools[key])
        if is_agent:
            demo = lab or nodes[models[key]]["config"].get("provider") == "fake"
            action = _partial(agent_step, invoke=action, demo=demo)
        step = _partial(_step, action=action, node=node, targets=targets, limit=limit, scope=scope,
                        trace=lab or live is not None, live=live, slots=slots, children=children,
                        fields=fields, access=access.get(key), definitions=definitions)
        graph.add_node(names[key], step, **(_limits(spec) if is_agent else {}))
        if kind == "fork":
            destinations = [targets[port] for port in scope["branches"]]
            if not path and any(incoming[dst] > 1 for dst in destinations):
                # A child with a local back edge may consume its budget
                # before its parent fork. Do not start another fan-out.
                graph.add_conditional_edges(names[key], _partial(launch, destinations=destinations),
                                            [*destinations, END])
            else:
                for dst in destinations:
                    graph.add_edge(names[key], dst)
            continue
        if path:
            endpoint = finishes[path[-1]]
            if kind in ("condition", "router", "approval"):
                choices = {port: endpoint if dst.removeprefix("node_") in joins else dst
                           for port, dst in targets.items()}
                if kind == "approval":
                    choices["_wait"] = "_branch_gate"
                graph.add_conditional_edges(names[key], _partial(_route, slot=slots[-1]),
                                            {**choices, "_limit": endpoint})
            elif names[key] != endpoint:
                dst = targets["next"]
                graph.add_edge(names[key], endpoint if dst.removeprefix("node_") in joins else dst)
            continue
        # Only a merge (including a loop entry) can exceed its visit budget
        # before its predecessor. Keep ordinary single edges unconditional.
        direct = kind in ("prompt", "python")
        if kind == "join" or any(dst != END and incoming[dst] > 1 for dst in targets.values()):
            graph.add_conditional_edges(names[key], _partial(_route, direct=direct),
                                        {**targets, "_limit": END})
        elif direct:
            graph.add_edge(names[key], targets["next"])
        else:
            graph.add_conditional_edges(names[key], _builtin_route, targets)
    # LangGraph requires all sources of a barrier to be registered first.
    for join, fork in joins.items():
        ports = nodes[fork]["config"]["branches"]
        graph.add_edge([finishes[fork, port] for port in ports], names[join])
    return graph.compile(checkpointer=saver)
