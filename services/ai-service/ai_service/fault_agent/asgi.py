# GENERATED from libs/fault-agent/python/fault_agent/asgi.py -- edit there, then run scripts/sync-fault-agent.sh
"""Pure-ASGI fault middleware: serves /admin/faults and applies HTTP faults
(latency via asyncio.sleep -- never blocks the event loop -- http_error, exception)
inside the request span. Add it with app.add_middleware(FaultAgentMiddleware, agent=...)."""
from __future__ import annotations

import asyncio
import json
import random
from datetime import datetime, timezone
from typing import Any, Dict

from .core import FaultInjectedException, UnitOfWork, applies, enter, is_excluded_path, leave

ADMIN_PATH = "/admin/faults"


def entity_type_from_path(path: str):
    marker = "/entities/"
    i = path.find(marker)
    if i < 0:
        return None
    rest = path[i + len(marker):]
    t = rest.split("/", 1)[0]
    return t or None


async def _send_json(send, status: int, body: Dict[str, Any]) -> None:
    payload = json.dumps(body, default=str).encode()
    await send({"type": "http.response.start", "status": status,
                "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(payload)).encode())]})
    await send({"type": "http.response.body", "body": payload})


async def _read_body(receive) -> bytes:
    chunks = []
    while True:
        msg = await receive()
        if msg["type"] != "http.request":
            break
        chunks.append(msg.get("body", b""))
        if not msg.get("more_body"):
            break
    return b"".join(chunks)


def _delay_seconds(spec) -> float:
    delay = spec.num("delay_ms", 1000)
    jitter = spec.num("jitter_ms", 0)
    if jitter > 0:
        delay += random.uniform(-jitter, jitter)
    return max(0.0, delay) / 1000.0


class FaultAgentMiddleware:
    def __init__(self, app, agent):
        self.app = app
        self.agent = agent

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path") or ""
        if path.rstrip("/") == ADMIN_PATH:
            await self._admin(scope, receive, send)
            return
        self.agent.memory.ensure_ticker()
        if is_excluded_path(path):
            await self.app(scope, receive, send)
            return

        uow = UnitOfWork(path=path, method=scope.get("method"), entity_type=entity_type_from_path(path))
        token = enter(uow)
        try:
            delay = 0.0
            error = exception = None
            for spec in self.agent.registry.active():
                if spec.type == "latency" and applies(spec, uow):
                    delay += _delay_seconds(spec)
                elif spec.type == "http_error" and error is None and applies(spec, uow):
                    error = spec
                elif spec.type == "exception" and exception is None and applies(spec, uow):
                    exception = spec
            if delay > 0:
                await asyncio.sleep(delay)
            if error is not None:
                status = int(error.num("status", 503))
                if status < 400 or status > 599:
                    status = 503
                await _send_json(send, status, {"error": error.text("message", "Service unavailable"),
                                                "status": status, "fault_injected": True})
                return
            if exception is not None:
                raise FaultInjectedException(exception.text("message", f"Injected failure while handling {uow.method} {path}"))
            await self.app(scope, receive, send)
        finally:
            leave(token)

    async def _admin(self, scope, receive, send):
        method = (scope.get("method") or "GET").upper()
        registry = self.agent.registry
        if method == "GET":
            exp = registry.lease_expires_at()
            await _send_json(send, 200, {
                "service": registry.service_name,
                "capabilities": registry.capabilities(),
                "lease_expires_at": datetime.fromtimestamp(exp, timezone.utc).isoformat() if exp else None,
                "faults": [s.to_dict() for s in registry.active()],
                "memory_leak_retained_mb": self.agent.memory.retained_mb,
            })
        elif method == "PUT":
            try:
                body = json.loads(await _read_body(receive) or b"{}")
            except ValueError:
                await _send_json(send, 400, {"error": "invalid JSON"})
                return
            result = registry.replace(body.get("lease_seconds"), body.get("faults") or [])
            self.agent.memory.sync()
            self.agent.memory.ensure_ticker()
            await _send_json(send, 200, result)
        elif method == "DELETE":
            registry.clear()
            self.agent.memory.sync()
            await _send_json(send, 200, {"status": "cleared"})
        else:
            await _send_json(send, 405, {"error": "method not allowed"})
