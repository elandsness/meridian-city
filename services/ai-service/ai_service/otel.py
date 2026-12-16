"""
OpenTelemetry / OpenLLMetry initialisation for ai-service.

Uses the Traceloop SDK (OpenLLMetry), which:
  - configures the OTel TracerProvider + an OTLP/HTTP exporter pointed at the
    collector (OTEL_EXPORTER_OTLP_ENDPOINT, injected by Helm), and
  - auto-instruments the OpenAI / Anthropic clients so every LLM call emits a
    span carrying the GenAI semantic-convention attributes (gen_ai.request.model,
    gen_ai.usage.*, gen_ai.response.finish_reason, …) with no manual code.

chat.py keeps a thin parent span that carries the non-GenAI correlation key
(session.id) and sets Traceloop association properties so the auto-spans inherit
it. FastAPI request spans are added via FastAPIInstrumentor in main.py and use the
same tracer provider configured here.
"""
from __future__ import annotations

import logging
import os

from opentelemetry import trace

logger = logging.getLogger(__name__)


class _IndustrySpanProcessor:
    """Duck-typed OTel SpanProcessor: bare ``meridian.industry`` on EVERY span.

    The auto-instrumented GenAI spans (gen_ai.* semantics) are child spans
    created by OpenLLMetry's client instrumentation; span attributes do not
    propagate parent -> child, and Traceloop association properties only
    surface as prefixed ``traceloop.association_properties.*`` keys -- so
    without this processor the GenAI spans would lack the attribute Segments
    filter on (plan: "GenAI spans ... span attribute meridian.industry").

    The OTel SDK invokes processors duck-typed (no isinstance check), so this
    class needs no SDK import: it works with and without the SDK installed.
    on_start runs synchronously in the span-creating task's context, so the
    industry ContextVar read is exact. Spans started outside any industry
    context are left untouched: meridian.industry is strictly a request
    attribute (FR-3.4).
    """

    def on_start(self, span, parent_context=None):
        from .industry_context import current_industry
        industry = current_industry()
        if industry:
            span.set_attribute("meridian.industry", industry)

    def on_end(self, span):
        pass

    def force_flush(self, timeout_millis=None):
        return True

    def shutdown(self):
        pass


def _install_industry_span_processor() -> None:
    """Register the processor on the global tracer provider (after Traceloop.init).

    Dev-safe: a no-op (with a warning) when the provider does not accept
    processors -- startup never fails because of it.
    """
    try:
        provider = trace.get_tracer_provider()
        if hasattr(provider, "add_span_processor"):
            provider.add_span_processor(_IndustrySpanProcessor())
            logger.info("meridian.industry span processor installed")
        else:
            logger.warning("tracer provider lacks add_span_processor — meridian.industry span attribute not installed")
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("meridian.industry span processor skipped: %s", exc)


# Module-level tracer — resolves to a noop tracer until init_otel() is called.
_tracer: trace.Tracer = trace.get_tracer("ai-service")


def init_otel() -> None:
    """
    Initialise OpenLLMetry (Traceloop). Non-fatal: if the collector is
    unreachable at startup the service still starts and the exporter reconnects.
    When no OTLP endpoint is configured (e.g. local dev) tracing is left disabled
    rather than falling back to Traceloop's hosted endpoint.
    """
    global _tracer

    service_name = os.getenv("OTEL_SERVICE_NAME", "ai-service")
    endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT")

    if not endpoint:
        logger.info("OTEL_EXPORTER_OTLP_ENDPOINT unset — AI tracing disabled (dev mode)")
        _tracer = trace.get_tracer("ai-service")
        return

    try:
        from traceloop.sdk import Traceloop

        # api_endpoint is the OTLP/HTTP base; Traceloop appends /v1/traces.
        # telemetry_enabled=False stops the SDK from phoning home with usage stats.
        Traceloop.init(
            app_name=service_name,
            api_endpoint=endpoint,
            disable_batch=False,
            telemetry_enabled=False,
        )
        logger.info("OpenLLMetry (Traceloop) initialised — exporting to %s", endpoint)
    except Exception as exc:
        logger.warning("OpenLLMetry init failed — AI tracing disabled: %s", exc)

    _install_industry_span_processor()
    _tracer = trace.get_tracer("ai-service")


def get_tracer() -> trace.Tracer:
    """Return the module-level tracer (noop until init_otel() is called)."""
    return _tracer
