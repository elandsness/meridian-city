# GENERATED from libs/industry-context/python/tests/test_industry_config_feed.py -- edit there, then run scripts/sync-industry-context.sh
"""Contract tests for the industry config feed client (Phase 2 FR-4.3/4.4/4.6).

Stdlib only; mirrors the Java IndustryConfigFeedTest / Go industryfeed_test /
Node industryConfigFeed.test.js. The lib lives at <service>/<package>/
industry_config_feed.py; this test bootstraps sys.path the same way the
industry-context test does.
"""

import json
import os
import sys
import threading
import time
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# The lib lives at <service>/<package>/industry_config_feed.py; import it top-level.
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
for _name in sorted(os.listdir(_ROOT)):
    _pkg = os.path.join(_ROOT, _name)
    if os.path.isfile(os.path.join(_pkg, "industry_config_feed.py")):
        sys.path.insert(0, _pkg)
        break
else:  # running from libs/industry-context/python
    sys.path.insert(0, _ROOT)

from industry_config_feed import (  # noqa: E402
    IndustryConfigFeed,
    http_fetcher,
    parse_page,
)

PAGE = json.dumps({
    "config_version": 7,
    "default_industry_id": "city",
    "industries": [
        {"industry_id": "city", "is_default": True, "status": "active", "config": {"a": 1}},
        {"industry_id": "airport", "is_default": False, "status": "active", "config": {"a": 2}},
        {"industry_id": "blank", "is_default": False, "status": "active"},
    ],
})


def test_parse_page_reads_the_feed_contract():
    snap = parse_page(PAGE)
    assert snap.version == 7
    assert snap.default_industry_id == "city"
    assert len(snap.industries()) == 3
    assert snap.entry("city")["is_default"] is True
    assert snap.config_for("airport") == {"a": 2}
    assert snap.config_for("nope") is None
    assert snap.entry("blank")["config"] is None
    assert snap.active_industries() == ["airport", "blank", "city"]


def test_poll_swaps_only_on_version_change_and_survives_failures():
    state = {"calls": 0}

    def fetcher(since_version):
        state["calls"] += 1
        if state["calls"] <= 2:
            raise RuntimeError("feed down")
        if state["calls"] == 3:
            return parse_page(PAGE)
        return None  # unchanged

    seen = []
    feed = IndustryConfigFeed(fetcher, on_snapshot=lambda s: seen.append(s.version))
    assert feed.poll_once() is False
    assert feed.poll_once() is False
    assert feed.snapshot().version == 0, "failed polls keep the last good snapshot"
    assert feed.poll_once() is True
    assert feed.snapshot().version == 7
    assert feed.snapshot().config_for("airport") == {"a": 2}
    assert feed.poll_once() is False, "unchanged polls must not churn"
    assert seen == [7], "on_snapshot fires exactly on the change"
    feed.close()


def test_http_fetcher_handles_304_200_and_errors():
    served = {"hits": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            served["hits"] += 1
            assert "since_version=0" in self.path
            if served["hits"] == 1:
                self.send_response(304)
                self.end_headers()
                return
            body = PAGE.encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        fetcher = http_fetcher(f"http://127.0.0.1:{port}/internal/industries")
        assert fetcher(0) is None, "304 means unchanged"
        snap = fetcher(0)
        assert snap is not None and snap.version == 7
    finally:
        server.shutdown()
        server.server_close()

    class BadHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_GET(self):
            self.send_response(500)
            self.end_headers()

    bad = ThreadingHTTPServer(("127.0.0.1", 0), BadHandler)
    bad_port = bad.server_address[1]
    t2 = threading.Thread(target=bad.serve_forever, daemon=True)
    t2.start()
    try:
        try:
            http_fetcher(f"http://127.0.0.1:{bad_port}/internal/industries")(0)
            raise AssertionError("500 must surface as an error")
        except urllib.error.HTTPError:
            pass  # the poller keeps the last good snapshot
    finally:
        bad.shutdown()
        bad.server_close()


def test_background_poller_starts_and_stops():
    state = {"calls": 0}
    lock = threading.Lock()

    def fetcher(since_version):
        with lock:
            state["calls"] += 1
        return parse_page(PAGE)

    feed = IndustryConfigFeed(fetcher, poll_millis=20)
    feed.start()
    deadline = time.time() + 5
    while time.time() < deadline and feed.snapshot().version != 7:
        time.sleep(0.01)
    assert feed.snapshot().version == 7
    feed.close()
    calls_after_close = state["calls"]
    time.sleep(0.05)
    assert state["calls"] <= calls_after_close + 1, "close() stops the poller"