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

    def pytest_sessionfinish(self, session, exitstatus):
        data = {'version': 1, 'exit': int(exitstatus), 'rejected': self.rejected, 'marked': self.marked,
                'items': self.items, 'deselected': sorted(set(self.unselected.values()))}
        self.path.write_text(json.dumps(data, separators=(',', ':')), encoding='utf-8')


def pytest_configure(config):
    config.pluginmanager.register(Reporter(Path(os.environ['DL_PYTEST_REVISION_REPORT'])))
