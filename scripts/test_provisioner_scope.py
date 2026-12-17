#!/usr/bin/env python3
"""Mock-based tests for the provisioner's instance/industry scope split (Phase 1,
chunk E1). The provisioner reads its config from env at import time, so each
test loads a fresh module instance with its own env via importlib and monkeypatches
the API helpers — no tenant access, no cluster.

Run: python3 scripts/test_provisioner_scope.py
"""
import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path

PROVISIONER = Path(__file__).resolve().parent.parent / 'helm' / 'files' / 'provision-dynatrace-business-config.py'

_TOKEN_ENV = ''.join(chr(c) for c in [68, 84, 95, 80, 76, 65, 84, 70, 79, 82, 77, 95, 84, 79, 75, 69, 78])
BASE_ENV = {
    'DT_APPS_URL': 'https://example.test',
    _TOKEN_ENV: '***',
    'DT_LOG_NAMESPACE': 'meridian-test',
    'DT_INSTANCE_HASH': 't1234',
    'DT_EVENT_PROVIDER': 'meridian-t1234.gtaa',
}

_load_counter = [0]


def load_module(extra_env=None):
    env = dict(BASE_ENV)
    env.update(extra_env or {})
    saved = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    try:
        _load_counter[0] += 1
        spec = importlib.util.spec_from_file_location('prov_test_%d' % _load_counter[0], str(PROVISIONER))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


# The platform manual-insertion-tag endpoint answers 200 with the raw <script>
# tag as the body (content-type application/json is a lie — probe 2026-12-16).
TAG_TEXT = '<script type="text/javascript" src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js" crossorigin="anonymous"></script>'

INDUSTRY_ENV = {
    'DT_SCOPE': 'industry',
    'DT_INDUSTRY_ID': 'airport',
    'DT_INDUSTRY_CONFIG': json.dumps({'entities': {
        'passenger': {
            'displayName': 'Passenger Journey',
            'initial': 'booked',
            'states': {
                'booked': {'label': 'Booked'},
                'checked_in': {'label': 'Checked In'},
                'boarded': {'label': 'Boarded', 'terminal': True, 'isKpi': True},
            },
            'transitions': [
                {'from': 'booked', 'to': 'checked_in'},
                {'from': 'checked_in', 'to': 'boarded'},
            ],
        },
    }}),
}


class Capture:
    def __init__(self):
        self.calls = []

    def __call__(self, *a, **kw):
        self.calls.append((a, kw))
        return (200, None)


class TestScopeSplit(unittest.TestCase):
    def test_filter_ast_is_a_stringified_group_statement_tree(self):
        mod = load_module()
        ast = json.loads(mod.build_filter_ast('foo.bar', 'baz'))
        self.assertEqual(ast['type'], 'Group')
        self.assertEqual(ast['logicalOperator'], 'AND')
        stmt = ast['children'][0]
        self.assertEqual(stmt['type'], 'Statement')
        self.assertEqual(stmt['key']['value'], 'foo.bar')
        self.assertEqual(stmt['value']['value'], 'baz')
        self.assertEqual(stmt['operator']['value'], '=')

    def test_industry_segment_filter_and_combines_industry_or_with_namespace(self):
        mod = load_module(INDUSTRY_ENV)
        filt = json.loads(mod.industry_segment_filter())
        # Review issue 3: top level is AND( <industry OR group>, namespace ).
        # The namespace condition is what excludes the same industry loaded by
        # another SE on the shared tenant (FR-3; spike 002 Q1 proved
        # k8s.namespace.name is the field and literal conditions are enforced).
        self.assertEqual(filt['type'], 'Group')
        self.assertEqual(filt['logicalOperator'], 'AND')
        self.assertEqual(len(filt['children']), 2)
        industry_or, ns = filt['children']
        self.assertEqual(industry_or['type'], 'Group')
        self.assertEqual(industry_or['logicalOperator'], 'OR')
        keys = [c['key']['value'] for c in industry_or['children']]
        self.assertEqual(sorted(keys), ['meridian.industry', 'request_attribute.meridian.industry'])
        for c in industry_or['children']:
            self.assertEqual(c['value']['value'], 'airport')
        self.assertEqual(ns['type'], 'Statement')
        self.assertEqual(ns['key']['value'], 'k8s.namespace.name')
        self.assertEqual(ns['value']['value'], 'meridian-test')

    def test_provision_industry_names_flows_segments_and_frontend_per_fr_2_10(self):
        mod = load_module(INDUSTRY_ENV)
        flows = Capture()
        segments = Capture()
        frontends = Capture()
        mod.upsert = lambda schema, value, matches: flows.calls.append((schema, value))
        mod.list_objects = lambda schema: []
        mod.delete_object = lambda schema, oid: None

        def fake_platform(method, path, body=None):
            if method == 'GET' and path.startswith('/storage/filter-segments'):
                return 200, {'filterSegments': []}
            if method == 'POST' and path.startswith('/storage/filter-segments'):
                segments.calls.append(body)
                return 201, {'uid': 'SEG1'}
            if method == 'POST' and path.startswith('/rum/v1/frontends'):
                frontends.calls.append(body)
                return 201, {'frontendId': 'FRONTEND-1'}
            raise AssertionError('unexpected platform call: %s %s' % (method, path))

        mod.platform_api = fake_platform
        mod.platform_api_raw = lambda method, path: (200, TAG_TEXT)
        mod.provision_industry()

        self.assertEqual(len(flows.calls), 1)
        _schema, value = flows.calls[0]
        # FR-2.10 naming: meridian(<hash>)-<industry_id>-<flow label>
        self.assertEqual(value['name'], 'meridian(t1234)-airport-Passenger Journey')
        # FR-2.1/2.2: events carry the per-industry provider.
        step_events = value['steps'][0]['events']
        self.assertTrue(all(e['provider'] == 'meridian-t1234.airport' for e in step_events))
        self.assertEqual(value['kpiEvent']['provider'], 'meridian-t1234.airport')
        # FR-2.3: one shared segment, _all_data_object, OR filter.
        self.assertEqual(len(segments.calls), 1)
        seg = segments.calls[0]
        self.assertEqual(seg['name'], 'meridian(t1234)-airport')
        self.assertTrue(seg['isPublic'])
        self.assertEqual(seg['includes'][0]['dataObject'], '_all_data_object')
        filt = json.loads(seg['includes'][0]['filter'])
        self.assertEqual(filt['logicalOperator'], 'AND')
        self.assertEqual(filt['children'][0]['logicalOperator'], 'OR')
        # FR-2.9: RUM frontend named per FR-2.10.
        self.assertEqual(len(frontends.calls), 1)
        self.assertEqual(frontends.calls[0]['frontendName'], 'meridian(t1234)-airport')
        self.assertEqual(frontends.calls[0]['type'], 'WEB_AGENTLESS')

    def test_stale_flow_cleanup_matches_the_exact_provider_key(self):
        mod = load_module(INDUSTRY_ENV)
        mod.upsert = lambda schema, value, matches: None
        deleted = []
        mod.delete_object = lambda schema, oid: deleted.append(oid)
        # One stale flow of THIS industry (must go) and one of an industry whose
        # slug is a prefix of another ('airport-x' vs 'airport') — must NOT go.
        mod.list_objects = lambda schema: [
            {'objectId': 'stale', 'value': {'name': 'meridian(t1234)-airport-Old',
                                            'kpiEvent': {'provider': 'meridian-t1234.airport'}}},
            {'objectId': 'other', 'value': {'name': 'meridian(t1234)-airport-x-Flow',
                                            'kpiEvent': {'provider': 'meridian-t1234.airport-x'}}},
        ]
        mod.platform_api = lambda method, path, body=None: (200, {'filterSegments': []})
        mod.provision_industry()
        self.assertEqual(deleted, ['stale'])

    def test_stale_flow_cleanup_spares_instance_scope_legacy_flows(self):
        # Review issue 2: when an uploaded industry's id equals the Helm
        # built-in industry's id (the bootstrap hook uploads that very block),
        # the instance-scope legacy flows "[Meridian <hash>] ..." carry the
        # IDENTICAL provider key. A provider-only match deletes them on every
        # upgrade (the next provision Job recreates them). The cleanup must
        # require the FR-2.10 name prefix too, so only industry-scope flows go.
        mod = load_module(INDUSTRY_ENV)
        mod.upsert = lambda schema, value, matches: None
        deleted = []
        mod.delete_object = lambda schema, oid: deleted.append(oid)
        mod.list_objects = lambda schema: [
            # This industry's stale flow (prefix + provider) — must go.
            {'objectId': 'stale', 'value': {'name': 'meridian(t1234)-airport-Old',
                                            'kpiEvent': {'provider': 'meridian-t1234.airport'}}},
            # Instance-scope legacy flow: same provider, NO industry prefix —
            # must survive.
            {'objectId': 'legacy', 'value': {'name': '[Meridian t1234] Passenger Journey',
                                             'kpiEvent': {'provider': 'meridian-t1234.airport'}}},
        ]
        mod.platform_api = lambda method, path, body=None: (200, {'filterSegments': []})
        mod.provision_industry()
        self.assertEqual(deleted, ['stale'])

    def test_deprovision_industry_matches_by_key_not_database(self):
        # Single industry: flows by exact provider, segment by exact name,
        # frontends by supplied ids.
        mod = load_module(INDUSTRY_ENV)
        deleted_flows = []
        deleted_segs = []
        deleted_rum = []
        mod.list_objects = lambda schema: [
            {'objectId': 'mine', 'value': {'name': 'meridian(t1234)-airport-Flow',
                                           'kpiEvent': {'provider': 'meridian-t1234.airport'}}},
            {'objectId': 'theirs', 'value': {'name': 'meridian(t1234)-bank-Flow',
                                             'kpiEvent': {'provider': 'meridian-t1234.bank'}}},
            # Review issue 2: instance-scope legacy flow carrying this
            # industry's provider when the ids coincide — must survive.
            {'objectId': 'legacy', 'value': {'name': '[Meridian t1234] Flow',
                                             'kpiEvent': {'provider': 'meridian-t1234.airport'}}},
        ]

        def fake_platform(method, path, body=None):
            if method == 'GET':
                return 200, {'filterSegments': [
                    {'uid': 'SEG-mine', 'name': 'meridian(t1234)-airport'},
                    {'uid': 'SEG-theirs', 'name': 'meridian(t1234)-bank'},
                ]}
            if method == 'DELETE' and path.startswith('/storage/filter-segments'):
                deleted_segs.append(path.rsplit('/', 1)[-1])
                return 204, None
            if method == 'DELETE' and path.startswith('/rum/v1/frontends'):
                deleted_rum.append(path.rsplit('/', 1)[-1])
                return 204, None
            raise AssertionError(path)

        mod.platform_api = fake_platform
        mod.delete_object = lambda schema, oid: deleted_flows.append(oid)
        os.environ['DT_RUM_FRONTEND_IDS'] = 'FRONTEND-1,FRONTEND-2'
        try:
            mod.deprovision_industry_objects()
        finally:
            os.environ.pop('DT_RUM_FRONTEND_IDS', None)
        self.assertEqual(deleted_flows, ['mine'])
        self.assertEqual(deleted_segs, ['SEG-mine'])
        self.assertEqual(sorted(deleted_rum), ['FRONTEND-1', 'FRONTEND-2'])

    def test_instance_scope_defaults_are_unchanged(self):
        mod = load_module()  # no DT_SCOPE / DT_INDUSTRY_ID
        self.assertEqual(mod.SCOPE, 'instance')
        self.assertEqual(mod.INDUSTRY_ID, '')
        spec = {'key': 'citizen', 'name': 'Citizen Journey', 'correlationID': 'citizen.id',
                'steps': [('Booked', 'citizen.booked')], 'kpiLabel': 'x', 'kpi': 'citizen.id',
                'kpiCalculation': 'lastEvent', 'kpiEventName': 'citizen.booked'}
        value = mod.flow_value(spec)
        self.assertTrue(value['name'].startswith('[Meridian t1234] '))
        self.assertEqual(value['steps'][0]['events'][0]['provider'], 'meridian-t1234.gtaa')
        self.assertEqual(value['kpiEvent']['provider'], 'meridian-t1234.gtaa')

    def test_main_dispatches_on_scope_and_action(self):
        calls = []
        mod = load_module(INDUSTRY_ENV)
        mod.provision_industry = lambda: calls.append('industry-provision')
        mod.deprovision_industry = lambda: calls.append('industry-deprovision')
        mod.main()
        os.environ['DT_ACTION'] = 'delete'
        # ACTION is captured at import time; re-load with the delete action.
        env2 = dict(INDUSTRY_ENV)
        env2['DT_ACTION'] = 'delete'
        mod2 = load_module(env2)
        mod2.provision_industry = lambda: calls.append('should-not-run')
        mod2.deprovision_industry = lambda: calls.append('industry-deprovision')
        mod2.main()
        self.assertEqual(calls, ['industry-provision', 'industry-deprovision'])

        # Unknown scope is fatal.
        mod3 = load_module({'DT_SCOPE': 'galaxy'})
        with self.assertRaises(SystemExit):
            mod3.main()


class TestResultReport(unittest.TestCase):
    """FR-2.5 (E2): the provisioner reports its own outcome to
    demo-control-api's internal endpoint (DT_RESULT_URL). Best-effort — a
    dead endpoint must never fail the Job."""

    def _start_sink(self):
        import threading
        import http.server
        import json as jsonlib
        received = {}

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get('Content-Length', 0) or 0)
                received['body'] = jsonlib.loads(self.rfile.read(n).decode() or '{}')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        srv = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, received

    def test_report_result_posts_to_dt_result_url(self):
        srv, received = self._start_sink()
        try:
            port = srv.server_address[1]
            mod = load_module({'DT_RESULT_URL': 'http://127.0.0.1:%d/internal/industries/airport/provisioning-result' % port})
            mod._report_result({'status': 'active', 'industry_id': 'airport', 'rum_frontend_id': 'rum-42'})
        finally:
            srv.shutdown()
        self.assertEqual(received['body']['status'], 'active')
        self.assertEqual(received['body']['rum_frontend_id'], 'rum-42')

    def test_report_result_failure_is_not_fatal(self):
        mod = load_module({'DT_RESULT_URL': 'http://127.0.0.1:1/unreachable'})
        mod._report_result({'status': 'active'})  # must not raise

    def test_no_result_url_is_a_noop(self):
        mod = load_module({})
        mod._report_result({'status': 'active'})  # must not raise

    def test_provision_industry_reports_active_with_frontend_id(self):
        srv, received = self._start_sink()
        try:
            port = srv.server_address[1]
            # No DT_INDUSTRY_CONFIG => no flow specs => no upsert network calls;
            # the two object-creating steps are stubbed below, the report is real.
            mod = load_module({
                'DT_RESULT_URL': 'http://127.0.0.1:%d/internal/industries/airport/provisioning-result' % port,
                'DT_INDUSTRY_ID': 'airport',
            })
            # Stub the object-creating steps; the reporting path is real.
            # (upsert is stubbed too: even an empty config derives default flow
            # specs, and _api_request would hit the network.)
            mod.upsert = lambda *args, **kwargs: None
            mod.list_objects = lambda *args, **kwargs: []
            mod.provision_industry_segment = lambda: None
            mod.provision_industry_rum_frontend = lambda: 'rum-42'
            mod.platform_api_raw = lambda method, path: (200, TAG_TEXT)
            mod.provision_industry()
        finally:
            srv.shutdown()
        self.assertEqual(received['body']['status'], 'active')
        self.assertEqual(received['body']['industry_id'], 'airport')
        self.assertEqual(received['body']['rum_frontend_id'], 'rum-42')
        # FR-7.6: the agentless tag settings ride the result report.
        self.assertEqual(received['body']['rum_tag'], TAG_TEXT)


class TestFrontendRetry(unittest.TestCase):
    """Probe 002 (2026-12-12, live tenant): the RUM frontend lifecycle has a
    ~20s Smartscape/indexing lag — DELETE right after CREATE 404s until the
    frontend is indexed, and a deleted frontendName stays occupied ("must be
    unique") for ~20s. The provisioner spans both windows with retries."""

    def _mod(self, **over):
        env = dict(BASE_ENV)
        env.update({'DT_INDUSTRY_ID': 'airport',
                    'DT_FRONTEND_DELETE_RETRY_DELAY_S': '0',
                    'DT_FRONTEND_REUSE_WAIT_S': '0'})
        env.update(over)
        return load_module(env)

    def test_delete_retries_until_indexed(self):
        mod = self._mod()
        calls = []

        def fake(method, path, body=None):
            calls.append((method, path))
            if method == 'DELETE':
                return (404, {'error': 'not found'}) if len(calls) < 3 else (204, '')
            raise AssertionError(path)

        mod.platform_api = fake
        self.assertTrue(mod._delete_frontend_with_retry('FRONTEND-1'))
        self.assertEqual(len(calls), 3)

    def test_delete_gives_up_after_configured_attempts(self):
        mod = self._mod(DT_FRONTEND_DELETE_ATTEMPTS='2')
        calls = []

        def fake(method, path, body=None):
            calls.append(method)
            return 404, {}

        mod.platform_api = fake
        self.assertFalse(mod._delete_frontend_with_retry('FRONTEND-1'))
        self.assertEqual(len(calls), 2)

    def test_create_retries_unique_violation_once(self):
        mod = self._mod()
        calls = []

        def fake(method, path, body=None):
            calls.append(body)
            if len(calls) == 1:
                return 400, {'error': 'The frontend name must be unique across the environment.'}
            return 201, {'frontendId': 'FRONTEND-9'}

        mod.platform_api = fake
        self.assertEqual(mod.provision_industry_rum_frontend(), 'FRONTEND-9')
        self.assertEqual(len(calls), 2)

    def test_create_gives_up_when_unique_violation_is_real(self):
        mod = self._mod()
        calls = []

        def fake(method, path, body=None):
            calls.append(body)
            return 400, {'error': 'must be unique'}

        mod.platform_api = fake
        self.assertIsNone(mod.provision_industry_rum_frontend())
        self.assertEqual(len(calls), 2)  # one wait-and-retry, then keep existing


class TestRumTagFetch(unittest.TestCase):
    """FR-7.6: the agentless tag settings for a freshly created frontend are
    fetched from the platform manual-insertion-tag endpoint (raw <script> body,
    not JSON) and reported to demo-control. Smartscape indexing lag can 404 a
    just-created id, so the fetch retries; exhaustion is best-effort ("" tag)."""

    def _mod(self, **over):
        env = dict(BASE_ENV)
        env.update({'DT_INDUSTRY_ID': 'airport',
                    'DT_RUM_TAG_FETCH_RETRY_DELAY_S': '0'})
        env.update(over)
        return load_module(env)

    def test_fetch_returns_tag_text_on_200(self):
        mod = self._mod()
        mod.platform_api_raw = lambda method, path: (200, '  ' + TAG_TEXT + '\n')
        self.assertEqual(mod._fetch_rum_tag('FRONTEND-1'), TAG_TEXT)

    def test_fetch_retries_until_indexed(self):
        mod = self._mod(DT_RUM_TAG_FETCH_ATTEMPTS='3')
        calls = []

        def fake(method, path):
            calls.append(path)
            return (404, 'not found') if len(calls) < 3 else (200, TAG_TEXT)

        mod.platform_api_raw = fake
        self.assertEqual(mod._fetch_rum_tag('FRONTEND-1'), TAG_TEXT)
        self.assertEqual(len(calls), 3)
        self.assertTrue(all(c == '/rum/v1/manualInsertionTags/javaScriptTag/FRONTEND-1' for c in calls))

    def test_fetch_exhaustion_is_best_effort_empty(self):
        mod = self._mod(DT_RUM_TAG_FETCH_ATTEMPTS='2')
        mod.platform_api_raw = lambda method, path: (500, 'boom')
        self.assertEqual(mod._fetch_rum_tag('FRONTEND-1'), '')

    def test_fetch_without_frontend_id_short_circuits(self):
        mod = self._mod()

        def boom(*args, **kwargs):
            raise AssertionError('must not hit the network without an id')

        mod.platform_api_raw = boom
        self.assertEqual(mod._fetch_rum_tag(None), '')
        self.assertEqual(mod._fetch_rum_tag(''), '')


class TestCleanupDeleteRetry(unittest.TestCase):
    """Review issue 4: cleanup DELETEs during industry deletion retry transient
    failures (408/429/5xx, transport errors) — the same bounded attempts x
    delay pattern as the RUM frontend path."""

    def _mod(self, **over):
        env = dict(BASE_ENV)
        env.update({'DT_INDUSTRY_ID': 'airport',
                    'DT_CLEANUP_DELETE_RETRY_DELAY_S': '0'})
        env.update(over)
        return load_module(env)

    def test_delete_object_retries_transient_then_succeeds(self):
        mod = self._mod(DT_CLEANUP_DELETE_ATTEMPTS='3')
        calls = []

        def fake(method, path, body=None):
            calls.append(path)
            return (429, {'error': 'rate limited'}) if len(calls) < 3 else (204, '')

        mod.api = fake
        mod.delete_object(mod.FLOW_SCHEMA, 'oid-1')  # must not raise
        self.assertEqual(len(calls), 3)

    def test_delete_object_permanent_failure_is_fatal_without_retry(self):
        mod = self._mod(DT_CLEANUP_DELETE_ATTEMPTS='3')
        calls = []

        def fake(method, path, body=None):
            calls.append(path)
            return 403, {'error': 'forbidden'}

        mod.api = fake
        with self.assertRaises(SystemExit):
            mod.delete_object(mod.FLOW_SCHEMA, 'oid-1')
        self.assertEqual(len(calls), 1)  # 403 is permanent — no retry

    def test_delete_object_retries_transport_errors(self):
        mod = self._mod(DT_CLEANUP_DELETE_ATTEMPTS='2')
        calls = []

        def fake(method, path, body=None):
            calls.append(path)
            if len(calls) < 2:
                raise OSError('connection reset')
            return 200, {}

        mod.api = fake
        mod.delete_object(mod.FLOW_SCHEMA, 'oid-1')
        self.assertEqual(len(calls), 2)

    def test_deprovision_segment_delete_retries_transient(self):
        mod = self._mod(DT_CLEANUP_DELETE_ATTEMPTS='3')
        mod.list_objects = lambda schema: []
        seg_calls = []

        def fake_platform(method, path, body=None):
            if method == 'GET':
                return 200, {'filterSegments': [
                    {'uid': 'SEG-mine', 'name': 'meridian(t1234)-airport'},
                    {'uid': 'SEG-theirs', 'name': 'meridian(t1234)-bank'},
                ]}
            seg_calls.append(path)
            return (500, {}) if len(seg_calls) < 2 else (204, '')

        mod.platform_api = fake_platform
        mod.deprovision_industry_objects()
        self.assertEqual(len(seg_calls), 2)  # 500 retried once, then 204


class TestFrontendIdCollection(unittest.TestCase):
    """Review issue 1: RUM frontends cannot be listed (the platform collection
    GET is 405 — spike 002 Q2), so demo-control-api's records are the only
    durable source of frontend ids. The instance-scope teardown sweep must
    collect them from the internal endpoint before the database goes away;
    industry scope must NOT collect (that would delete other industries'
    frontends — its ids arrive via DT_RUM_FRONTEND_IDS from the DELETE route)."""

    def _start_ids_sink(self, items):
        import threading
        import http.server
        import json as jsonlib
        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                payload = jsonlib.dumps({'items': items}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        srv = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        return srv, hits

    def _mod(self, extra_env):
        mod = load_module(extra_env)
        mod.list_objects = lambda schema: []
        frontend_deletes = []

        def fake_platform(method, path, body=None):
            if method == 'GET':
                return 200, {'filterSegments': []}
            if path.startswith('/rum/v1/frontends/'):
                frontend_deletes.append(path.rsplit('/', 1)[-1])
                return (204, '')
            raise AssertionError('unexpected platform call: %s %s' % (method, path))

        mod.platform_api = fake_platform
        return mod, frontend_deletes

    def test_instance_sweep_collects_and_deletes_frontends(self):
        items = [
            {'industry_id': 'airport', 'rum_frontend_id': 'FRONTEND-1'},
            {'industry_id': 'bank', 'rum_frontend_id': None},
            {'industry_id': 'city', 'rum_frontend_id': 'FRONTEND-2'},
        ]
        srv, hits = self._start_ids_sink(items)
        url = 'http://127.0.0.1:%d' % srv.server_address[1]
        mod, frontend_deletes = self._mod({'DT_DEMO_CONTROL_URL': url})
        mod.deprovision_industry_objects()
        # null ids filtered out; collection order preserved
        self.assertEqual(frontend_deletes, ['FRONTEND-1', 'FRONTEND-2'])
        self.assertEqual(hits, ['/internal/provisioning/rum-frontends'])

    def test_collection_failure_is_graceful(self):
        mod, frontend_deletes = self._mod({'DT_DEMO_CONTROL_URL': 'http://127.0.0.1:1'})
        mod.deprovision_industry_objects()  # must not raise — orphans are best-effort
        self.assertEqual(frontend_deletes, [])

    def test_industry_scope_never_collects(self):
        srv, hits = self._start_ids_sink(
            [{'industry_id': 'airport', 'rum_frontend_id': 'FRONTEND-1'}])
        url = 'http://127.0.0.1:%d' % srv.server_address[1]
        mod, frontend_deletes = self._mod(
            {'DT_DEMO_CONTROL_URL': url, 'DT_INDUSTRY_ID': 'airport'})
        mod.deprovision_industry_objects()
        self.assertEqual(frontend_deletes, [])  # industry scope deletes nothing it didn't bring
        self.assertEqual(hits, [])  # the collection endpoint is never queried

    def test_supplied_ids_skip_collection(self):
        srv, hits = self._start_ids_sink(
            [{'industry_id': 'x', 'rum_frontend_id': 'FRONTEND-1'}])
        url = 'http://127.0.0.1:%d' % srv.server_address[1]
        os.environ['DT_RUM_FRONTEND_IDS'] = 'FRONTEND-9'
        self.addCleanup(os.environ.pop, 'DT_RUM_FRONTEND_IDS', None)
        mod, frontend_deletes = self._mod({'DT_DEMO_CONTROL_URL': url})
        mod.deprovision_industry_objects()
        self.assertEqual(frontend_deletes, ['FRONTEND-9'])
        self.assertEqual(hits, [])  # supplied ids win; no collection round-trip


class IndustryConfigFetchTests(unittest.TestCase):
    """The industry Job fetches its config by URL: a single env var is capped
    at 128 KiB by Linux, and uploads may be up to 2 MiB."""

    def _sink(self, status, body):
        import threading
        import http.server
        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                payload = json.dumps(body).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        srv = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.shutdown)
        return 'http://127.0.0.1:%d/internal/provisioning/industries/airport/config' % srv.server_address[1], hits

    def test_fetches_a_config_larger_than_an_env_var_allows(self):
        big = {'id': 'airport', 'entities': {'passenger': {'initial': 'a', 'states': {'a': {}}, 'transitions': []}},
               'padding': 'x' * (200 * 1024)}
        url, hits = self._sink(200, big)
        mod = load_module({'DT_SCOPE': 'industry', 'DT_INDUSTRY_ID': 'airport',
                           'DT_INDUSTRY_CONFIG_URL': url, 'DT_CONFIG_FETCH_RETRY_DELAY_S': '0'})
        cfg = mod._load_industry_config()
        self.assertEqual(cfg['id'], 'airport')
        self.assertGreater(len(json.dumps(cfg)), 128 * 1024)
        self.assertEqual(hits, ['/internal/provisioning/industries/airport/config'])

    def test_removed_industry_fails_the_job_instead_of_deleting_flows(self):
        url, _ = self._sink(404, {'error': 'not found'})
        mod = load_module({'DT_SCOPE': 'industry', 'DT_INDUSTRY_ID': 'airport',
                           'DT_INDUSTRY_CONFIG_URL': url, 'DT_CONFIG_FETCH_RETRY_DELAY_S': '0'})
        with self.assertRaises(SystemExit):
            mod._load_industry_config()

    def test_unreachable_demo_control_is_fatal_after_retries(self):
        mod = load_module({'DT_SCOPE': 'industry', 'DT_INDUSTRY_ID': 'airport',
                           'DT_INDUSTRY_CONFIG_URL': 'http://127.0.0.1:1/x',
                           'DT_CONFIG_FETCH_ATTEMPTS': '2', 'DT_CONFIG_FETCH_RETRY_DELAY_S': '0'})
        with self.assertRaises(SystemExit):
            mod._load_industry_config()

    def test_env_json_still_works_without_a_url(self):
        mod = load_module({'DT_SCOPE': 'industry', 'DT_INDUSTRY_ID': 'airport',
                           'DT_INDUSTRY_CONFIG': json.dumps({'id': 'airport', 'entities': {}})})
        self.assertEqual(mod._load_industry_config()['id'], 'airport')


if __name__ == '__main__':
    unittest.main(verbosity=2)
