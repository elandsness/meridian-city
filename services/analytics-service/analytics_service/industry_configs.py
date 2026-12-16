# GENERATED from libs/industry-context/python/industry_configs.py -- edit there, then run scripts/sync-industry-context.sh
"""Per-industry config resolution over the demo-config feed (Phase 2 FR-4.3/4.4/4.6).

Canonical lib module -- synced into each Python service's package by
scripts/sync-industry-context.sh. Wraps the feed client (industry_config_feed)
with the file-config boot seed (FR-4.6): the mounted industry config seeds the
install-time industry at startup; the feed then owns the industry set. A failed
poll keeps the last good snapshot; removal-state industries are excluded.

Usage inside a service package::

    from .industry_configs import config_for, active_industries, init
    init(feed_url=os.getenv("DEMO_CONTROL_URL"), file_path=CONFIG_PATH)
    cfg = config_for(current_industry())   # {} when unknown
"""

import json
import os
import threading

try:  # package-relative import (in-service: from .industry_configs import ...)
    from .industry_config_feed import REMOVAL_STATES, IndustryConfigFeed, http_fetcher
except ImportError:  # top-level import (test bootstrap puts the package dir on sys.path)
    from industry_config_feed import REMOVAL_STATES, IndustryConfigFeed, http_fetcher

_lock = threading.Lock()
_feed = None
_file_config = {}
_file_industry = ""
_inited = False


def init(feed_url=None, file_path=None, poll_millis=10000, fetcher=None):
    """Seed from the mounted file config and start the feed poller. Idempotent.

    ``fetcher`` is an optional seam (tests inject a stub); production uses
    ``http_fetcher(feed_url)``.
    """
    global _feed, _file_config, _file_industry, _inited
    with _lock:
        if _inited:
            return
        _inited = True
        if file_path:
            try:
                with open(file_path, "r") as f:
                    _file_config = json.load(f) or {}
                _file_industry = str(_file_config.get("id") or "")
            except Exception:
                _file_config, _file_industry = {}, ""
        if (_feed is None) and (fetcher is not None or feed_url):
            _feed = IndustryConfigFeed(fetcher if fetcher is not None else http_fetcher(feed_url),
                                       poll_millis=poll_millis)
            _feed.start()


def _file_config_for(industry_id):
    """The boot-seed config, but only for the install-time industry (FR-4.6)."""
    if _file_industry and industry_id == _file_industry:
        return _file_config
    return {}


def config_for(industry_id=None):
    """One industry's config: feed row wins; file seed is the install-time fallback."""
    snap = _feed.snapshot() if _feed is not None else None
    if industry_id:
        entry = snap.entry(industry_id) if snap is not None else None
        if entry is not None and entry.get("status") not in REMOVAL_STATES and entry.get("config"):
            return entry["config"]
        return _file_config_for(industry_id)
    # No industry given: the feed's default, else the file seed.
    if snap is not None:
        default_id = snap.default_industry_id
        if default_id:
            cfg = config_for(default_id)
            if cfg:
                return cfg
    return _file_config if _file_industry else {}


def active_industries():
    """Loaded industries (removal-state rows excluded); the file seed alone when the feed is off."""
    snap = _feed.snapshot() if _feed is not None else None
    if snap is not None:
        ids = snap.active_industries()
        if ids:
            return ids
    return [_file_industry] if _file_industry else []


def snapshot():
    """The current feed snapshot (empty when the feed is off) -- for tests/diagnostics."""
    return _feed.snapshot() if _feed is not None else None