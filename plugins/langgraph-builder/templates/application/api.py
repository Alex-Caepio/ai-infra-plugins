"""Optional local HTTP interface. Run on loopback for local development."""
import asyncio

from fastapi import FastAPI
from pydantic import BaseModel, Field

from .runner import run

app = FastAPI(title="Generated Python application")


class Request(BaseModel):
    question: str = Field(min_length=1, max_length=10000, pattern=r"\S")


@app.get("/health")
async def health():
    return {"status": "ok"}


@app.post("/invoke")
async def invoke(request: Request):
    return await asyncio.to_thread(run, request.question)
