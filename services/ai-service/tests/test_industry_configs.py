# GENERATED from libs/industry-context/python/tests/test_industry_configs.py -- edit there, then run scripts/sync-industry-context.sh
"""Contract tests for the per-industry config resolver (Phase 2 FR-4.3/4.4/4.6).

The resolver wraps the feed client with the file-config boot seed: the mounted
file seeds the install-time industry, the feed then owns the industry set.
Bootstrap mirrors test_industry_config_feed.py.
"""

import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
for _name in sorted(os.listdir(_ROOT)):
    _pkg = os.path.join(_ROOT, _name)
    if os.path.isfile(os.path.join(_pkg, "industry_configs.py")):
        sys.path.insert(0, _pkg)
        break
else:  # running from libs/industry-context/python
    sys.path.insert(0, _ROOT)

import industry_configs as ic  # noqa: E402
from industry_config_feed import IndustryConfigFeed  # noqa: E402

PAGE = json.dumps({
    "config_version": 7,
    "default_industry_id": "city",
    "industries": [
        {"industry_id": "city", "is_default": True, "status": "active", "config": {"id": "city", "tag": "feed"}},
        {"industry_id": "ship", "is_default": False, "status": "active", "config": {"id": "ship", "tag": "feed"}},
    ],
})


def _reset():
    ic._feed = None
    ic._file_config = {}
    ic._file_industry = ""
    ic._inited = False


def test_file_seed_only():
    _reset()
    ic.init(file_path=None)  # no feed, no file -> nothing
    assert ic.config_for("city") == {}
    assert ic.active_industries() == []

    _reset()
    ic._inited = False
    ic._file_config = {"id": "city", "tag": "file"}
    ic._file_industry = "city"
    ic._inited = True
    assert ic.config_for("city") == {"id": "city", "tag": "file"}
    assert ic.config_for("ship") == {}, "the file seed only covers the install-time industry"
    assert ic.active_industries() == ["city"]


def test_feed_overrides_seed_and_removal_drops():
    _reset()
    ic._file_config = {"id": "city", "tag": "file"}
    ic._file_industry = "city"

    feed = IndustryConfigFeed(lambda v: __import__("industry_config_feed").parse_page(PAGE))
    feed.poll_once()
    ic._feed = feed
    ic._inited = True

    assert ic.config_for("city") == {"id": "city", "tag": "feed"}, "the feed row wins over the seed"
    assert ic.config_for("ship") == {"id": "ship", "tag": "feed"}
    assert ic.config_for("nope") == {}
    assert ic.config_for() == {"id": "city", "tag": "feed"}, "the feed default wins"
    assert ic.active_industries() == ["city", "ship"]

    # Removal-state row: excluded from active industries, config not served.
    page2 = json.loads(PAGE)
    page2["config_version"] = 8
    page2["industries"][1]["status"] = "removing"
    feed2 = IndustryConfigFeed(lambda v: __import__("industry_config_feed").parse_page(json.dumps(page2)))
    feed2.poll_once()
    ic._feed = feed2
    assert ic.active_industries() == ["city"]
    assert ic.config_for("ship") == {}, "a removing industry's config is not served (AC-6)"
    feed.close()
    feed2.close()


def test_feed_failure_keeps_seed():
    _reset()
    ic._file_config = {"id": "city", "tag": "file"}
    ic._file_industry = "city"

    def down(_v):
        raise RuntimeError("feed down")

    feed = IndustryConfigFeed(down)
    feed.poll_once()  # fails; keeps the empty snapshot
    ic._feed = feed
    ic._inited = True
    assert ic.config_for("city") == {"id": "city", "tag": "file"}, "FR-4.6: seed survives a feed outage"
    feed.close()