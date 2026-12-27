"""Browser fixture. Stop the SDK mid-response until the UI sees the first token."""
import asyncio
from pathlib import Path
import runpy
import sys
from unittest.mock import patch

import httpx2

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/langgraph-builder/tests"))
from test_flow_live import respond

flag = Path(sys.argv[1])
sys.argv = sys.argv[2:]
assert sys.argv[0] == "runner.py" and sys.argv[2:] == ["deepseek"]


class Delayed(httpx2.AsyncByteStream):
    def __init__(self, chunks):
        self.chunks = chunks

    async def __aiter__(self):
        for chunk in self.chunks:
            yield chunk + b"\n\n"
            if b"\\u041e\\u0442" in chunk:  # "От" in the initial response delta.
                while not flag.exists():
                    await asyncio.sleep(.025)


async def stream(self, request):
    response = respond(request)
    parts = response.content.strip().split(b"\n\n")
    return httpx2.Response(response.status_code, headers={"content-type": response.headers["content-type"]},
                           stream=Delayed(parts))


with (patch("socket.socket.connect", side_effect=AssertionError("Unexpected network access")),
      patch.object(httpx2.AsyncHTTPTransport, "handle_async_request", stream)):
    runpy.run_path("runner.py", run_name="__main__")
