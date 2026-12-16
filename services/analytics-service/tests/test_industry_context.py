# GENERATED from libs/industry-context/python/tests/test_industry_context.py -- edit there, then run scripts/sync-industry-context.sh
"""Contract tests for the industry-context propagation lib (FR-3).

Stdlib only: the lib lives at <service>/<package>/industry_context.py; this
test bootstraps sys.path the same way the fault-agent tests do.
"""

import asyncio
import logging
import os
import sys

# The lib lives at <service>/<package>/industry_context.py; import it top-level.
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
for _name in sorted(os.listdir(_ROOT)):
    _pkg = os.path.join(_ROOT, _name)
    if os.path.isfile(os.path.join(_pkg, "industry_context.py")):
        sys.path.insert(0, _pkg)
        break
else:  # running from libs/industry-context/python
    sys.path.insert(0, os.path.join(_ROOT, "industry_context") if os.path.isdir(os.path.join(_ROOT, "industry_context")) else _ROOT)

from industry_context import (  # noqa: E402
    HEADER,
    IndustryLogFilter,
    current_industry,
    industry_context,
    industry_middleware,
    outbound_headers,
)


def test_context_nesting_and_clearing():
    assert current_industry() is None
    with industry_context("shipping"):
        assert current_industry() == "shipping"
        with industry_context("airport"):
            assert current_industry() == "airport"
        assert current_industry() == "shipping"
    assert current_industry() is None


def test_empty_id_leaves_context_untagged():
    with industry_context(None):
        assert current_industry() is None
    with industry_context(""):
        assert current_industry() is None


def test_outbound_headers():
    assert outbound_headers() == {}
    assert outbound_headers({"x-other": "1"}) == {"x-other": "1"}
    with industry_context("shipping"):
        assert outbound_headers() == {HEADER: "shipping"}
        # An explicit header wins over the context.
        assert outbound_headers({HEADER.lower(): "airport"})[HEADER.lower()] == "airport"


class _FakeRequest:
    def __init__(self, headers):
        self.headers = headers


def test_middleware_sets_and_clears_context():
    seen = {}

    async def call_next(request):
        seen["during"] = current_industry()
        return "response"

    async def run():
        req = _FakeRequest({HEADER: "airport"})
        result = await industry_middleware(req, call_next)
        assert result == "response"
        assert seen["during"] == "airport"
        assert current_industry() is None

    asyncio.run(run())


def test_middleware_without_header():
    seen = {}

    async def call_next(request):
        seen["during"] = current_industry()
        return "response"

    async def run():
        await industry_middleware(_FakeRequest({}), call_next)
        assert seen["during"] is None

    asyncio.run(run())


def test_log_filter_tags_records_only_in_context():
    # R2: every log line emitted while an industry is in context carries the
    # meridian.industry field (the language equivalent of the Java MDC key);
    # records logged outside any context are left untouched.
    log_filter = IndustryLogFilter()

    def make_record():
        return logging.LogRecord("t", logging.INFO, __file__, 1, "msg", (), None)

    record = make_record()
    assert log_filter.filter(record) is True
    assert getattr(record, "meridian.industry", None) is None

    with industry_context("airport"):
        record = make_record()
        assert log_filter.filter(record) is True
        assert getattr(record, "meridian.industry") == "airport"