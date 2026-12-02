# GENERATED from libs/fault-agent/python/tests/test_fault_agent.py -- edit there, then run scripts/sync-fault-agent.sh
"""Canonical fault-agent tests -- synced into every Python service next to the agent.

Stdlib only (no pytest plugins, no HTTP client): the ASGI middleware is driven directly.
"""
import asyncio
import json
import os
import sys
import time

# The agent lives at <service>/<package>/fault_agent; import it as a top-level package.
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
for _name in sorted(os.listdir(_ROOT)):
    if os.path.isdir(os.path.join(_ROOT, _name, "fault_agent")):
        sys.path.insert(0, os.path.join(_ROOT, _name))
        break
else:  # running from libs/fault-agent/python
    sys.path.insert(0, _ROOT)

import fault_agent  # noqa: E402
from fault_agent.asgi import FaultAgentMiddleware  # noqa: E402
from fault_agent.core import FaultInjectedException, FaultRegistry, FaultSpec, UnitOfWork, applies, glob_matches  # noqa: E402
from fault_agent.memory import MemoryLeak  # noqa: E402


def spec(id, type, rate=1.0, match=None, params=None):
    return {"id": id, "failure_id": "f", "type": type, "rate": rate, "match": match or {}, "params": params or {}}


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


# ---------------------------------------------------------------- matching

def test_globs_are_anchored_and_segment_aware():
    assert glob_matches("/api/v1/bills/**", "/api/v1/bills")
    assert glob_matches("/api/v1/bills/**", "/api/v1/bills/1/pay")
    assert not glob_matches("/api/v1/bills/**", "/api/v1/billsx")
    assert glob_matches("/api/v1/*", "/api/v1/x")
    assert not glob_matches("/api/v1/*", "/api/v1/x/y")
    assert not glob_matches("/api/v1/*", "/zz/api/v1/x")
    assert not glob_matches("/api.v1", "/apixv1")
    assert glob_matches(None, "/x")


def test_matching_route_method_entity_and_background():
    req = UnitOfWork(path="/api/v1/chat", method="POST")
    assert applies(FaultSpec.from_dict(spec("a", "latency", match={"route": "/api/**", "method": "post"})), req)
    assert not applies(FaultSpec.from_dict(spec("b", "latency", match={"method": "GET"})), req)
    bg = UnitOfWork()
    assert not applies(FaultSpec.from_dict(spec("c", "db_error", match={"route": "/**"})), bg)
    assert applies(FaultSpec.from_dict(spec("d", "db_error")), bg)
    assert applies(FaultSpec.from_dict(spec("e", "db_error", match={"entity_type": "bill"})), UnitOfWork(entity_type="bill"))
    assert not applies(FaultSpec.from_dict(spec("f", "latency", rate=0)), None)


def test_rate_is_rolled_once_per_unit_of_work():
    half = FaultSpec.from_dict(spec("half", "db_error", rate=0.5))
    hits = 0
    for _ in range(2000):
        uow = UnitOfWork()
        first = applies(half, uow)
        assert all(applies(half, uow) == first for _ in range(5))
        hits += first
    assert 850 < hits < 1150


# ---------------------------------------------------------------- registry

def test_registry_replace_rejects_unsupported_and_expires_with_lease():
    clock = Clock()
    r = FaultRegistry("svc", clock=clock)
    res = r.replace(60, [spec("ok", "latency"), spec("nope", "iot_anomaly"), spec("db", "db_error")])
    assert res["applied"] == ["ok"]
    assert {x["id"] for x in res["rejected"]} == {"nope", "db"}, "db types need database=True"
    r.database = True
    r.extra_capabilities = ["llm_latency"]
    assert {"db_error", "db_unavailable", "memory_leak", "llm_latency"} <= set(r.capabilities())
    r.replace(60, [spec("ok", "latency")])
    r.replace(60, [])
    assert r.active() == [], "full replacement"
    r.replace(60, [spec("ok", "latency")])
    clock.now += 61
    assert r.active() == [] and r.lease_expires_at() is None
    assert r.expire_if_lapsed()


# ---------------------------------------------------------------- ASGI

class Agent:
    def __init__(self):
        self.registry = FaultRegistry("svc")
        self.registry.database = True
        self.memory = MemoryLeak(self.registry)


async def _call(mw, method, path, body=None):
    sent = []
    payload = json.dumps(body).encode() if body is not None else b""

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(msg):
        sent.append(msg)

    await mw({"type": "http", "method": method, "path": path, "headers": []}, receive, send)
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    raw = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return status, json.loads(raw) if raw else None


async def _ok_app(scope, receive, send):
    await send({"type": "http.response.start", "status": 200, "headers": []})
    await send({"type": "http.response.body", "body": b'{"ok": true}'})


def test_admin_api_put_get_delete():
    async def run():
        agent = Agent()
        mw = FaultAgentMiddleware(_ok_app, agent)
        status, body = await _call(mw, "PUT", "/admin/faults", {"lease_seconds": 30, "faults": [spec("x", "latency"), spec("y", "nope")]})
        assert status == 200 and body["applied"] == ["x"] and body["rejected"][0]["id"] == "y"
        status, body = await _call(mw, "GET", "/admin/faults")
        assert body["service"] == "svc" and body["faults"][0]["id"] == "x" and body["lease_expires_at"]
        assert "db_error" in body["capabilities"]
        status, body = await _call(mw, "DELETE", "/admin/faults")
        assert status == 200 and agent.registry.active() == []
    asyncio.run(run())


def test_http_error_latency_exception_and_exclusions():
    async def run():
        agent = Agent()
        mw = FaultAgentMiddleware(_ok_app, agent)
        agent.registry.replace(60, [spec("e", "http_error", match={"route": "/api/**"}, params={"status": 502, "message": "down"})])
        status, body = await _call(mw, "GET", "/api/v1/x")
        assert status == 502 and body["fault_injected"] is True and body["error"] == "down"
        assert (await _call(mw, "GET", "/other"))[0] == 200
        assert (await _call(mw, "GET", "/health"))[0] == 200

        agent.registry.replace(60, [spec("l", "latency", params={"delay_ms": 120})])
        t0 = time.monotonic()
        assert (await _call(mw, "GET", "/api/v1/x"))[0] == 200
        assert time.monotonic() - t0 >= 0.11

        agent.registry.replace(60, [spec("x", "exception", params={"message": "boom"})])
        try:
            await _call(mw, "GET", "/api/v1/x")
            raise AssertionError("expected FaultInjectedException")
        except FaultInjectedException as exc:
            assert str(exc) == "boom"
    asyncio.run(run())


def test_latency_does_not_block_the_event_loop():
    async def run():
        agent = Agent()
        mw = FaultAgentMiddleware(_ok_app, agent)
        agent.registry.replace(60, [spec("l", "latency", params={"delay_ms": 200})])
        t0 = time.monotonic()
        await asyncio.gather(*[_call(mw, "GET", "/api/v1/x") for _ in range(10)])
        assert time.monotonic() - t0 < 1.0, "10 concurrent delayed requests overlap"
    asyncio.run(run())


# ---------------------------------------------------------------- DB + LLM

class FakeConn:
    def __init__(self):
        self.executed = []

    async def execute(self, sql, *args):
        if sql == fault_agent.db.FAULT_SQL:
            raise LookupError('relation "meridian_fault_injected_relation" does not exist')
        self.executed.append(sql)


class FakePool:
    def __init__(self):
        self.conn = FakeConn()

    def acquire(self):
        pool = self

        class Ctx:
            async def __aenter__(self):
                return pool.conn

            async def __aexit__(self, *a):
                return False
        return Ctx()


def test_db_error_and_unavailable():
    async def run():
        reg = FaultRegistry("svc")
        reg.database = True
        acquire = fault_agent.db.make_acquire(reg)
        pool = FakePool()
        async with acquire(pool) as conn:
            await conn.execute("SELECT 1")
        assert pool.conn.executed == ["SELECT 1"]

        reg.replace(60, [spec("d", "db_error")])
        try:
            async with acquire(pool) as conn:
                await conn.execute("SELECT 2")
            raise AssertionError("expected the driver error")
        except LookupError:
            pass
        assert pool.conn.executed == ["SELECT 1"], "real statement not executed"

        reg.replace(60, [spec("u", "db_unavailable", params={"timeout_ms": 50})])
        t0 = time.monotonic()
        try:
            async with acquire(pool):
                pass
            raise AssertionError("expected TimeoutError")
        except asyncio.TimeoutError:
            assert time.monotonic() - t0 >= 0.045
    asyncio.run(run())


def test_llm_delay():
    async def run():
        a = fault_agent.FaultAgent()
        a.registry.extra_capabilities = ["llm_latency"]
        a.registry.replace(60, [spec("l", "llm_latency", params={"delay_ms": 100})])
        t0 = time.monotonic()
        await a.llm_delay()
        assert time.monotonic() - t0 >= 0.09
    asyncio.run(run())


def test_memory_leak_grows_to_cap_and_releases():
    reg = FaultRegistry("svc")
    leak = MemoryLeak(reg)
    reg.replace(60, [spec("m", "memory_leak", params={"cap_mb": 3, "ramp_seconds": 0})])
    leak.sync()
    assert leak.retained_mb == 3
    reg.replace(60, [])
    leak.sync()
    assert leak.retained_mb == 0
