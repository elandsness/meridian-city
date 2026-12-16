"""
Prometheus text-format metric serialiser for the analytics-service /metrics endpoint.

The Site Reliability Guardian (SRG) in Dynatrace scrapes this endpoint to evaluate
SLOs against business-level metrics.

Exposed metrics:
  meridian_service_requests_today        — requests submitted today
  meridian_service_requests_open         — currently open (unresolved) requests
  meridian_service_requests_resolved_today — requests resolved today
  meridian_incidents_open                — open incidents count
  meridian_iot_anomalies_24h             — IoT anomalies detected in last 24 h
  meridian_avg_resolution_hours          — mean time to resolve (last 30 days)

Phase 2 (FR-3): one series per loaded industry, labelled ``meridian_industry``
(Prometheus label names cannot contain dots).
"""
from __future__ import annotations

INDUSTRY_LABEL = "meridian_industry"

_METRICS = (
    ("meridian_service_requests_today", "Number of service requests submitted today",
     "requests_today", 0),
    ("meridian_service_requests_open",
     "Number of service requests currently open (not resolved/closed/cancelled)",
     "requests_open", 0),
    ("meridian_service_requests_resolved_today", "Number of service requests resolved today",
     "requests_resolved_today", 0),
    ("meridian_incidents_open", "Number of open incidents", "incidents_open", 0),
    ("meridian_iot_anomalies_24h", "Number of IoT device anomalies detected in the last 24 hours",
     "iot_anomalies_24h", 0),
    ("meridian_avg_resolution_hours", "Mean time to resolve service requests in hours (last 30 days)",
     "avg_resolution_hours", 0.0),
)


def _escape(value: str) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def render_by_industry(kpis_by_industry: dict) -> str:
    """Serialise ``{industry_id: kpi_dict}`` with one labelled series per industry.

    A key of ``None`` or ``""`` renders an unlabelled series (no industry known).
    """
    lines: list[str] = []
    for name, help_text, key, default in _METRICS:
        lines.append(f"# HELP {name} {help_text}")
        lines.append(f"# TYPE {name} gauge")
        for industry_id in sorted(kpis_by_industry, key=lambda k: k or ""):
            kpis = kpis_by_industry[industry_id] or {}
            labels = f'{{{INDUSTRY_LABEL}="{_escape(industry_id)}"}}' if industry_id else ""
            lines.append(f"{name}{labels} {kpis.get(key, default)}")
    return "\n".join(lines) + "\n"


def render(kpis: dict, industry_id: str | None = None) -> str:
    """Serialise one KPI dict (optionally labelled with its industry)."""
    return render_by_industry({industry_id: kpis})
