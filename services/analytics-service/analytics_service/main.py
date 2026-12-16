"""
Entry point for analytics-service.

Startup sequence:
  1. Configure JSON-structured logging
  2. Initialise PostgreSQL connection pool
  3. Create analytics schema + tables (idempotent)
  4. Start background KPI snapshot task (every SNAPSHOT_INTERVAL_SECONDS)

Shutdown:
  1. Cancel background task
  2. Close DB pool

Fault injection: the uniform fault agent (fault_agent/, synced from libs/fault-agent)
is installed on the app in api.py and driven by demo-control-api via /admin/faults.
"""
from __future__ import annotations

import asyncio
import logging
import os
import sys

import uvicorn
from pythonjsonlogger import jsonlogger

from .api import app, replace_snapshot_cache
from .db import close as close_db, init_db
from .industry_configs import active_industries
from .industry_context import IndustryLogFilter, industry_context
from .kpis import compute_kpis
from .otel import init_otel

logger = logging.getLogger(__name__)

SNAPSHOT_INTERVAL_SECONDS = int(os.getenv("SNAPSHOT_INTERVAL_SECONDS", "300"))  # 5 min


# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

def configure_logging() -> None:
    log_level = os.getenv("LOG_LEVEL", "INFO").upper()
    formatter = jsonlogger.JsonFormatter(
        fmt="%(asctime)s %(levelname)s %(name)s %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    )
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(formatter)
    # R2: log lines emitted while an industry is in context carry meridian.industry.
    handler.addFilter(IndustryLogFilter())

    root = logging.getLogger()
    root.setLevel(log_level)
    root.handlers.clear()
    root.addHandler(handler)


# Configure logging + OpenTelemetry at import time — BEFORE uvicorn serves the app.
# FastAPIInstrumentor must add its middleware before the ASGI app starts; doing it in
# the startup hook is too late ("Cannot add middleware after an application has started"),
# which silently dropped all HTTP server spans.
configure_logging()
try:
    init_otel(app)
except Exception as exc:
    logger.warning("OTel init failed — tracing disabled: %s", exc)


# ---------------------------------------------------------------------------
# Background KPI snapshot task
# ---------------------------------------------------------------------------

_snapshot_task: asyncio.Task | None = None


async def snapshot_all_industries(persist: bool = True) -> dict[str, dict]:
    """One KPI snapshot per loaded industry, each computed inside its own
    industry context so every query is scoped (FR-5.3). Replaces the cache
    wholesale, so removed industries drop out. Per-industry failures are
    non-fatal and leave that industry to be computed on demand."""
    from .db import save_kpi_snapshot
    snapshots: dict[str, dict] = {}
    for industry_id in active_industries():
        try:
            with industry_context(industry_id):
                snapshot = await compute_kpis()
                if persist:
                    await save_kpi_snapshot(snapshot, industry_id)
                logger.debug("kpi snapshot stored", extra=snapshot)
            snapshots[industry_id] = snapshot
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("kpi snapshot failed for %s (non-fatal): %s", industry_id, exc)
    replace_snapshot_cache(snapshots)
    return snapshots


async def _snapshot_loop() -> None:
    """Compute and cache per-industry KPIs every SNAPSHOT_INTERVAL_SECONDS. Non-fatal."""
    while True:
        try:
            await snapshot_all_industries()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("kpi snapshot sweep failed (non-fatal): %s", exc)

        await asyncio.sleep(SNAPSHOT_INTERVAL_SECONDS)


# ---------------------------------------------------------------------------
# FastAPI lifecycle hooks
# ---------------------------------------------------------------------------

@app.on_event("startup")
async def startup() -> None:
    global _snapshot_task

    # DB pool + schema
    try:
        await init_db()
        logger.info("DB initialised")
    except Exception as exc:
        logger.warning("DB init failed (non-fatal, retrying on first request): %s", exc)

    # Initial snapshot (synchronous, so /kpis is ready immediately)
    # (not persisted -- the loop's first pass stores it)
    try:
        await snapshot_all_industries(persist=False)
    except Exception as exc:
        logger.warning("initial KPI snapshot failed: %s", exc)

    # Background snapshot loop
    _snapshot_task = asyncio.create_task(_snapshot_loop())

    logger.info("analytics-service started")


@app.on_event("shutdown")
async def shutdown() -> None:
    logger.info("analytics-service shutting down")
    # FaultAgent is lease-based and clears automatically
    if _snapshot_task is not None:
        _snapshot_task.cancel()
        try:
            await _snapshot_task
        except asyncio.CancelledError:
            pass
    await close_db()
    logger.info("shutdown complete")


# ---------------------------------------------------------------------------
# Standalone entrypoint
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    port = int(os.getenv("PORT", "8084"))
    # Pass the app object (not "module:app") so uvicorn does not re-import this
    # module — the `python -m ...` entrypoint + an import string would load main
    # twice and register the startup hook (DB init, Kafka consumer) twice.
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=port,
        log_config=None,
    )
