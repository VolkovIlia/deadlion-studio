#!/usr/bin/env bash
# Prepare the resource controllers for the ordinary non-root systemd user
# manager on a disposable GitHub-hosted runner. Do not weaken the sandbox.
set -euo pipefail

test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
uid=$(id -u)
unit="user@$uid.service"
runtime_unit="user-runtime-dir@$uid.service"

has_controllers() {
    local group controller
    group=$(systemctl show "$unit" --property=ControlGroup --value) || return 1
    [[ "$group" == /* ]] && test -r "/sys/fs/cgroup$group/cgroup.controllers" || return 1
    for controller in cpu memory pids; do
        grep -qw "$controller" "/sys/fs/cgroup$group/cgroup.controllers" || return 1
    done
}

manager_ready() {
    systemctl is-active --quiet "$unit" &&
        timeout 10s systemctl --user show-environment >/dev/null 2>&1 &&
        has_controllers
}

diagnostics() {
    sudo systemctl --no-pager status "$unit" "$runtime_unit" >&2 || true
    sudo journalctl --no-pager -b -u "$unit" -u "$runtime_unit" -n 80 >&2 || true
    systemctl show "$unit" --property=Delegate --property=ControlGroup >&2 || true
}

sudo loginctl enable-linger "$USER"
if ! manager_ready; then
    # DelegateControllers is not writable through set-property on the
    # systemd shipped by Ubuntu 22.04. A unit drop-in works on that release.
    # Never restart a user manager which owns this running CI process.
    if grep -Eq "/$unit(/|$)" /proc/self/cgroup; then
        echo "Cannot safely restart the user manager containing this runner" >&2
        exit 1
    fi
    dir="/run/systemd/system/$unit.d"
    sudo mkdir -p "$dir"
    printf '[Service]\nDelegate=cpu memory pids\n' | sudo tee "$dir/50-deadlion-ci-delegate.conf" >/dev/null
    sudo systemctl daemon-reload
    # Linger and a manager restart can race with the runtime-directory unit
    # and user bus on a cold hosted runner. Retry setup only, not the tests
    # or the actual resource-limit assertion.
    for attempt in 1 2 3 4; do
        if manager_ready; then break; fi
        if (( attempt > 1 )); then
            sudo systemctl reset-failed "$unit" "$runtime_unit" || true
        fi
        if sudo systemctl start "$runtime_unit" &&
           sudo systemctl restart "$unit"; then
            for poll in {1..10}; do
                if manager_ready; then break 2; fi
                sleep 1
            done
        else
            diagnostics
        fi
        sleep "$attempt"
    done
fi
if ! manager_ready; then
    echo "Required cgroup v2 controllers or user manager unavailable" >&2
    diagnostics
    exit 1
fi
systemctl --user daemon-reload
echo "Delegated CPU, memory and PID controllers; live resource-limit probe remains required."
