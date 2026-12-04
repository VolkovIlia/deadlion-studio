"""Controller-injected pytest plugin. Console output is not test identity or evidence."""
import dis
import json
import os
from pathlib import Path

import pytest


def definition(item):
    if not isinstance(item, pytest.Function) or not item.originalname:
        raise ValueError(f'unsupported pytest item: {item.nodeid}')
    file = item.path.relative_to(item.config.invocation_params.dir).as_posix()
    classes = [parent.name for parent in item.listchain() if isinstance(parent, pytest.Class)]
    return '::'.join([file, *classes, item.originalname])


def assert_span(item, call):
    error = call.excinfo
    if error is None or not error.errisinstance(AssertionError):
        return None
    tb = error.value.__traceback__
    while tb.tb_next:
        tb = tb.tb_next
    code = tb.tb_frame.f_code
    if code.co_name != item.originalname or Path(code.co_filename) != item.path:
        return None
    instruction = next((i for i in dis.get_instructions(code) if i.offset == tb.tb_lasti), None)
    pos = getattr(instruction, 'positions', None)
    if pos and instruction.opname == 'RAISE_VARARGS':
        return [pos.lineno, pos.col_offset, pos.end_lineno, pos.end_col_offset]


class Reporter:
    def __init__(self, path):
        self.path = path
        self.items = {}
        self.rejected = None
        self.marked = None
        self.unselected = {}
        self.collection = None

    def pytest_collectreport(self, report):
        if not report.passed:
            self.rejected = f'unsuccessful collection: {report.nodeid}'

    def pytest_itemcollected(self, item):
        if item.nodeid in self.unselected:
            self.rejected = f'duplicate collected node ID: {item.nodeid}'
        self.unselected[item.nodeid] = definition(item)

    def pytest_collection_finish(self, session):
        config = session.config
        approved = config.invocation_params.args
        if any(target in approved for target in config.args) and any(target not in approved for target in config.args):
            self.rejected = 'configuration expanded the approved pytest targets'
        if config.getoption('runxfail', default=False):
            self.rejected = 'xfail handling disabled'
        for item in session.items:
            name = definition(item)
            if self.unselected.pop(item.nodeid, None) != name:
                self.rejected = f'changed or repeated collected node: {item.nodeid}'
            if any(item.get_closest_marker(kind) for kind in ('skip', 'skipif', 'xfail')):
                self.marked = name
            self.items[item.nodeid] = {'definition': name, 'phases': {}}

    @pytest.hookimpl(hookwrapper=True, tryfirst=True)
    def pytest_runtest_makereport(self, item, call):
        result = yield
        report = result.get_result()
        record = self.items[item.nodeid]
        phases = record['phases']
        if report.when in phases or hasattr(report, 'wasxfail'):
            self.rejected = f'repeated phase or xfail: {item.nodeid}'
        phases[report.when] = report.outcome
        if report.when == 'call' and report.failed:
            if call.excinfo and not call.excinfo.errisinstance(ImportError):
                record['failedCall'] = True
            record['assertSpan'] = assert_span(item, call)

    @pytest.hookimpl(optionalhook=True)
    def pytest_configure_node(self, node):
        # Before xdist restores project imports, pin the same runner and
        # reporter the controller loaded. Neither may resolve to /work.
        packages = str(Path(pytest.__file__).resolve().parent.parent)
        verifier = str(Path(__file__).resolve().parent)
        node.gateway.remote_exec(
            f'import sys\nsys.path[:0] = [{verifier!r}, {packages!r}]\n'
            'import pytest, pytest_revision_report\n'
        ).waitclose()

    @pytest.hookimpl(optionalhook=True)
    def pytest_testnodedown(self, node, error):
        data = getattr(node, 'workeroutput', {}).get('deadlion_report')
        if error or not data:
            self.rejected = 'pytest worker crashed or returned no structured report'
            return
        self.rejected = self.rejected or data['rejected']
        self.marked = self.marked or data['marked']
        items = data['items']
        if data['exit'] not in (0, 1, 5) or data['exit'] == 5 and items:
            self.rejected = f"unexpected pytest worker exit: {data['exit']}"
        if data['exit'] == 1 and not any('failed' in row['phases'].values() for row in items.values()):
            self.rejected = 'pytest worker failed outside reported test phases'
        definitions = {key: record['definition'] for key, record in items.items()}
        collection = (definitions, data['deselected'])
        if self.collection is None:
            self.collection = collection
            self.items = items
            return
        if self.collection != collection:
            self.rejected = 'pytest workers collected different nodes'
            return
        for key, record in items.items():
            if not record['phases']:
                continue
            if self.items[key]['phases']:
                self.rejected = f'repeated execution across pytest workers: {key}'
            self.items[key] = record

    def pytest_sessionfinish(self, session, exitstatus):
        data = {'version': 1, 'exit': int(exitstatus), 'rejected': self.rejected, 'marked': self.marked,
                'items': self.items, 'deselected': sorted(set(self.unselected.values()))}
        if getattr(session.config, '_deadlion_serial_node', None):
            data['workerPolicy'] = {'mode': 'serial', 'workers': 0, 'node': session.config._deadlion_serial_node}
            if self.collection is not None or list(self.items) != [session.config._deadlion_serial_node]:
                data['rejected'] = 'bound serial invariant did not execute its exact node'
        if hasattr(session.config, 'workeroutput'):
            session.config.workeroutput['deadlion_report'] = data
            return
        if self.collection is not None:
            data['deselected'] = self.collection[1]
        self.path.write_text(json.dumps(data, separators=(',', ':')), encoding='utf-8')


def pytest_configure(config):
    config.pluginmanager.register(Reporter(Path(os.environ['DL_PYTEST_REVISION_REPORT'])))


def pytest_load_initial_conftests(early_config, parser):
    node = os.environ.get('DL_PYTEST_SERIAL_NODE')
    if not node or not early_config.pluginmanager.hasplugin('xdist'):
        return
    # Parse the grant, not the merged pytest.ini/environment arguments. Let
    # pytest recognize compact flags, response files and plugin option values.
    grant = parser.parse_known_args(early_config.invocation_params.args)
    if (grant.numprocesses is None and grant.dist == 'no' and not grant.distload
            and not grant.tx and not grant.px and grant.maxprocesses is None
            and not any(value.startswith('addopts=') for value in grant.override_ini or ())):
        early_config._deadlion_bound_node = node


@pytest.hookimpl(hookwrapper=True, tryfirst=True)
def pytest_cmdline_main(config):
    # xdist resolves auto and starts gateways after this hook's wrapper enters.
    node = getattr(config, '_deadlion_bound_node', None)
    if node and config.args == [node] and not hasattr(config, 'workerinput'):
        config.option.numprocesses = 0
        config._deadlion_serial_node = node
    yield
