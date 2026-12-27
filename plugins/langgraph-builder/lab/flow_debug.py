"""Checkpoint debugger for the visual flow runner. Called under locked_thread."""
from uuid import uuid4

from langgraph.checkpoint.base import create_checkpoint
from langgraph.types import Command

from flow_debug_state import inspect_state, prepare_update


class DebugError(Exception):
    """Fixed, user-facing errors. Never display arbitrary project exceptions."""


def visible(snapshot, ids):
    # Synthetic join signals and the deferred approval gate run between steps.
    return [name[5:] for name in snapshot.next if name.startswith("node_") and name[5:] in ids]


def checkpoint_id(snapshot):
    return snapshot.config["configurable"].get("checkpoint_id") if snapshot.config else None


async def edit_state(graph, saver, record, update):
    """Save new channel values without executing a node or its routing function.

    At a breakpoint the scheduler already selected the next tasks. Replaying a
    previous writer with aupdate_state(as_node=...) could route twice or lose
    siblings at a barrier. Keep the pending triggers and version history intact.
    Only clean checkpoints in the isolated SQLite debugger may be edited.
    """
    if record.pending_writes:
        raise DebugError("Есть незавершённые операции. Сначала продолжите выполнение.")
    step = record.metadata["step"] + 1
    original = record.checkpoint
    checkpoint = create_checkpoint(original, None, step)
    values = checkpoint["channel_values"] = dict(original["channel_values"])
    versions = checkpoint["channel_versions"] = dict(original["channel_versions"])
    changed = {}
    for key, value in update.items():
        channel = graph.channels[key].from_checkpoint(values.get(key))
        if channel.update([value]):
            values[key] = channel.checkpoint()
            versions[key] = changed[key] = saver.get_next_version(versions.get(key), None)
    if not changed:
        raise DebugError("Значения State не изменились.")
    metadata = {**record.metadata, "source": "update", "step": step, "debug_mode": "edit"}
    await saver.aput(record.config, checkpoint, metadata, changed)


def resume_value(runtime, snapshot, req):
    if len(snapshot.interrupts) != 1:
        raise DebugError("Этот шаг не ожидает решения.")
    pause = snapshot.interrupts[0]
    if not any(runtime.valid_decision(p, req) for p in runtime._approval_requests(pause)):
        raise DebugError("Решение устарело. Обновите состояние.")
    vote = {k: req[k] for k in ("decision", "interrupt_id", "edited_text", "comment") if k in req}
    return Command(resume={pause.id: vote})


async def run_debug(graph, saver, req, runtime, live):
    from agent.state import State

    spec = runtime.SPEC
    action, thread, options = req["action"], req["thread_id"], req["debug"]
    ids = {n["id"] for n in spec["nodes"] if n["kind"] not in ("start", "end", "model", "tool")}
    mode = options.get("mode")
    stops = options.get("breakpoints", [])
    if not set(stops) <= ids:
        raise DebugError("Точку останова можно поставить только на выполняемом блоке.")
    version = runtime.graph_version(spec)
    cfg = {
        "configurable": {"thread_id": thread},
        "recursion_limit": len(spec["nodes"]) * 3 * spec.get("max_iterations", 10) + 2,
        "metadata": {"execution_id": str(uuid4()), "graph_version": version,
                     "debug_mode": mode, "debug_stops": ",".join(stops)},
    }
    snap = await graph.aget_state(cfg)
    if snap.metadata is not None and snap.metadata.get("graph_version") != version:
        raise DebugError("Сохранённая версия графа отличается. Выберите новый поток.")
    if action == "start":
        if snap.metadata is not None:
            raise DebugError("Поток уже существует. Выберите другой ID.")
        data = {"ticket_id": thread, "question": req["question"]}
    elif action != "status":
        if not checkpoint_id(snap) or options.get("checkpoint_id") != checkpoint_id(snap):
            raise DebugError("Состояние уже изменилось. Нажмите «Обновить состояние».")
        if action == "resume":
            data = resume_value(runtime, snap, req)
        elif snap.interrupts or not (snap.next or snap.tasks):
            raise DebugError("Продолжение невозможно. Проверьте согласования и состояние потока.")
        elif action == "edit":
            pending = visible(snap, ids)
            if not pending or any(task.error for task in snap.tasks):
                raise DebugError("Редактирование доступно на точке останова или между шагами.")
            try:
                update = prepare_update(snap.values, spec, pending, State, options["patch"], options.get("scope", ""))
            except ValueError as exc:
                raise DebugError(str(exc)) from None
            await edit_state(graph, saver, await saver.aget_tuple(cfg), update)
        elif action == "recover":
            data = None
        else:
            raise DebugError("Неизвестная команда отладчика.")

    if action in ("start", "recover", "resume"):
        live.visits.update(step["id"] for step in snap.values.get("trace", []))
        before = ids if mode in ("step", "pause") else stops
        await graph.ainvoke(data, cfg, interrupt_before=["node_" + key for key in before],
                            durability="sync", version="v2")
    snap = await graph.aget_state(cfg)
    result = runtime.describe(snap)
    if snap.metadata is None:
        return result
    pending = visible(snap, ids)
    mode = snap.metadata.get("debug_mode")
    stops = list(filter(None, snap.metadata.get("debug_stops", "").split(",")))
    failed = any(task.error for task in snap.tasks)
    if result["status"] == "unfinished" and pending and not failed:
        result.update(status="paused", next=pending)
    reason = result["status"]
    if reason == "paused":
        if mode == "edit":
            reason = "edit"
        elif any(key in stops for key in pending):
            reason = "breakpoint"
        else:
            reason = "entry" if mode == "pause" else "step"
    scopes = inspect_state(snap.values, spec, pending, State, live.mask)
    if result["status"] != "paused" or (await saver.aget_tuple(cfg)).pending_writes:
        for scope in scopes:
            scope["editable"] = []
    result["debug"] = {"checkpoint_id": checkpoint_id(snap), "reason": reason, "next": pending,
                       "breakpoints": stops, "scopes": scopes}
    return result


def branch_origin(record):
    meta = record.metadata
    return {"parent_id": meta["fork_thread"], "step": meta["fork_step"],
            "checkpoint_id": meta["fork_checkpoint"]}


async def read_origin(saver, config):
    """Provenance is committed atomically with the new thread's first snapshot."""
    from contextlib import aclosing

    async with aclosing(saver.alist(config, filter={"source": "fork"}, limit=1)) as records:
        async for record in records:
            if "fork_step" in record.metadata:
                return branch_origin(record)


async def _boundary(saver, parent, step):
    """Find the first committed checkpoint covering a trace row.

    Trace counts are monotonic within each flow thread. Several parallel
    updates share a count, and internal barriers may add no trace rows. Load
    only O(log n) snapshots, even for large loops with cumulative histories.
    """
    await saver.setup()
    async with saver.conn.execute(
        "SELECT checkpoint_id FROM checkpoints WHERE thread_id=? AND checkpoint_ns='' "
        "ORDER BY checkpoint_id", (parent,)
    ) as cursor:
        ids = [row[0] for row in await cursor.fetchall()]
    lo, hi, match = 0, len(ids), None
    while lo < hi:
        mid = (lo + hi) // 2
        config = {"configurable": {"thread_id": parent, "checkpoint_ns": "", "checkpoint_id": ids[mid]}}
        row = await saver.aget_tuple(config)
        if row.metadata.get("step", -1) < 0 or len(row.checkpoint["channel_values"].get("trace", [])) < step:
            lo = mid + 1
        else:
            match, hi = row, mid
    if match is None:
        raise DebugError("В этой истории нет выбранного шага.")
    # A branch may begin after several parallel nodes. Keep the whole group
    # attached to that same edited checkpoint in later generations.
    first = match.metadata.get("fork_first", 0)
    if lo > 0 and match.metadata["step"] > 0:
        before = await saver.aget_tuple({"configurable": {
            "thread_id": parent, "checkpoint_ns": "", "checkpoint_id": ids[lo-1]}})
        first = len(before.checkpoint["channel_values"].get("trace", [])) + 1
    return match, first


async def branch_point(root, graph, runtime, req, live, check_thread):
    """Resolve the checkpoint on the server. Never trust a client-supplied State."""
    from agent.state import State
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    parent = req["parent_id"] if req["action"] == "branch" else req["thread_id"]
    step = req.get("step")
    if type(step) is not int or step < 0:
        raise DebugError("Выберите шаг истории.")
    seen = set()
    while parent not in seen:
        check_thread(parent)
        seen.add(parent)
        db = root / parent / "state.db"
        if not db.is_file() or db.is_symlink() or db.parent.is_symlink() or (db.parent / "run.lock").is_symlink():
            raise DebugError("Исходная история не найдена для этой версии схемы.")
        with runtime.locked_thread(root, parent):
            async with AsyncSqliteSaver.from_conn_string(str(db)) as source:
                record, first = await _boundary(source, parent, step)
                if req.get("before") and len(record.checkpoint["channel_values"].get("trace", [])) > step:
                    # Model/tool events live inside a task. If another task in
                    # its simultaneous group appears earlier in the flattened
                    # trace, both must resume from the group's shared input.
                    if record.metadata.get("source") == "fork":
                        parent = record.metadata["fork_thread"]
                        continue
                    record, first = await _boundary(source, parent, first - 1)
                if record.metadata.get("graph_version") != runtime.graph_version(runtime.SPEC):
                    raise DebugError("Сохранённая версия графа отличается от открытой схемы.")
                # Keep the prefix selectable even in a branch of a branch.
                if record.metadata.get("source") == "fork" and step < first:
                    parent = record.metadata["fork_thread"]
                    continue
                old = graph.copy(update={"checkpointer": source})
                snap = await old.aget_state(record.config)
                values = record.checkpoint["channel_values"]
                pending = [name[5:] for name in snap.next if name.startswith("node_")]
                if "_branch_gate" in snap.next:
                    pending.extend(part["pause"]["node_id"] for part in values.get("_updates", {}).values()
                                   if "pause" in part and "review_update" not in part)
                point = {"thread_id": req.get("parent_id", req["thread_id"]),
                         "step": len(values.get("trace", [])), "checkpoint_id": checkpoint_id(snap),
                         "next": pending, "terminal": not (snap.next or snap.tasks), "scopes": inspect_state(
                             values, runtime.SPEC, pending, State, live.mask, branching=True)}
                return point, record, first
    raise DebugError("Исходная история недоступна.")


def branch_update(runtime, req, point, record):
    """Validate before creating a thread, so rejected edits leave no entries."""
    from agent.state import State

    if req.get("checkpoint_id") != point["checkpoint_id"] or req["step"] != point["step"]:
        raise DebugError("Контрольная точка изменилась. Выберите шаг ещё раз.")
    try:
        return prepare_update(record.checkpoint["channel_values"], runtime.SPEC, point["next"], State,
                              req.get("patch"), req.get("scope", ""), branching=True)
    except ValueError as exc:
        raise DebugError(str(exc)) from None


async def seed_branch(graph, saver, req, record, first, update):
    """Copy the scheduler and current values, never the parent's future writes."""
    original = record.checkpoint
    values = dict(original["channel_values"])
    update["ticket_id"] = req["thread_id"]
    # Preserve siblings and parked approvals, but never let a decision made in
    # another thread answer the new branch's human-in-the-loop request.
    lanes = {**values.get("_updates", {}), **update.get("_updates", {})}
    if lanes:
        for slot, part in lanes.items():
            if "pause" in part and "review_update" not in part and "decision" not in part:
                lanes[slot] = {**part, "pause": {**part["pause"], "interrupt_id": uuid4().hex}}
        update["_updates"] = lanes
    step = record.metadata["step"]
    checkpoint = create_checkpoint(original, None, step)
    versions = checkpoint["channel_versions"] = dict(original["channel_versions"])
    for key, value in update.items():
        # This is a replacement in an independent snapshot, not an additive
        # write. Re-applying a reducer here would duplicate the prefix.
        values[key] = value
        versions[key] = saver.get_next_version(versions.get(key), None)
    checkpoint["channel_values"] = values
    metadata = {"source": "fork", "step": step, "graph_version": record.metadata["graph_version"],
                "fork_thread": req["parent_id"], "fork_step": req["step"], "fork_first": first,
                "fork_checkpoint": req["checkpoint_id"], "parents": {}}
    cfg = {"configurable": {"thread_id": req["thread_id"], "checkpoint_ns": ""}}
    await saver.aput(cfg, checkpoint, metadata, versions)
    return await graph.aget_state(cfg)
