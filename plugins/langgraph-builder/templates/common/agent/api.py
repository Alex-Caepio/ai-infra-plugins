"""Authenticated queue submissions and status reads. Only workers run the graph."""
import json
import os
import re
from secrets import compare_digest
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Path, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .queue import Conflict, NotFound, connect, status, submit
from .runtime import TEMPLATE

ID = r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$"
Thread = Annotated[str, Path(pattern=ID)]
Bearer = Annotated[HTTPAuthorizationCredentials | None, Depends(HTTPBearer(auto_error=False))]


class Event(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    event_id: str = Field(pattern=ID)


class Start(Event):
    question: str = Field(min_length=1, max_length=32768)

    @field_validator("question")
    @classmethod
    def valid_question(cls, value):
        if not value.strip() or "\x00" in value:
            raise ValueError("Invalid question")
        return value


class Resume(Event):
    interrupt_id: str = Field(pattern=ID)
    # A branch can review the initial question before any draft is written.
    revision: int = Field(ge=0 if TEMPLATE == "flow" else 1, le=2**31 - 1)
    decision: Literal["approve", "reject"]


class FlowResume(Resume):
    decision: Literal["approve", "reject", "revise"]
    edited_text: str | None = Field(default=None, min_length=1, max_length=65536)
    comment: str | None = Field(default=None, min_length=1, max_length=2000)

    @field_validator("edited_text", "comment")
    @classmethod
    def valid_text(cls, value):
        if value is None or not value.strip() or "\x00" in value:
            raise ValueError("Invalid review text")
        return value

    @model_validator(mode="after")
    def valid_fields(self):
        if (self.decision == "revise") != (self.comment is not None):
            raise ValueError("Only a revision request requires a comment")
        if self.decision == "reject" and self.edited_text is not None:
            raise ValueError("A rejection cannot include edits")
        return self


ReviewEvent = FlowResume if TEMPLATE == "flow" else Resume


def _keys():
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError
        return result

    try:
        keys = json.loads(os.getenv("AGENT_API_KEYS", ""), object_pairs_hook=unique)
        if not isinstance(keys, dict) or not keys:
            raise ValueError
        for owner, token in keys.items():
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", owner):
                raise ValueError
            if not isinstance(token, str) or not re.fullmatch(r"[!-~]{32,}", token):
                raise ValueError
        if len(set(keys.values())) != len(keys):
            raise ValueError
        return keys
    except (ValueError, RecursionError):
        raise ValueError("Set AGENT_API_KEYS to a JSON object of owners and unique tokens") from None


def create_app():
    keys = _keys()
    app = FastAPI(title="__AGENT_NAME__")

    async def authenticate(request: Request, bearer: Bearer):
        owner = None
        single = len(request.headers.getlist("authorization")) == 1
        if single and bearer and bearer.credentials.isascii():
            for name, secret in keys.items():
                if compare_digest(bearer.credentials, secret):
                    owner = name
        if owner is None:
            raise HTTPException(401, "Unauthorized", headers={"WWW-Authenticate": "Bearer"})
        return owner

    Owner = Annotated[str, Depends(authenticate)]

    @app.exception_handler(RequestValidationError)
    async def invalid_input(request, exc):
        # Default validation responses can echo the original question or extra fields.
        return JSONResponse({"detail": "Invalid request"}, status_code=422)

    async def dispatch(owner, thread_id, action=None, event=None):
        try:
            async with connect() as db:
                if event is None:
                    return await status(db, owner, thread_id)
                payload = event.model_dump(exclude={"event_id"}, exclude_none=True)
                return await submit(db, owner, thread_id, event.event_id, action, payload)
        except NotFound:
            raise HTTPException(404, "Thread not found") from None
        except Conflict:
            raise HTTPException(409, "Event conflicts with the thread state") from None
        except Exception:
            raise HTTPException(503, "Queue unavailable") from None

    @app.post("/threads/{thread_id}/start", status_code=202)
    async def start(thread_id: Thread, event: Start, owner: Owner):
        return await dispatch(owner, thread_id, "start", event)

    @app.post("/threads/{thread_id}/resume", status_code=202)
    async def resume(thread_id: Thread, event: ReviewEvent, owner: Owner):
        return await dispatch(owner, thread_id, "resume", event)

    @app.post("/threads/{thread_id}/recover", status_code=202)
    async def recover(thread_id: Thread, event: Event, owner: Owner):
        return await dispatch(owner, thread_id, "recover", event)

    @app.get("/threads/{thread_id}")
    async def read(thread_id: Thread, owner: Owner):
        return await dispatch(owner, thread_id)

    return app
