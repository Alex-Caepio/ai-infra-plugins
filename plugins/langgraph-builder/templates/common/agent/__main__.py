import argparse
import asyncio
import json
import signal
from pathlib import Path

from langgraph.runtime import RunControl

from .runtime import TEMPLATE, run


async def execute(args):
    control = RunControl()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, control.request_drain, "SIGTERM")
    try:
        return await run(**vars(args), control=control)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def server(args, parser):
    try:
        import psycopg
        import uvicorn
        from .api import create_app
        from .queue import database_url, job_timeout, migrate
        from .worker import worker
    except ImportError:
        parser.error("Install server dependencies with python -m pip install -r server.lock")
    database_url()
    try:
        if args.action == "migrate":
            asyncio.run(migrate())
        elif args.action == "worker":
            asyncio.run(worker(args.once))
        else:
            job_timeout()
            uvicorn.run(create_app(), host=args.host, port=args.port, access_log=False)
    except psycopg.Error as exc:
        parser.error(f"{type(exc).__name__}: check PostgreSQL and run 'python -m agent migrate'")


def main():
    parser = argparse.ArgumentParser(description="Run __AGENT_NAME__")
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("start", "status", "resume", "recover"):
        sub = commands.add_parser(name)
        sub.add_argument("--thread-id", required=True)
        sub.add_argument("--data-dir", type=Path, default=Path(".agent-data"))
        if name == "start":
            sub.add_argument("--question", required=True)
        if name == "resume":
            sub.add_argument("--interrupt-id", required=True)
            sub.add_argument("--revision", type=int, required=True)
            choices = ["approve", "reject"]
            if TEMPLATE == "flow":
                choices.append("revise")
                sub.add_argument("--edited-text", help="Replacement draft for approve or revise")
                sub.add_argument("--comment", help="Required feedback for revise")
            sub.add_argument("--decision", choices=choices, required=True)
    commands.add_parser("migrate", help="Prepare PostgreSQL for this agent")
    worker = commands.add_parser("worker", help="Consume queued events from PostgreSQL")
    worker.add_argument("--once", action="store_true", help="Process at most one available job")
    api = commands.add_parser("serve", help="Run the authenticated HTTP API")
    api.add_argument("--host", default="127.0.0.1")
    api.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    try:
        if args.action in ("migrate", "worker", "serve"):
            return server(args, parser)
        print(json.dumps(asyncio.run(execute(args)), ensure_ascii=False))
    except (ValueError, BlockingIOError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
