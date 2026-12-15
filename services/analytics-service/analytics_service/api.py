"""
FastAPI route definitions for analytics-service.
"""
from __future__ import annotations
import os
from typing import List, Optional
from fastapi import FastAPI, HTTPException, Response
from fastapi.responses import PlainTextResponse

from .fault_agent import agent as fault_agent

app = FastAPI(title="Meridian City Analytics Service", version="1.0.0")

# Uniform fault agent (libs/fault-agent): /admin/faults + HTTP/DB/memory faults.
# Added at import time -- middleware can't be added once the app has started.
fault_agent.install(app, service_name="analytics-service", database=True)

# Phase 2 (FR-4.3/FR-3): per-industry config over the demo-config feed + request
# industry context (X-Meridian-Industry). Added at import time -- middleware
# can't be added once the app has started.
from .industry_configs import init as _init_industry_configs
from .industry_context import industry_middleware as _industry_middleware
_init_industry_configs(feed_url=os.getenv("DEMO_CONTROL_URL"), file_path=os.getenv("INDUSTRY_CONFIG_PATH"))
app.middleware("http")(_industry_middleware)

_snapshot_cache: Optional[dict] = None

def set_snapshot_cache(snapshot: dict) -> None:
    global _snapshot_cache
    _snapshot_cache = snapshot

def get_snapshot_cache() -> Optional[dict]:
    return _snapshot_cache

@app.get("/health")
async def health():
    return {
        "status": "ok",
        "service": "analytics-service",
    }

@app.get("/api/v1/kpis")
async def get_kpis():
    from .kpis import compute_kpis
    cached = get_snapshot_cache()
    if cached is not None:
        return cached
    return await compute_kpis()

@app.get("/api/v1/kpis/history")
async def get_kpis_history(hours: int = 24):
    from .db import load_kpi_history
    if hours < 1 or hours > 168:
        raise HTTPException(status_code=400, detail="hours must be between 1 and 168")
    rows = await load_kpi_history(hours)
    return {"snapshots": rows, "count": len(rows)}

@app.get("/api/v1/funnels/{funnel_name}")
async def get_funnel(funnel_name: str):
    from .funnels import get_funnel as _get_funnel
    stages = await _get_funnel(funnel_name)
    if not stages:
        raise HTTPException(
            status_code=404,
            detail=f"Funnel '{funnel_name}' not found or not defined in current industry config."
        )
    return {"funnel": funnel_name, "stages": stages}

@app.get("/metrics", response_class=PlainTextResponse)
async def prometheus_metrics():
    from .kpis import compute_kpis
    from .prometheus import render
    kpis = get_snapshot_cache() or await compute_kpis()
    return Response(content=render(kpis), media_type="text/plain", version="0.0.4")
