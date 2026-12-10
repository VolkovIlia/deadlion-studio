import json
from pathlib import Path
import runpy
import subprocess
import sys
import time

import pytest


RUNNER = runpy.run_path(str(Path(__file__).resolve().parents[1] / "plugins/deadlion/omp/dl-omp"))


def test_collect_result_can_arrive_without_a_ui_notification(tmp_path):
    path = tmp_path / "operation.json"
    identifier = "00000000-0000-0000-0000-000000000001"
    result = {"status": "NOT VERIFIED", "operation": {"id": identifier, "state": "PENDING"}}
    pending = {"task": "task", "state": "PENDING"}
    path.write_text(json.dumps({"id": identifier, "result": result}))

    notice = RUNNER["collect_response"](path, identifier, None)

    assert RUNNER["collected"](notice, pending, pending, identifier) == (
        f"/deadlion operation collect {identifier}", identifier,
    )
    with pytest.raises(ValueError, match="different operation"):
        RUNNER["collect_response"](path, "other", result)


def test_legacy_collect_keeps_its_notification_when_there_is_no_result_file(tmp_path):
    notice = {"status": "NOT VERIFIED"}
    assert RUNNER["collect_response"](tmp_path / "operation.json", "operation", notice) is notice


@pytest.mark.parametrize("notifications", [False, True])
def test_supervisor_collects_without_relying_on_rpc_ui_events(tmp_path, notifications):
    mock = """
import json
from pathlib import Path
import sys

def send(**event):
    print(json.dumps(event), flush=True)

path = Path(sys.argv[1])
operation = "00000000-0000-0000-0000-000000000001"
pending = {"state": "PENDING", "task": "task", "report": {"operation": {"state": "PENDING", "id": operation}}}
collects = 0
notifications = sys.argv[2] == "True"
send(type="ready")
for line in sys.stdin:
    request = json.loads(line)
    identifier = request["id"]
    if request["type"] == "get_available_commands":
        send(type="response", id=identifier, data={"commands": [{"name": "deadlion"}]})
        continue
    if request["message"] == "Verify":
        path.write_text(json.dumps(pending))
        send(type="prompt_result", id=identifier, status="completed", agentInvoked=True, sessionSettled=True)
        continue
    assert request["message"] == "/deadlion operation collect " + operation
    collects += 1
    result = {"status": "NOT VERIFIED"}
    if collects == 1:
        result["operation"] = pending["report"]["operation"]
    else:
        path.write_text(json.dumps({"state": "INCOMPLETE", "task": "task", "reason": "collected refusal"}))
    path.with_name("operation.json").write_text(json.dumps({"id": operation, "result": result}))
    if notifications:
        for _ in range(2):
            send(type="extension_ui_request", method="notify", message=json.dumps(result))
    send(type="prompt_result", id=identifier, status="completed", agentInvoked=False)
"""
    verdict_path = tmp_path / "verdict.json"
    with subprocess.Popen([sys.executable, "-c", mock, str(verdict_path), str(notifications)],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as omp:
        try:
            assert RUNNER["supervise"](omp, verdict_path, "Verify", time.monotonic() + 5) == {
                "state": "INCOMPLETE", "task": "task", "reason": "collected refusal",
            }
        finally:
            omp.stdin.close()
