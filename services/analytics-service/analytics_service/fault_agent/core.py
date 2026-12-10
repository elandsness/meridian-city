# GENERATED from libs/fault-agent/python/fault_agent/core.py -- edit there, then run scripts/sync-fault-agent.sh
"""Fault-agent core: specs, lease-bound registry, glob matching, per-unit-of-work rolls.

Framework-free on purpose (stdlib only) so it can be unit tested anywhere and
vendored into any Python service.
"""
from __future__ import annotations

import contextvars
import random
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

HTTP_TYPES = ["latency", "http_error", "exception"]
DB_TYPES = ["db_error", "db_unavailable"]
MEMORY_LEAK = "memory_leak"


@dataclass(frozen=True)
class FaultSpec:
    id: str
    failure_id: Optional[str]
    type: str
    rate: float
    match: Dict[str, Any] = field(default_factory=dict)
    params: Dict[str, Any] = field(default_factory=dict)

    @staticmethod
    def from_dict(d: Dict[str, Any]) -> "FaultSpec":
        rate = d.get("rate")
        rate = 1.0 if rate is None else float(rate)
        return FaultSpec(
            id=str(d.get("id") or ""),
            failure_id=d.get("failure_id"),
            type=str(d.get("type") or ""),
            rate=max(0.0, min(1.0, rate)),
            match=dict(d.get("match") or {}),
            params=dict(d.get("params") or {}),
        )

    def to_dict(self) -> Dict[str, Any]:
        return {"id": self.id, "failure_id": self.failure_id, "type": self.type,
                "rate": self.rate, "match": self.match, "params": self.params}

    def match_str(self, key: str) -> Optional[str]:
        v = self.match.get(key)
        if v is None or str(v).strip() == "":
            return None
        return str(v)

    def num(self, key: str, default: float) -> float:
        v = self.params.get(key)
        try:
            return float(v) if v is not None else float(default)
        except (TypeError, ValueError):
            return float(default)

    def text(self, key: str, default: str) -> str:
        v = self.params.get(key)
        return default if v is None or str(v).strip() == "" else str(v)


# ---------------------------------------------------------------------------
# Route globs: "*" = one segment, "**" = any depth (incl. none). Anchored.
# ---------------------------------------------------------------------------
_GLOB_CACHE: Dict[str, "re.Pattern[str]"] = {}


def _compile_glob(glob: str) -> "re.Pattern[str]":
    out = "^"
    i = 0
    while i < len(glob):
        c = glob[i]
        if c == "*":
            if i + 1 < len(glob) and glob[i + 1] == "*":
                if out.endswith("/"):
                    out = out[:-1] + "(?:/.*)?"
                else:
                    out += ".*"
                i += 2
            else:
                out += "[^/]+"
                i += 1
        else:
            out += re.escape(c)
            i += 1
    return re.compile(out + "/?$")


def glob_matches(glob: Optional[str], path: Optional[str]) -> bool:
    if not glob:
        return True
    if path is None:
        return False
    pat = _GLOB_CACHE.get(glob)
    if pat is None:
        pat = _GLOB_CACHE[glob] = _compile_glob(glob)
    return pat.match(path) is not None


def is_excluded_path(path: Optional[str]) -> bool:
    if not path:
        return True
    return path.startswith("/admin") or path.startswith("/health") or path.startswith("/metrics")


# ---------------------------------------------------------------------------
# Unit of work: the HTTP request (or background job) DB faults match against.
# Rate is rolled once per fault per unit of work.
# ---------------------------------------------------------------------------
@dataclass
class UnitOfWork:
    path: Optional[str] = None
    method: Optional[str] = None
    entity_type: Optional[str] = None
    decisions: Dict[str, bool] = field(default_factory=dict)


_CURRENT: "contextvars.ContextVar[Optional[UnitOfWork]]" = contextvars.ContextVar("fault_agent_uow", default=None)


def current() -> Optional[UnitOfWork]:
    return _CURRENT.get()


def enter(uow: UnitOfWork) -> "contextvars.Token":
    return _CURRENT.set(uow)


def leave(token: "contextvars.Token") -> None:
    _CURRENT.reset(token)


def roll(spec: FaultSpec, uow: Optional[UnitOfWork], rng: Callable[[], float] = random.random) -> bool:
    if spec.rate >= 1.0:
        return True
    if spec.rate <= 0.0:
        return False
    if uow is None:
        return rng() < spec.rate
    if spec.id not in uow.decisions:
        uow.decisions[spec.id] = rng() < spec.rate
    return uow.decisions[spec.id]


def applies(spec: FaultSpec, uow: Optional[UnitOfWork]) -> bool:
    route = spec.match_str("route")
    method = spec.match_str("method")
    entity_type = spec.match_str("entity_type")
    is_request = uow is not None and uow.path is not None
    if (route or method) and not is_request:
        return False
    if route and not glob_matches(route, uow.path):
        return False
    if method and method.upper() != (uow.method or "").upper():
        return False
    if entity_type and (uow is None or uow.entity_type != entity_type):
        return False
    return roll(spec, uow)


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------
class FaultRegistry:
    """Desired fault set + lease. replace() swaps the whole set; a lapsed lease drops it."""

    def __init__(self, service_name: str = "unknown-service", clock: Callable[[], float] = time.time):
        self.service_name = service_name
        self.extra_capabilities: List[str] = []
        self.database = False
        self._clock = clock
        self._specs: List[FaultSpec] = []
        self._expires_at = 0.0

    def capabilities(self) -> List[str]:
        caps = list(HTTP_TYPES)
        if self.database:
            caps += DB_TYPES
        caps.append(MEMORY_LEAK)
        for c in self.extra_capabilities:
            if c not in caps:
                caps.append(c)
        return caps

    def replace(self, lease_seconds: Optional[int], raw_faults: List[Dict[str, Any]]) -> Dict[str, Any]:
        lease = int(lease_seconds) if lease_seconds and int(lease_seconds) > 0 else 60
        caps = self.capabilities()
        applied, rejected, accepted = [], [], []
        for raw in raw_faults or []:
            if not isinstance(raw, dict):
                continue
            spec = FaultSpec.from_dict(raw)
            if spec.type not in caps:
                rejected.append({"id": spec.id, "reason": f"Unsupported fault type: {spec.type}"})
                continue
            accepted.append(spec)
            applied.append(spec.id)
        self._specs = accepted
        self._expires_at = self._clock() + lease
        return {"applied": applied, "rejected": rejected}

    def clear(self) -> None:
        self._specs = []
        self._expires_at = 0.0

    def active(self, fault_type: Optional[str] = None) -> List[FaultSpec]:
        if self._clock() >= self._expires_at:
            return []
        specs = self._specs
        return [s for s in specs if s.type == fault_type] if fault_type else list(specs)

    def lease_expires_at(self) -> Optional[float]:
        return self._expires_at if self._clock() < self._expires_at else None

    def expire_if_lapsed(self) -> bool:
        if self._specs and self._clock() >= self._expires_at:
            self.clear()
            return True
        return False


class FaultInjectedException(RuntimeError):
    """Raised by the `exception` fault type so a real traceback lands on the request span."""
