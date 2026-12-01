import time
import uuid
import random
from datetime import datetime, timedelta, timezone
from typing import List, Dict, Any, Optional
from fastapi import FastAPI, Request, Response, HTTPException, BackgroundTasks
from pydantic import BaseModel

class Fault(BaseModel):
    id: str
    failure_id: str
    type: str
    rate: float
    match: Optional[Dict[str, Any]] = None
    params: Optional[Dict[str, Any]] = None

class FaultRequest(BaseModel):
    lease_seconds: int
    faults: List[Fault]

class FaultAgent:
    def __init__(self):
        self.active_faults: Dict[str, Fault] = {}
        self.lease_expires_at: Optional[datetime] = None

    def update_faults(self, lease_seconds: int, faults: List[Fault]):
        self.lease_expires_at = datetime.now(timezone.utc) + timedelta(seconds=lease_seconds)
        self.active_faults = {f.id: f for f in faults}

    def clear_faults(self):
        self.active_faults = {}
        self.lease_expires_at = None

    def is_lease_active(self) -> bool:
        if self.lease_expires_at is None:
            return False
        return datetime.now(timezone.utc) < self.lease_expires_at

    def get_capabilities(self) -> List[str]:
        return ["latency", "http_error", "exception", "llm_latency"]

fault_agent = FaultAgent()

def should_apply(fault: Fault, request: Request) -> bool:
    if random.random() >= fault.rate:
        return False
    
    match = fault.match
    if match is None:
        return True
    
    # Route match
    route = match.get("route")
    if route and not match_path(route, request.url.path):
        return False
    
    # Method match
    method = match.get("method")
    if method and method.upper() != request.method.upper():
        return False
        
    return True

def match_path(pattern: str, path: str) -> bool:
    import re
    regex = pattern.replace("**", ".*").replace("*", "[^/]*")
    return re.match(f"^{regex}$", path) is not None

def apply_latency(fault: Fault):
    params = fault.params or {}
    delay = params.get("delay_ms", 0) / 1000.0
    jitter = params.get("jitter_ms", 0) / 1000.0
    if jitter > 0:
        delay += random.uniform(-jitter, jitter)
    time.sleep(max(0, delay))

async def fault_middleware(request: Request, call_next):
    path = request.url.path
    if path.startswith("/admin") or path.startswith("/health"):
        return await call_next(request)

    if not fault_agent.is_lease_active():
        return await call_next(request)

    for fault in fault_agent.active_faults.values():
        if should_apply(fault, request):
            if fault.type == "latency":
                apply_latency(fault)
            elif fault.type == "http_error":
                return Response(content="Fault Injection: HTTP Error", status_code=500)
            elif fault.type == "exception":
                raise RuntimeError("Fault Injection: Exception")
            elif fault.type == "llm_latency":
                # LLM latency usually applies to specific LLM calls, 
                # but here we apply it at the request level for simplicity
                # as per the "Uniform Agent" spec.
                apply_latency(fault)

    return await call_next(request)
