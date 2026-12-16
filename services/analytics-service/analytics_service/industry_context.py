# GENERATED from libs/industry-context/python/industry_context/__init__.py -- edit there, then run scripts/sync-industry-context.sh
"""Meridian industry request context (Phase 2, FR-3).

The industry travels as the ``X-Meridian-Industry`` header. Every service
reads it into a contextvar on inbound requests, forwards it on outbound HTTP,
and runs generator loops inside ``industry_context(id)`` so the calls, logs
and spans they produce are tagged (FR-3.1/3.3).

then run scripts/sync-industry-context.sh
"""

from contextlib import contextmanager
from contextvars import ContextVar
import logging

HEADER = "X-Meridian-Industry"
SPAN_ATTRIBUTE = "meridian.industry"

_industry: ContextVar = ContextVar("meridian_industry", default=None)


def current_industry():
    """The industry for the running async context, or None."""
    return _industry.get()


@contextmanager
def industry_context(industry_id):
    """Run a block with an industry in context (generator loops, FR-6.2)."""
    token = _industry.set(industry_id if industry_id else None)
    try:
        yield
    finally:
        _industry.reset(token)


def set_industry(industry_id):
    """Set the context; returns the token for reset(). None clears it."""
    return _industry.set(industry_id if industry_id else None)


def reset_industry(token):
    _industry.reset(token)


class IndustryLogFilter(logging.Filter):
    """R2: every log line emitted while an industry is in context carries it.

    The language equivalent of the Java services' MDC key: python-json-logger's
    JsonFormatter emits record attributes as JSON fields, so setting the dotted
    ``meridian.industry`` attribute here surfaces it on every log line without
    touching each call site. Records logged outside any industry context are
    left untouched (the field is simply absent, matching the MDC behaviour).
    """

    def filter(self, record):
        industry = current_industry()
        if industry:
            setattr(record, "meridian.industry", industry)
        return True


def outbound_headers(extra=None):
    """Headers for an outbound call: the industry when in context, plus extras."""
    headers = dict(extra or {})
    current = current_industry()
    has_header = any(k.lower() == HEADER.lower() for k in headers)
    if current and not has_header:
        headers[HEADER] = current
    return headers


def _record_span_industry(industry):
    """R2: meridian.industry as an OTel span attribute on the active span.

    Dev-safe no-op when the OpenTelemetry SDK isn't installed or no span is
    recording -- mirrors chat.py's OpenLLMetry-optional pattern.
    """
    if not industry:
        return
    try:
        from opentelemetry import trace
        span = trace.get_current_span()
        if span is not None and span.is_recording():
            span.set_attribute("meridian.industry", industry)
    except Exception:
        pass


async def industry_middleware(request, call_next):
    """FastAPI/Starlette HTTP middleware: header → context for the request.

    Wire with ``app.middleware("http")(industry_middleware)`` before the
    routes. The gateway is the authority that validates the header (FR-3.2),
    so this only reads.
    """
    token = set_industry(_header_value(request))
    _record_span_industry(current_industry())
    try:
        response = await call_next(request)
        return response
    finally:
        reset_industry(token)


def _header_value(request):
    try:
        headers = request.headers
    except AttributeError:
        return None
    value = headers.get(HEADER)
    if value is None:
        value = headers.get(HEADER.lower())
    if value is None:
        return None
    value = value.strip()
    return value or None