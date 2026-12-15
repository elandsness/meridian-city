"""
FastAPI route definitions for ai-service.

Endpoints:
  GET  /health                          — liveness check
  GET  /api/v1/status                   — runtime status + fault state
  POST /api/v1/chat                     — citizen chatbot message → LLM response
  GET  /api/v1/chat/history/{session_id}— conversation history for a session
  DELETE /api/v1/chat/history/{session_id} — clear a session's history
  PUT|GET|DELETE /admin/faults         — uniform fault agent (served by the
                                          fault_agent middleware, not a route here)
"""
from __future__ import annotations

import os
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .db import record_chat
from .fault_agent import agent as fault_agent

app = FastAPI(title="Meridian City AI Service", version="1.0.0")

# Uniform fault agent (libs/fault-agent): /admin/faults + HTTP/DB/LLM faults.
# Added at import time -- middleware can't be added once the app has started.
fault_agent.install(app, service_name="ai-service", database=True, extra_capabilities=["llm_latency"])

# Phase 2 (FR-3): request industry context (X-Meridian-Industry -> contextvar),
# so chat handlers and outbound calls can scope per industry. Added at import
# time -- middleware can't be added once the app has started.
from .industry_context import industry_middleware as _industry_middleware
app.middleware("http")(_industry_middleware)
from .industry_configs import init as _init_industry_configs
_init_industry_configs(feed_url=os.getenv("DEMO_CONTROL_URL"))

# Injected by main.py after startup
_chat_service = None


def set_chat_service(svc) -> None:
    global _chat_service
    _chat_service = svc


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

class ChatRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=2000)
    session_id: str = Field(default="default", max_length=128)
    # Optional: if provided, used to fetch context from citizen-service
    request_id: Optional[str] = Field(default=None, pattern=r"^req-\d+$")


class ChatResponse(BaseModel):
    response: str
    model: str
    input_tokens: int
    output_tokens: int
    provider: str


class HistoryMessage(BaseModel):
    role: str
    content: str


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------

@app.get("/health")
async def health():
    return {
        "status": "ok",
        "service": "ai-service",
        "provider": os.getenv("LLM_PROVIDER", "openai"),
        "model": os.getenv("LLM_MODEL", "gpt-4o"),
    }


@app.get("/api/v1/status")
async def status():
    active_sessions = _chat_service.active_session_count() if _chat_service else 0
    return {
        "service": "ai-service",
        "provider": os.getenv("LLM_PROVIDER", "openai"),
        "model": os.getenv("LLM_MODEL", "gpt-4o"),
        "active_sessions": active_sessions,
        "faults": [f.to_dict() for f in fault_agent.registry.active()],
    }


@app.post("/api/v1/chat", response_model=ChatResponse)
async def chat(request: ChatRequest):
    if _chat_service is None:
        raise HTTPException(status_code=503, detail="chat service not initialised")

    try:
        result = await _chat_service.chat(
            message=request.message,
            session_id=request.session_id,
            request_id=request.request_id,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail="LLM request failed") from exc

    # Best-effort: persist the chat so analytics can count "AI chats today".
    # Never raises — chat succeeds even if the DB write fails.
    await record_chat(
        session_id=request.session_id,
        model=result.model,
        input_tokens=result.input_tokens,
        output_tokens=result.output_tokens,
    )

    return ChatResponse(
        response=result.content,
        model=result.model,
        input_tokens=result.input_tokens,
        output_tokens=result.output_tokens,
        provider=result.gen_ai_system,
    )


@app.get("/api/v1/chat/history/{session_id}", response_model=List[HistoryMessage])
async def get_history(session_id: str):
    if _chat_service is None:
        raise HTTPException(status_code=503, detail="chat service not initialised")
    return _chat_service.get_history(session_id)


@app.delete("/api/v1/chat/history/{session_id}", status_code=204)
async def clear_history(session_id: str):
    if _chat_service is None:
        raise HTTPException(status_code=503, detail="chat service not initialised")
    _chat_service.clear_session(session_id)
