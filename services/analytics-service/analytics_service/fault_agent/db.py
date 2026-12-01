# GENERATED from libs/fault-agent/python/fault_agent/db.py -- edit there, then run scripts/sync-fault-agent.sh
"""Real database faults for asyncpg-based services.

Use `async with fault_db.acquire(pool) as conn:` instead of `async with pool.acquire() as conn:`.
  - db_unavailable: acquisition waits params.timeout_ms (default 3000), then fails the way an
    exhausted pool does (asyncio.TimeoutError).
  - db_error: a genuinely failing statement is executed on the acquired connection, so the
    driver's own error (Postgres 42P01 UndefinedTableError) propagates from a real DB call.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from .core import applies, current, is_excluded_path

FAULT_SQL = "SELECT 1 FROM meridian_fault_injected_relation"


def _first(registry, fault_type):
    uow = current()
    if uow is not None and uow.path is not None and is_excluded_path(uow.path):
        return None
    for spec in registry.active(fault_type):
        if applies(spec, uow):
            return spec
    return None


async def before_acquire(registry) -> None:
    spec = _first(registry, "db_unavailable")
    if spec is None:
        return
    timeout_ms = max(0.0, spec.num("timeout_ms", 3000))
    await asyncio.sleep(timeout_ms / 1000.0)
    raise asyncio.TimeoutError(f"timed out after {int(timeout_ms)}ms acquiring a database connection (pool exhausted)")


async def before_query(registry, conn) -> None:
    if _first(registry, "db_error") is None:
        return
    await conn.execute(FAULT_SQL)  # raises the driver's UndefinedTableError
    raise RuntimeError('relation "meridian_fault_injected_relation" does not exist')


def make_acquire(registry):
    @asynccontextmanager
    async def acquire(pool):
        await before_acquire(registry)
        async with pool.acquire() as conn:
            await before_query(registry, conn)
            yield conn
    return acquire
