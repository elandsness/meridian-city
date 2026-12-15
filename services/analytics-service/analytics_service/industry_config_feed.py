# GENERATED from libs/industry-context/python/industry_config_feed.py -- edit there, then run scripts/sync-industry-context.sh
"""Meridian industry config feed client (Python half, Phase 2 FR-4.3/4.4/4.6).

Polls demo-control-api's internal industry feed
(GET /internal/industries?since_version=) and swaps an immutable snapshot
only when the version changed. Consumers read per-industry config from the
snapshot, never from the store's tables. A failed poll keeps the last good
snapshot (FR-4.6). Stdlib only; mirrors the Java/Node/Go clients.

Wire contract (snake_case, identical across languages):
  {"config_version": N, "default_industry_id": "...",
   "industries": [{"industry_id": "...", "is_default": bool,
                   "status": "...", "config": {...}}]}
"""

import json
import threading
import urllib.error
import urllib.request

REMOVAL_STATES = frozenset({"removing", "removal_failed"})


class Snapshot:
    """Immutable, version-gated feed snapshot (FR-4.4)."""

    __slots__ = ("version", "default_industry_id", "_industries")

    def __init__(self, version=0, default_industry_id=None, industries=None):
        self.version = version
        self.default_industry_id = default_industry_id
        self._industries = industries or {}

    def entry(self, industry_id):
        return self._industries.get(industry_id)

    def config_for(self, industry_id):
        entry = self._industries.get(industry_id)
        return entry.get("config") if entry else None

    def is_removal(self, industry_id):
        entry = self._industries.get(industry_id)
        return bool(entry) and entry.get("status") in REMOVAL_STATES

    def active_industries(self):
        """Loaded industries, removal-state rows excluded (AC-6)."""
        return sorted(i for i, e in self._industries.items() if e.get("status") not in REMOVAL_STATES)

    def industries(self):
        return dict(self._industries)


def parse_page(body):
    """Parse the feed page into a Snapshot. Raises on malformed JSON."""
    page = json.loads(body) if isinstance(body, (bytes, str)) else body
    industries = {}
    for row in page.get("industries") or []:
        iid = (row.get("industry_id") or "").strip()
        if not iid:
            continue
        industries[iid] = {
            "industry_id": iid,
            "is_default": bool(row.get("is_default")),
            "status": row.get("status") or "",
            "config": row.get("config"),
        }
    return Snapshot(
        version=int(page.get("config_version") or 0),
        default_industry_id=page.get("default_industry_id"),
        industries=industries,
    )


def http_fetcher(base_url, timeout=10.0):
    """fetcher(since_version) -> Snapshot | None (304 = unchanged).

    Raises on transport/HTTP errors -- the poller keeps the last good snapshot.
    """

    def fetch(since_version):
        sep = "&" if "?" in base_url else "?"
        req = urllib.request.Request(f"{base_url}{sep}since_version={since_version}")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                if res.status == 304:
                    return None
                return parse_page(res.read())
        except urllib.error.HTTPError as err:
            if err.code == 304:
                return None
            raise

    return fetch


class IndustryConfigFeed:
    """Polls the feed; swaps the snapshot only on a version change."""

    def __init__(self, fetcher, poll_millis=10000, on_snapshot=None):
        if not callable(fetcher):
            raise ValueError("industry_config_feed: fetcher required")
        self._fetcher = fetcher
        self._interval = poll_millis / 1000.0 if poll_millis > 0 else 10.0
        self._on_snapshot = on_snapshot
        self._snapshot = Snapshot()
        self._stop = threading.Event()
        self._thread = None
        self._lock = threading.Lock()

    def snapshot(self):
        with self._lock:
            return self._snapshot

    def poll_once(self):
        """One synchronous poll; True when the snapshot swapped."""
        try:
            fresh = self._fetcher(self._snapshot.version)
        except Exception:
            return False  # FR-4.6: keep the last good snapshot
        if fresh is not None and fresh.version != self._snapshot.version:
            with self._lock:
                self._snapshot = fresh
            if self._on_snapshot is not None:
                try:
                    self._on_snapshot(fresh)
                except Exception:
                    pass
            return True
        return False

    def _loop(self):
        while not self._stop.is_set():
            self.poll_once()
            self._stop.wait(self._interval)

    def start(self):
        thread = self._thread
        if thread is not None and thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="industry-config-feed", daemon=True)
        self._thread.start()

    def close(self):
        self._stop.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=2.0)
            self._thread = None