"""
FastAPI route definitions for analytics-service.
"""
from __future__ import annotations
import os
from typing import List, Optional
from fastapi import FastAPI, HTTPException, Response
from fastapi.responses import PlainTextResponse

from .faults import fault_agent, FaultRequest

app = FastAPI(title="Meridian City Analytics Service", version="1.0.0")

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

@app.get("/admin/faults")
async def get_faults():
    return {
        "service": "analytics-service",
        "capabilities": fault_agent.get_capabilities(),
        "lease_expires_at": fault_agent.lease_expires_at,
        "faults": list(fault_agent.active_faults.values()),
    }

@app.put("/admin/faults")
async def update_faults(request: FaultRequest):
    applied = []
    rejected = []
    for f in request.faults:
        if f.type not in fault_agent.get_capabilities():
            rejected.append({"id": f.id, "reason": f"Unsupported type: {f.type}"})
            continue
        applied.append(f.id)
    fault_agent.update_faults(request.lease_seconds, request.faults)
    return {"applied": applied, "rejected": rejected}

@app.delete("/admin/faults", status_code=204)
async def clear_faults():
    fault_agent.clear_faults()
    return Response(status_code=204)
