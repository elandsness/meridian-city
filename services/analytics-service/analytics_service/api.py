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

# FR-5.3: KPI snapshots are per industry. The background loop computes one per
# loaded industry (inside industry_context, so every query is scoped) and the
# routes serve the request's industry. Replaced wholesale on each sweep, so an
# industry that is removed drops out of the cache on the next sweep.
_snapshot_cache: dict[str, dict] = {}

def replace_snapshot_cache(snapshots: dict[str, dict]) -> None:
    global _snapshot_cache
    _snapshot_cache = dict(snapshots)

def get_snapshot_cache(industry_id: Optional[str]) -> Optional[dict]:
    return _snapshot_cache.get(industry_id) if industry_id else None

def default_industry() -> Optional[str]:
    """The feed's default industry, else the first loaded one (file seed)."""
    from .industry_configs import active_industries, snapshot
    snap = snapshot()
    active = active_industries()
    default_id = getattr(snap, "default_industry_id", None) if snap is not None else None
    if default_id and default_id in active:
        return default_id
    return active[0] if active else None

def request_industry() -> Optional[str]:
    """The industry a request is for: its header, else the default (FR-3.2)."""
    from .industry_context import current_industry
    return current_industry() or default_industry()

async def kpis_for(industry_id: Optional[str]) -> dict:
    """Cached KPIs for one industry, computed scoped to it on a cache miss."""
    from .industry_context import industry_context
    from .kpis import compute_kpis
    cached = get_snapshot_cache(industry_id)
    if cached is not None:
        return cached
    with industry_context(industry_id):
        return await compute_kpis()

@app.get("/health")
async def health():
    return {
        "status": "ok",
        "service": "analytics-service",
    }

@app.get("/api/v1/kpis")
async def get_kpis():
    return await kpis_for(request_industry())

@app.get("/api/v1/kpis/history")
async def get_kpis_history(hours: int = 24):
    from .db import load_kpi_history
    if hours < 1 or hours > 168:
        raise HTTPException(status_code=400, detail="hours must be between 1 and 168")
    rows = await load_kpi_history(hours, request_industry())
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
    # The scraper sends no industry header: expose every loaded industry,
    # one labelled series each (FR-3 metrics dimension).
    from .industry_configs import active_industries
    from .prometheus import render_by_industry
    by_industry = {ind: await kpis_for(ind) for ind in active_industries()}
    return Response(content=render_by_industry(by_industry), media_type="text/plain; version=0.0.4")
