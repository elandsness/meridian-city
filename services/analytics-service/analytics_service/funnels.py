"""
Business process funnel data for analytics-service.
"""
from __future__ import annotations
import logging
import os
import json
from typing import List, Any
from .db import get_pool, safe_fetchval
from .fault_agent import agent as fault_agent
from .kpis import industry_scope, load_industry_config

logger = logging.getLogger(__name__)
WINDOW_HOURS = os.getenv("FUNNEL_WINDOW_HOURS", "24")
CONFIG_PATH = os.getenv("INDUSTRY_CONFIG_PATH", "/etc/config/config.json")

class DynamicFunnelList(list):
    """
    A list subclass that dynamically updates its members based on the industry config.
    """
    def __contains__(self, item):
        try:
            import asyncio
            try:
                loop = asyncio.get_event_loop()
                if loop.is_running():
                    return False 
                return loop.run_until_complete(load_funnel_definitions())
            except RuntimeError:
                return asyncio.run(load_funnel_definitions())
        except Exception:
            return False

    def __repr__(self):
        return "DynamicFunnelList()"

FUNNEL_NAMES = DynamicFunnelList()

async def load_funnel_definitions() -> dict[str, dict]:
    """
    Derives funnel definitions from the industry config.
    Priority: 
    1. Root 'flows' section (explicit overrides).
    2. Derived from 'entities' sequence.
    """
    try:
        config = load_industry_config()
        if config:
            
                # 1. Explicit flows override
                flows_config = config.get("flows", {})
                if flows_config:
                    return flows_config
                
                # 2. Derive from entities
                entities = config.get("entities", {})
                derived_flows = {}
                for entity_type, defn in entities.items():
                    sequence = defn.get("sequence")
                    if not (sequence and isinstance(sequence, list)):
                        # Most overlays declare no `sequence`.
                        sequence = _happy_path(defn)
                    if sequence:
                        derived_flows[entity_type] = {
                            "entityType": entity_type,
                            "stages": sequence
                        }
                return derived_flows
    except Exception as e:
        logger.error(f"Failed to load business flow definitions: {e}")
    
    return {}

def _happy_path(defn: dict) -> list[str]:
    """Funnel stages for an entity with no explicit `sequence`: a breadth-first walk
    from `initial` along `transitions` (a list, so declared order survives -- the
    `states` map does not: Helm's toJson sorts its keys). Error outcomes (isError)
    and dead-end drop-offs (terminal without isKpi, e.g. abandoned/withdrawn) are
    left out; they are exits from the funnel, not stages of it."""
    states = defn.get("states") or {}
    initial = defn.get("initial")
    if initial not in states:
        return []

    def is_stage(s: str) -> bool:
        sd = states.get(s) or {}
        if sd.get("isError"):
            return False
        return not sd.get("terminal") or bool(sd.get("isKpi"))

    order, queue, seen = [], [initial], {initial}
    while queue:
        s = queue.pop(0)
        if is_stage(s):
            order.append(s)
        for t in defn.get("transitions") or []:
            nxt = t.get("to")
            if t.get("from") == s and nxt in states and nxt not in seen:
                seen.add(nxt)
                queue.append(nxt)
    return order


async def get_funnel(funnel_name: str) -> List[dict]:
    funnels = await load_funnel_definitions()
    funnel_def = funnels.get(funnel_name)
    if not funnel_def: return []
    
    entity_type = funnel_def["entityType"]
    stages = funnel_def["stages"]
    
    pool = await get_pool()
    return await _query_entity_event_funnel(pool, entity_type, stages)

async def _query_entity_event_funnel(pool, entity_type: str, stages: list[str]) -> list[dict]:
    result = []
    async with fault_agent.db_acquire(pool) as conn:
        for stage in stages:
            count = await safe_fetchval(conn, 
                "SELECT COUNT(DISTINCT entity_id) FROM entities.entity_event "
                "WHERE entity_type = $1 AND event_type = $2 "
                f"AND occurred_at >= NOW() - ($3 || ' hours')::INTERVAL{industry_scope()}",
                # entity-engine writes event_type as "<entity_type>.<to_state>"
                # (EntityEventRecord.of); a bare stage name never matched.
                entity_type, f"{entity_type}.{stage}", WINDOW_HOURS)
            result.append({"stage": stage, "count": int(count)})
    return result
