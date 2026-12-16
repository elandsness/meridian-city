"""R2: ai-service stamps meridian.industry on every span it emits.

The auto-instrumented GenAI spans are child spans created by OpenLLMetry's
client instrumentation; attributes do not propagate parent -> child, so the
only mechanism that reliably puts the bare request attribute on them is a
span processor reading the industry ContextVar at span start. Stdlib only:
the processor is driven directly (it is duck-typed, no OTel SDK required).
"""
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from ai_service.industry_context import industry_context  # noqa: E402
from ai_service.otel import _IndustrySpanProcessor, _install_industry_span_processor  # noqa: E402


class _FakeSpan:
    def __init__(self):
        self.attributes = {}

    def set_attribute(self, key, value):
        self.attributes[key] = value


def test_processor_stamps_only_inside_industry_context():
    processor = _IndustrySpanProcessor()

    span = _FakeSpan()
    processor.on_start(span)
    assert "meridian.industry" not in span.attributes

    with industry_context("airport"):
        span = _FakeSpan()
        processor.on_start(span)
        assert span.attributes["meridian.industry"] == "airport"

    # Outside any context again, spans stay untouched.
    span = _FakeSpan()
    processor.on_start(span)
    assert "meridian.industry" not in span.attributes


def test_install_registers_on_provider_that_accepts_processors(monkeypatch):
    import ai_service.otel as otel

    registered = []

    class _Provider:
        def add_span_processor(self, processor):
            registered.append(processor)

    monkeypatch.setattr(otel.trace, "get_tracer_provider", lambda: _Provider())
    _install_industry_span_processor()
    assert len(registered) == 1

    # A provider without add_span_processor (tracing disabled) is a safe no-op.
    monkeypatch.setattr(otel.trace, "get_tracer_provider", lambda: object())
    _install_industry_span_processor()
    assert len(registered) == 1