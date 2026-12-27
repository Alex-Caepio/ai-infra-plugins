"""Один каталог на обращение. Запускайте команды последовательно."""

import argparse
import asyncio
import json
import sqlite3
from contextlib import closing
from pathlib import Path

from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.types import Command

from workflow import DemoModel, build_graph

TICKET = {"ticket_id": "T1", "question": "Когда придёт возврат?"}
CONFIG = {"configurable": {"thread_id": TICKET["ticket_id"]}, "recursion_limit": 64}


def record(directory, key, text):
    """Локальный получатель имитирует дедупликацию по ключу операции."""
    with closing(sqlite3.connect(directory / "inbox.db")) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS replies (id TEXT PRIMARY KEY, body TEXT)")
        db.execute("INSERT INTO replies VALUES (?, ?) ON CONFLICT(id) DO NOTHING", (key, text))
        saved = db.execute("SELECT body FROM replies WHERE id = ?", (key,)).fetchone()
        if saved != (text,):
            raise ValueError("По этому ключу уже записан другой ответ")


async def run(directory, action, interrupt_id=None, *, receiver=record):
    async def publish(key, text):
        await asyncio.to_thread(receiver, directory, key, text)

    async with AsyncSqliteSaver.from_conn_string(str(directory / "state.db")) as saver:
        graph = build_graph(saver, DemoModel(), publish)
        snapshot = await graph.aget_state(CONFIG)
        pending = snapshot.interrupts
        if action == "start" and snapshot.metadata is None:
            data = TICKET
        elif action in ("approve", "reject") and pending and pending[0].id == interrupt_id:
            data = Command(resume={interrupt_id: action})
        elif action == "recover" and snapshot.next and not pending:
            data = None
        elif action == "status":
            return describe(snapshot)
        else:
            raise ValueError("Команда или ID не соответствует текущему состоянию. Проверьте status.")
        await graph.ainvoke(data, CONFIG, durability="sync", version="v2")
        return describe(await graph.aget_state(CONFIG))


def describe(snapshot):
    if snapshot.interrupts:
        pause = snapshot.interrupts[0]
        return {"status": "waiting", "interrupt_id": pause.id, **pause.value}
    if snapshot.next:
        return {"status": "unfinished", "next": snapshot.next}
    return {"status": snapshot.values.get("status", "new")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Существующий каталог для демо")
    parser.add_argument("action", choices=("start", "status", "approve", "reject", "recover"))
    parser.add_argument("interrupt_id", nargs="?")
    args = parser.parse_args()
    if not args.directory.is_dir():
        parser.error("Укажите существующий каталог")
    if (args.interrupt_id is not None) != (args.action in ("approve", "reject")):
        parser.error("ID требуется только для approve и reject")
    try:
        print(json.dumps(asyncio.run(run(**vars(args))), ensure_ascii=False))
    except ValueError as exc:
        parser.error(str(exc))
