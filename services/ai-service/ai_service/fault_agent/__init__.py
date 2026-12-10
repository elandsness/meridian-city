# GENERATED from libs/fault-agent/python/fault_agent/__init__.py -- edit there, then run scripts/sync-fault-agent.sh
"""Uniform fault agent for Python (FastAPI/Starlette) services -- see libs/fault-agent.

    from .fault_agent import agent
    agent.install(app, service_name="ai-service", database=True, extra_capabilities=["llm_latency"])

    async with agent.db_acquire(pool) as conn: ...     # DB faults on real calls
    await agent.llm_delay()                               # llm_latency, inside the LLM span

API (cluster-internal, not routed by api-gateway):
    PUT /admin/faults {lease_seconds, faults[]}  replace the whole desired set
    GET /admin/faults                            service, capabilities, lease, live faults
    DELETE /admin/faults                         clear now
"""
from __future__ import annotations

import asyncio
import os
from typing import Iterable, Optional

from .asgi import FaultAgentMiddleware
from .core import FaultInjectedException, FaultRegistry, FaultSpec, UnitOfWork, applies, current, enter, leave
from .db import make_acquire
from .memory import MemoryLeak


class FaultAgent:
    def __init__(self):
        self.registry = FaultRegistry(os.getenv("FAULT_AGENT_SERVICE_NAME") or os.getenv("OTEL_SERVICE_NAME") or "unknown-service")
        self.memory = MemoryLeak(self.registry)
        self.db_acquire = make_acquire(self.registry)

    def install(self, app, service_name: Optional[str] = None, database: bool = False,
                extra_capabilities: Iterable[str] = ()) -> None:
        if service_name and not (os.getenv("FAULT_AGENT_SERVICE_NAME") or os.getenv("OTEL_SERVICE_NAME")):
            self.registry.service_name = service_name
        self.registry.database = database
        self.registry.extra_capabilities = list(extra_capabilities)
        app.add_middleware(FaultAgentMiddleware, agent=self)

    async def llm_delay(self) -> None:
        """llm_latency: sleep params.delay_ms (default 10000) before the LLM call."""
        total = 0.0
        uow = current()
        for spec in self.registry.active("llm_latency"):
            if applies(spec, uow):
                total += max(0.0, spec.num("delay_ms", 10000)) / 1000.0
        if total > 0:
            await asyncio.sleep(total)


agent = FaultAgent()

__all__ = ["agent", "FaultAgent", "FaultAgentMiddleware", "FaultInjectedException", "FaultRegistry", "FaultSpec",
           "UnitOfWork", "applies", "current", "enter", "leave"]
