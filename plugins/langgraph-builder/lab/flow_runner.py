"""Run the staged flow snapshot in Lab or an explicit DeepSeek session."""
import asyncio
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

from langchain_core.callbacks import AsyncCallbackHandler
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
from langgraph.errors import GraphRecursionError, InvalidUpdateError, NodeTimeoutError
from langgraph.graph import START

# Only protocol events belong on stdout. Project modules may print during
# import as well as while running nodes, tools or model callbacks.
PROTOCOL = sys.stdout


class LabError(Exception):
    """Fixed messages safe for the editor."""


def emit(event, **fields):
    payload = {"type": event, **fields}
    line = json.dumps(payload, ensure_ascii=False)
    if event == "result" and len(line.encode()) >= 4 * 1024 * 1024 and fields["data"].get("approvals"):
        # Send complete drafts separately. The text being approved must never
        # be shortened with the historical previews, even on a status read.
        data = payload["data"]
        requests = []
        for request in data["approvals"]:
            emit("approval_draft", interrupt_id=request["interrupt_id"], draft=request["draft"])
            requests.append({k: v for k, v in request.items() if k not in ("text", "draft")})
        payload["data"] = {**data, "approvals": requests}
        line = json.dumps(payload, ensure_ascii=False)
    if event == "result" and len(line.encode()) >= 4 * 1024 * 1024:
        # Preserve the latest field changes even on long-running loops.
        data = payload["data"]
        history = payload["data"] = {**data, "trace": [dict(step) for step in data["trace"]]}
        remaining = 1024 * 1024
        for step in reversed(history["trace"]):
            if "state_delta" in step:
                remaining -= len(json.dumps(step["state_delta"], ensure_ascii=False).encode())
                if remaining < 0:
                    step.pop("state_delta")
                    history["state_truncated"] = True
        line = json.dumps(payload, ensure_ascii=False)
    if event == "result" and len(line.encode()) >= 4 * 1024 * 1024:
        # A protocol line is limited to 4 MiB. Preserve every visit and port
        # even for a large graph, shortening only the final history preview.
        # Full frames still stream individually and remain in checkpoints.
        for step in payload["data"]["trace"]:
            step.update(text=step["text"][:24], calls=[], truncated=True)
        line = json.dumps(payload, ensure_ascii=False)
        if len(line.encode()) >= 4 * 1024 * 1024:
            # The static diagram can recover ancestry and fork outputs by
            # node ID. Repeating long paths here can exceed the limit even
            # without a single byte of model output.
            for step in payload["data"]["trace"]:
                step.pop("branch_path", None)
                step.pop("branches", None)
                review = step.get("review")
                if review and len(review.get("comment", "")) > 48:
                    review["comment"] = review["comment"][:48] + "…"
            line = json.dumps(payload, ensure_ascii=False)
    print(line, file=PROTOCOL, flush=True)


class PublicTokens(AsyncCallbackHandler):
    """One callback per agent invocation, including concurrent branches."""

    run_inline = True
    raise_error = True

    def __init__(self, stream, node_id, model_id, stage):
        self.stream = stream
        self.model_id = model_id
        self.fields = {"node_id": node_id, **stream.steps.get(node_id, {"iteration": 1})}
        if stage:
            self.fields["stage"] = stage
        self.pending = ""

    def mask(self, text):
        return self.stream.mask(text)

    def call(self, event, kind, key, **fields):
        emit(event, kind=kind, id=key, **self.fields, **fields)

    async def on_chat_model_start(self, serialized, messages, **kwargs):
        self.call("call_start", "model", self.model_id)

    async def on_llm_new_token(self, token, *, chunk=None, **kwargs):
        # DeepSeek puts reasoning in additional_kwargs. Never stream that,
        # tool arguments, metadata or the raw callback payload.
        delta = getattr(getattr(chunk, "message", None), "text", "")
        if not delta:
            return
        text = self.mask(self.pending + delta)
        # If a response echoes the credential across SSE chunks keep any
        # possible prefix until the next chunk confirms or rules it out.
        secret = self.stream.key
        count = min(len(text), len(secret) - 1) if secret else 0
        while count and not text.endswith(secret[:count]):
            count -= 1
        self.pending = text[len(text) - count:]
        if count < len(text):
            emit("token", id=self.model_id, text=text[:len(text) - count], **self.fields)

    async def on_llm_end(self, response, **kwargs):
        if self.pending:
            emit("token", id=self.model_id, text=self.pending, **self.fields)
            self.pending = ""


def contains_secret(value, key):
    if isinstance(value, dict):
        return any(contains_secret(item, key) for item in value.values())
    if isinstance(value, list):
        return any(contains_secret(item, key) for item in value)
    return isinstance(value, str) and key in value


class Live:
    def __init__(self, req, spec, deepseek):
        from flow_debug_state import StateTrace

        trace = StateTrace(spec, self.mask)
        self.state_inputs = trace.inputs
        self.state_delta = trace.delta
        self.key = None
        self.limit = spec.get("max_iterations", 10)
        self.visits = Counter()
        self.steps = {}
        if not deepseek:
            self.models = "fake"
            return
        from agent.model import deepseek_model

        if req.get("action") not in {"start", "resume", "recover", "status", "edit", "branch-state", "branch"}:
            raise LabError("Недоступное действие для DeepSeek.")
        models = [n for n in spec["nodes"] if n["kind"] == "model"]
        if not models or any(
            n["config"]["provider"] != "deepseek"
            or n["config"]["model"] not in ("deepseek-flash", "deepseek-v4-pro")
            for n in models
        ):
            raise LabError("Выберите DeepSeek во всех блоках модели.")
        self.models = {}
        if req["action"] not in ("status", "edit", "branch-state"):
            key = req.pop("api_key", None)
            if not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,4096}", key):
                raise LabError("Укажите ключ DeepSeek в настройках агента.")
            if contains_secret([req, spec], key):
                raise LabError("Уберите ключ API из полей схемы и запроса.")
            self.key = key
            try:
                self.models = {n["id"]: deepseek_model(n["config"]["model"], key, streaming=True)
                               for n in models}
            except ValueError as exc:
                if isinstance(exc.__cause__, ImportError):
                    raise LabError("Обновите окружение Builder по файлу зависимостей "
                                   "из langgraph-builder lab --requirements.") from None
                raise

    def emit(self, event, **fields):
        # Older editable projects emit the same events without visit numbers.
        # Derive those from committed steps, never from attempts or interrupts.
        if event == "node_start":
            key = fields["id"]
            iteration = fields.setdefault("iteration", self.visits[key] + 1)
            self.steps[key] = {k: fields[k] for k in ("iteration", "fork", "branch", "branch_path")
                               if k in fields}
            if iteration > self.limit:
                raise LabError("Достигнут лимит итераций. В проекте старая версия исполнения. "
                               "Создайте проект из схемы с обновлённым шаблоном.")
        elif event == "node_end":
            frame = fields["frame"]
            key = frame["id"]
            iteration = self.steps.get(key, {}).get("iteration", self.visits[key] + 1)
            self.visits[key] = frame.setdefault("iteration", iteration)
        emit(event, **fields)

    def callbacks(self, node_id, model_id, stage):
        return PublicTokens(self, node_id, model_id, stage)

    def mask(self, text):
        return text.replace(self.key, "[скрыто]") if self.key else text


def check_thread(thread):
    if not isinstance(thread, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", thread):
        raise LabError("Укажите ID потока латинскими буквами и цифрами. Допустимы точка, дефис и подчёркивание.")


def validate(req):
    thread = req.get("thread_id")
    check_thread(thread)
    if req["action"] in ("start", "fork"):
        text = req.get("question")
        if not isinstance(text, str) or not text.strip() or len(text) > 512 or "\0" in text:
            raise LabError("Введите вопрос до 512 символов.")
    if req["action"] == "resume":
        if (type(req.get("revision")) is not int or not isinstance(req.get("interrupt_id"), str)
                or req.get("decision") not in ("approve", "reject", "revise")):
            raise LabError("Проверьте решение и версию черновика.")
    return thread


async def initial_checkpoint(root, parent, graph_version):
    check_thread(parent)
    source = root / parent / "state.db"
    if not source.is_file() or source.is_symlink() or source.parent.is_symlink():
        raise LabError("Исходный поток не найден.")
    async with AsyncSqliteSaver.from_conn_string(str(source)) as saver:
        cfg = {"configurable": {"thread_id": parent}}
        async for record in saver.alist(cfg, filter={"step": 0}, limit=1):
            if record.metadata.get("graph_version") == graph_version:
                return record.config["configurable"]["checkpoint_id"]
    raise LabError("Начальная контрольная точка недоступна.")


async def main(deepseek=False, streaming=False):
    req = json.load(sys.stdin)
    from agent import graph as module, runtime
    from agent.graph import build_graph

    if any(n["kind"] == "fork" for n in runtime.SPEC["nodes"]) and not hasattr(module, "_parallel_groups"):
        raise LabError("Для параллельных веток обновите agent/graph.py в редакторе кода проекта.")
    if req.get("decision") == "revise" or "edited_text" in req or "comment" in req:
        if not hasattr(runtime, "valid_decision") or not hasattr(module, "_apply_review"):
            raise LabError("Для правок и доработки обновите agent/graph.py и agent/runtime.py.")
    root = Path(sys.argv[1])
    live = Live(req, runtime.SPEC, deepseek) if streaming else None
    model = live.models if live else "fake"
    thread = validate(req)
    action = req["action"]
    db = root / thread / "state.db"
    if action not in ("start", "fork", "branch") and not db.is_file():
        raise LabError("Поток не найден для этой версии схемы.")
    if db.is_symlink() or (db.parent / "run.lock").is_symlink():
        raise LabError("Проверьте каталог данных Lab.")
    if action == "fork":
        checkpoint = await initial_checkpoint(root, req.get("parent_id"), runtime.GRAPH_VERSION)
    if action in ("branch-state", "branch"):
        if not live:
            raise LabError("Для ветвления откройте историю выполнения в конструкторе.")
        from flow_debug import DebugError, branch_point, branch_update, seed_branch
        preview = build_graph(None, runtime.SPEC, db.parent, lambda: model, lab=not deepseek, live=live)
        try:
            point, record, first = await branch_point(root, preview, runtime, req, live, check_thread)
            if action == "branch-state":
                return point
            update = branch_update(runtime, req, point, record)
        except DebugError as exc:
            raise LabError(str(exc)) from None
    # Keep the same writer lock through the snapshot read. A concurrent vote
    # must not cause the result and the trace to come from different heads.
    with runtime.locked_thread(root, thread) as directory:
        async with AsyncSqliteSaver.from_conn_string(str(db)) as saver:
            cfg = {"configurable": {"thread_id": thread}}
            graph = build_graph(saver, runtime.SPEC, directory, lambda: model, lab=not deepseek, live=live)
            if action in ("start", "fork", "branch") and await saver.aget_tuple(cfg):
                raise LabError("Поток уже существует. Откройте его или выберите другое имя.")
            if action == "branch":
                snap = await seed_branch(graph, saver, req, record, first, update)
                action = "recover" if snap.next or snap.tasks else "status"
                if "debug" in req:
                    from flow_debug import checkpoint_id
                    options = {"mode": "continue", "breakpoints": [], "checkpoint_id": checkpoint_id(snap)}
                    req = {**req, "action": action, "debug": options if action == "recover" else {}}
            if live and "debug" not in req and action in ("recover", "resume"):
                previous = (await graph.aget_state(cfg)).values
                live.visits.update(step["id"] for step in previous.get("trace", []))
            if action == "fork":
                # The only START inputs are the ticket and question. Change
                # both and keep provenance, without copying later votes.
                cfg["metadata"] = {"graph_version": runtime.GRAPH_VERSION,
                                   "fork_thread": req["parent_id"], "fork_checkpoint": checkpoint}
                await graph.aupdate_state(cfg, {"ticket_id": thread, "question": req["question"]},
                                          as_node=START)
                action = "recover"
            try:
                if "debug" in req:
                    if not streaming or not hasattr(runtime, "valid_decision"):
                        raise LabError("Для отладки обновите agent/runtime.py и запустите новый поток.")
                    from flow_debug import DebugError, run_debug
                    try:
                        result = await run_debug(graph, saver, req, runtime, live)
                    except DebugError as exc:
                        raise LabError(str(exc)) from None
                else:
                    result = await runtime._execute(saver, thread, action, req, control=None,
                                                    spec=runtime.SPEC, model=model, live=live,
                                                    directory=directory)
            except ValueError as exc:
                if str(exc) in ("Prompt exceeds output limit", "Invalid or oversized text"):
                    raise LabError("Проверьте текст шага. Требуется от 1 до 65 536 символов.") from None
                if action == "start":
                    raise LabError("Проверьте входные данные и параметры блоков.") from None
                raise LabError("Действие устарело или недоступно. Откройте поток заново.") from None
            final = await graph.aget_state(cfg)
            state = final.values
            if live:
                from agent.state import State
                from flow_debug import read_origin
                from flow_debug_state import inspect_state
                result["scopes"] = inspect_state(state, runtime.SPEC, [], State, live.mask)
                origin = await read_origin(saver, cfg)
                if origin:
                    result["branch"] = origin
            if result["status"] == "exhausted" and state.get("reason") == "iteration_limit":
                result["reason"] = "iteration_limit"  # graph.py with an older runtime.py
            return {
                "thread_id": thread, "question": state.get("question", ""),
                "text": state.get("text", ""), "trace": state.get("trace", []),
                **result,
            }


if __name__ == "__main__":
    os.umask(0o077)
    deepseek = sys.argv[2:] == ["deepseek"]
    streaming = deepseek or sys.argv[2:] == ["lab-live"]
    try:
        with open(os.devnull, "w") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
            result = asyncio.run(asyncio.wait_for(main(deepseek, streaming), timeout=300 if deepseek else 25))
    except LabError as exc:
        result = {"error": str(exc)}
    except SyntaxError as exc:
        name = Path(exc.filename or "").name
        location = f" в agent/{name}, строка {exc.lineno}" if re.fullmatch(r"[a-z_]+\.py", name) else ""
        result = {"error": f"Ошибка синтаксиса Python{location}. Проверьте код проекта."}
    except ImportError:
        result = {"error": "Ошибка импорта Python. Проверьте код проекта и зависимости Lab."}
    except BlockingIOError:
        result = {"error": "Поток занят. Повторите запрос."}
    except InvalidUpdateError as exc:
        # Never reflect arbitrary errors from a user module into the panel.
        if str(exc).startswith("Примените RemoveMessage "):
            result = {"error": "Перенесите RemoveMessage до разветвления или после объединения веток."}
        elif str(exc).startswith("Несколько веток изменили поле State "):
            result = {"error": "Несколько веток записали одно поле State. Выберите редьюсер или оставьте запись в одной ветке."}
        elif str(exc).startswith("State: "):
            reason = str(exc).removeprefix("State: ")
            allowed = {
                "Синхронизируйте STATE_ACCESS в agent/graph.py и agent.json.",
                "Проверьте поля чтения и записи в STATE_ACCESS.",
                "Слишком большой объём входных данных.",
                "В данных для узла есть скрытые поля.",
                "Вход узла должен содержать текст, сообщения или данные JSON.",
                "Заполните выбранные поля до выполнения узла.",
                "Включите чтение нужного поля в настройках узла Python.",
                "Узел Python вернул поле без разрешения на запись.",
            }
            result = {"error": reason if reason in allowed else "Проверьте чтение и запись в разделе «Поля State»."}
        else:
            result = {"error": "Проверьте обновления State, типы полей и редьюсеры в параллельных ветках."}
    except GraphRecursionError:
        result = {"error": "Достигнут предел шагов LangGraph. Проверьте выход из цикла и версию проекта."}
    except (TimeoutError, NodeTimeoutError):
        result = {"error": "Превышено время выполнения. Проверьте состояние потока."}
    except Exception as exc:
        message = "Не удалось выполнить схему. Проверьте код проекта, настройки блоков и окружение Lab."
        if deepseek:
            message = {
                401: "DeepSeek отклонил API-ключ. Проверьте настройки агента.",
                402: "Недостаточно средств на счёте DeepSeek.",
                403: "Доступ к DeepSeek запрещён.",
            }.get(getattr(exc, "status_code", None),
                  "Не удалось выполнить схему. Проверьте код проекта, соединение с DeepSeek и состояние потока.")
        result = {"error": message}
    if streaming:
        if "error" in result:
            emit("error", error=result["error"])
        else:
            emit("result", data=result)
    else:
        print(json.dumps(result, ensure_ascii=False))
