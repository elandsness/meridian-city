"""FR-5.3: KPIs are computed, cached and served per industry.

The background sweep computes one snapshot per loaded industry inside that
industry's context; routes serve the request's industry (header, else the
feed default); /metrics labels one series per industry.
"""
import asyncio
import importlib.util
import os
import sys

import pytest

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)


def _load_prometheus():
    path = os.path.join(_ROOT, "analytics_service", "prometheus.py")
    spec = importlib.util.spec_from_file_location("_analytics_prometheus", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_metrics_render_one_labelled_series_per_industry():
    prom = _load_prometheus()
    text = prom.render_by_industry({
        "ship": {"requests_open": 3},
        "city": {"requests_open": 7},
    })
    assert 'meridian_service_requests_open{meridian_industry="city"} 7' in text
    assert 'meridian_service_requests_open{meridian_industry="ship"} 3' in text
    # HELP/TYPE once per metric, not once per industry
    assert text.count("# TYPE meridian_service_requests_open gauge") == 1


def test_metrics_render_unlabelled_without_industry():
    prom = _load_prometheus()
    assert "meridian_incidents_open 0\n" in prom.render({})


class _Snap:
    def __init__(self, default_industry_id):
        self.default_industry_id = default_industry_id


@pytest.fixture
def analytics(monkeypatch):
    pytest.importorskip("fastapi")
    api = importlib.import_module("analytics_service.api")
    kpis = importlib.import_module("analytics_service.kpis")
    configs = importlib.import_module("analytics_service.industry_configs")
    ctx = importlib.import_module("analytics_service.industry_context")

    calls = []

    async def fake_compute():
        calls.append(ctx.current_industry())
        return {"computed_for": ctx.current_industry()}

    monkeypatch.setattr(kpis, "compute_kpis", fake_compute)
    monkeypatch.setattr(configs, "active_industries", lambda: ["city", "ship"])
    monkeypatch.setattr(configs, "snapshot", lambda: _Snap("ship"))
    api.replace_snapshot_cache({})
    yield api, ctx, calls
    api.replace_snapshot_cache({})


def test_cache_miss_computes_inside_the_industry_context(analytics):
    api, _ctx, calls = analytics
    assert asyncio.run(api.kpis_for("city")) == {"computed_for": "city"}
    assert calls == ["city"]


def test_route_serves_the_request_industry_from_cache(analytics):
    api, ctx, calls = analytics
    api.replace_snapshot_cache({"city": {"v": "city"}, "ship": {"v": "ship"}})
    with ctx.industry_context("city"):
        assert asyncio.run(api.get_kpis()) == {"v": "city"}
    assert calls == []


def test_route_without_header_serves_the_feed_default(analytics):
    api, _ctx, _calls = analytics
    api.replace_snapshot_cache({"city": {"v": "city"}, "ship": {"v": "ship"}})
    assert api.request_industry() == "ship"
    assert asyncio.run(api.get_kpis()) == {"v": "ship"}


def test_default_falls_back_to_first_loaded_when_feed_default_is_gone(analytics, monkeypatch):
    api, _ctx, _calls = analytics
    configs = importlib.import_module("analytics_service.industry_configs")
    monkeypatch.setattr(configs, "snapshot", lambda: _Snap("removed"))
    assert api.default_industry() == "city"


def test_metrics_cover_every_loaded_industry(analytics):
    api, _ctx, _calls = analytics
    api.replace_snapshot_cache({"city": {"requests_open": 1}, "ship": {"requests_open": 2}})
    body = asyncio.run(api.prometheus_metrics()).body.decode()
    assert 'meridian_service_requests_open{meridian_industry="city"} 1' in body
    assert 'meridian_service_requests_open{meridian_industry="ship"} 2' in body
