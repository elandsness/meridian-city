# GENERATED from libs/fault-agent/python/fault_agent/memory.py -- edit there, then run scripts/sync-fault-agent.sh
"""memory_leak: retained memory grows linearly to params.cap_mb over params.ramp_seconds,
and is released as soon as the spec is gone (stop, replace or lease expiry)."""
from __future__ import annotations

import asyncio
import logging
import time
from typing import List, Optional

from .core import MEMORY_LEAK, FaultRegistry

logger = logging.getLogger("fault_agent")
_CHUNK = 1024 * 1024


class MemoryLeak:
    def __init__(self, registry: FaultRegistry, clock=time.time):
        self.registry = registry
        self._clock = clock
        self._retained: List[bytearray] = []
        self._leak_id: Optional[str] = None
        self._started_at = 0.0
        self._task: Optional["asyncio.Task"] = None

    @property
    def retained_mb(self) -> int:
        return len(self._retained)

    def sync(self) -> None:
        leaks = self.registry.active(MEMORY_LEAK)
        if not leaks:
            self._release()
            return
        spec = leaks[0]
        if spec.id != self._leak_id:
            self._release()
            self._leak_id = spec.id
            self._started_at = self._clock()
        cap = max(1, int(spec.num("cap_mb", 512)))
        ramp = max(0.0, spec.num("ramp_seconds", 180))
        progress = 1.0 if ramp == 0 else min(1.0, (self._clock() - self._started_at) / ramp)
        target = int(-(-cap * progress // 1))  # ceil
        try:
            while len(self._retained) < target:
                chunk = bytearray(_CHUNK)
                chunk[::4096] = b"\x01" * len(chunk[::4096])  # touch every page
                self._retained.append(chunk)
        except MemoryError:
            logger.warning("fault-agent memory_leak: memory exhausted at %d MB", len(self._retained))

    def _release(self) -> None:
        if self._retained:
            logger.info("fault-agent memory_leak: releasing %d MB", len(self._retained))
        self._retained = []
        self._leak_id = None

    def ensure_ticker(self) -> None:
        """Start the 1s housekeeping tick (lease expiry + leak) on the running event loop."""
        if self._task is not None and not self._task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._task = loop.create_task(self._tick_forever())

    async def _tick_forever(self) -> None:
        while True:
            try:
                self.registry.expire_if_lapsed()
                self.sync()
            except Exception as exc:  # keep ticking
                logger.warning("fault-agent tick failed: %s", exc)
            await asyncio.sleep(1)
