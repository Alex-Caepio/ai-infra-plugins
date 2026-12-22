"""Local OTLP development adapter, loaded as sitecustomize before the app."""
import atexit
import contextvars
import json
import os
import queue
import re
import secrets
import time
import threading
import traceback
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

ENDPOINT = os.environ.get("GRAPH_MAP_OTLP_ENDPOINT")
TOKEN = os.environ.get("GRAPH_MAP_OTLP_TOKEN")
ROOT = os.environ.get("GRAPH_MAP_PROJECT_ROOT", os.getcwd())
SERVICE = os.environ.get("OTEL_SERVICE_NAME", "python")
ORIGINS = set(json.loads(os.environ.get("GRAPH_MAP_TRACE_ORIGINS", "[]")))
CURRENT = contextvars.ContextVar("graph_map_span", default=None)
PENDING = queue.Queue(maxsize=256)


def attr(key, value):
    return {"key": key, "value": {"intValue": str(value)} if isinstance(value, int) else {"stringValue": str(value)}}


def parent(value):
    match = re.fullmatch(r"00-([a-f0-9]{32})-([a-f0-9]{16})-[a-f0-9]{2}", value or "", re.I)
    return (match.group(1).lower(), match.group(2).lower()) if match else None


def location():
    for frame in reversed(traceback.extract_stack(limit=20)[:-2]):
        relative = os.path.relpath(frame.filename, ROOT)
        if not relative.startswith("..") and "site-packages" not in relative and relative.endswith(".py"):
            return {"code.file.path": relative, "code.line.number": frame.lineno}
    return {}


def begin(name, kind, attributes, ancestor=None):
    ancestor = ancestor or CURRENT.get()
    return {"traceId": ancestor[0] if ancestor else secrets.token_hex(16),
            "spanId": secrets.token_hex(8), "parentSpanId": ancestor[1] if ancestor else "",
            "name": name, "kind": kind, "startTimeUnixNano": str(time.time_ns()),
            "attributes": attributes, "clock": time.monotonic_ns()}


def context(span):
    return (span["traceId"], span["spanId"])


def end(span, attributes=None, failed=False):
    if "clock" not in span:
        return
    span["endTimeUnixNano"] = str(int(span["startTimeUnixNano"]) + time.monotonic_ns() - span.pop("clock"))
    span["attributes"].update(attributes or {})
    failed = failed or span["attributes"].get("http.response.status_code", 0) >= 500
    span["attributes"] = [attr(k, v) for k, v in span["attributes"].items()]
    span["status"] = {"code": 2 if failed else 1}
    try:
        PENDING.put_nowait(span)
    except queue.Full:
        pass


def export_worker():
    while True:
        span = PENDING.get()
        try:
            data = {"resourceSpans": [{"resource": {"attributes": [attr("service.name", SERVICE), attr("telemetry.sdk.language", "python")]},
                     "scopeSpans": [{"scope": {"name": "graph-map.local-python"}, "spans": [span]}]}]}
            with urlopen(Request(ENDPOINT, json.dumps(data).encode(), {"Content-Type": "application/json",
                         "x-graph-map-token": TOKEN}), timeout=1) as response:
                response.read()
        except Exception:
            pass
        finally:
            PENDING.task_done()


def flush():
    # Give a short-lived CLI process a bounded chance to finish its telemetry.
    deadline = time.monotonic() + 1
    while PENDING.unfinished_tasks and time.monotonic() < deadline:
        time.sleep(0.01)


def http_attrs(method, path):
    route = (path or "/").split("?")[0].split("#")[0][:180]
    return method + " " + route, {"http.request.method": method, "http.route": route}


def instrument_http():
    from http.server import BaseHTTPRequestHandler
    parse, handle, respond = BaseHTTPRequestHandler.parse_request, BaseHTTPRequestHandler.handle_one_request, BaseHTTPRequestHandler.send_response

    def parse_request(self):
        success = parse(self)
        if success:
            name, attrs = http_attrs(self.command, self.path)
            self._graph_map_span = begin(name, 2, attrs, parent(self.headers.get("traceparent")))
            CURRENT.set(context(self._graph_map_span))
        return success

    def handle_one_request(self):
        reset = CURRENT.set(None)
        self._graph_map_span = None
        try:
            return handle(self)
        finally:
            if self._graph_map_span:
                end(self._graph_map_span)
            CURRENT.reset(reset)

    def send_response(self, code, message=None):
        if getattr(self, "_graph_map_span", None):
            self._graph_map_span["attributes"]["http.response.status_code"] = code
        return respond(self, code, message)

    BaseHTTPRequestHandler.parse_request = parse_request
    BaseHTTPRequestHandler.handle_one_request = handle_one_request
    BaseHTTPRequestHandler.send_response = send_response


def instrument_wsgi(cls, name):
    original = getattr(cls, name)

    def wrapped(self, environ, start_response):
        operation, attrs = http_attrs(environ.get("REQUEST_METHOD", "HTTP"), environ.get("PATH_INFO", "/"))
        span = begin(operation, 2, attrs, CURRENT.get() or parent(environ.get("HTTP_TRACEPARENT")))
        reset = CURRENT.set(context(span))

        def respond(status, headers, exc_info=None):
            span["attributes"]["http.response.status_code"] = int(status.split()[0])
            return start_response(status, headers, exc_info)

        try:
            iterable = original(self, environ, respond)
        except BaseException:
            end(span, failed=True)
            raise
        finally:
            CURRENT.reset(reset)

        def result():
            token = CURRENT.set(context(span))
            try:
                yield from iterable
            finally:
                try:
                    if hasattr(iterable, "close"):
                        iterable.close()
                finally:
                    end(span)
                    CURRENT.reset(token)

        return result()

    setattr(cls, name, wrapped)


def instrument_asgi(cls):
    original = cls.__call__

    async def wrapped(self, scope, receive, send):
        if scope.get("type") != "http":
            return await original(self, scope, receive, send)
        headers = dict(scope.get("headers", []))
        name, attrs = http_attrs(scope.get("method", "HTTP"), scope.get("path", "/"))
        span = begin(name, 2, attrs, CURRENT.get() or parent(headers.get(b"traceparent", b"").decode("ascii", "ignore")))
        reset = CURRENT.set(context(span))

        async def respond(message):
            if message.get("type") == "http.response.start":
                span["attributes"]["http.response.status_code"] = message["status"]
            return await send(message)

        try:
            return await original(self, scope, receive, respond)
        except BaseException:
            end(span, failed=True)
            raise
        finally:
            end(span)
            CURRENT.reset(reset)

    cls.__call__ = wrapped


def outbound(method, url):
    parsed = urlsplit(url)
    span = begin(method + " " + (parsed.path or "/")[:180], 3, {"http.request.method": method, **location()})
    origin = parsed.scheme + "://" + parsed.netloc
    header = "00-" + span["traceId"] + "-" + span["spanId"] + "-01" if origin in ORIGINS else None
    return span, header


def instrument_clients():
    import urllib.request
    original = urllib.request.urlopen

    def open_url(url, data=None, *args, **kwargs):
        address = url.full_url if isinstance(url, Request) else url
        if not isinstance(address, str) or address == ENDPOINT:
            return original(url, data, *args, **kwargs)
        operation = url.get_method() if isinstance(url, Request) else "POST" if data is not None else "GET"
        span, header = outbound(operation, address)
        if header:
            if not isinstance(url, Request):
                url = Request(url, data=data)
            if not url.has_header("Traceparent"):
                url.add_header("traceparent", header)
        try:
            response = original(url, data, *args, **kwargs)
            end(span, {"http.response.status_code": response.getcode() or 0})
            return response
        except BaseException:
            end(span, failed=True)
            raise

    urllib.request.urlopen = open_url
    try:
        import requests
        request = requests.Session.request

        def send(self, method, url, **kwargs):
            span, header = outbound(method.upper(), url)
            if header:
                headers = dict(kwargs.get("headers") or {})
                if not any(key.lower() == "traceparent" for key in headers):
                    headers["traceparent"] = header
                kwargs["headers"] = headers
            try:
                response = request(self, method, url, **kwargs)
                end(span, {"http.response.status_code": response.status_code})
                return response
            except BaseException:
                end(span, failed=True)
                raise

        requests.Session.request = send
    except Exception:
        pass


def instrument_sqlite():
    import sqlite3
    original = sqlite3.connect

    def measure(call, query, args, kwargs):
        operation = re.match(r"([a-z]+)", str(query).lstrip(), re.I)
        verb = operation.group(1).upper() if operation else "EXECUTE"
        span = begin("SQL " + verb, 3, {"db.system.name": "sqlite", "db.operation.name": verb, **location()})
        try:
            return call(query, *args, **kwargs)
        except BaseException:
            end(span, failed=True)
            raise
        finally:
            end(span)

    class Cursor(sqlite3.Cursor):
        def execute(self, query, *args, **kwargs):
            return measure(super().execute, query, args, kwargs)

        def executemany(self, query, *args, **kwargs):
            return measure(super().executemany, query, args, kwargs)

        def executescript(self, query, *args, **kwargs):
            return measure(super().executescript, query, args, kwargs)

    class Connection(sqlite3.Connection):
        def cursor(self, *args, **kwargs):
            if not args:
                kwargs.setdefault("factory", Cursor)
            return super().cursor(*args, **kwargs)

        def execute(self, query, *args, **kwargs):
            return measure(super().execute, query, args, kwargs)

        def executemany(self, query, *args, **kwargs):
            return measure(super().executemany, query, args, kwargs)

        def executescript(self, query, *args, **kwargs):
            return measure(super().executescript, query, args, kwargs)

    def connect(*args, **kwargs):
        if len(args) < 6:
            kwargs.setdefault("factory", Connection)
        return original(*args, **kwargs)

    sqlite3.connect = connect


if ENDPOINT and TOKEN:
    threading.Thread(target=export_worker, daemon=True).start()
    atexit.register(flush)
    instrument_http()
    instrument_sqlite()
    instrument_clients()
    try:
        from flask import Flask
        instrument_wsgi(Flask, "wsgi_app")
    except Exception:
        pass
    try:
        from starlette.applications import Starlette
        instrument_asgi(Starlette)
    except Exception:
        pass
    try:
        from django.core.handlers.wsgi import WSGIHandler
        instrument_wsgi(WSGIHandler, "__call__")
    except Exception:
        pass
