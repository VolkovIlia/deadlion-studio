#!/usr/bin/env bash
# Prepare the resource controllers for the ordinary non-root systemd user
# manager on a disposable GitHub-hosted runner. Do not weaken the sandbox.
set -euo pipefail

test "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs
uid=$(id -u)
unit="user@$uid.service"

has_controllers() {
    local group controller
    group=$(systemctl show "$unit" --property=ControlGroup --value)
    [[ "$group" == /* ]] && test -r "/sys/fs/cgroup$group/cgroup.controllers" || return 1
    for controller in cpu memory pids; do
        grep -qw "$controller" "/sys/fs/cgroup$group/cgroup.controllers" || return 1
    done
}

sudo loginctl enable-linger "$USER"
if ! has_controllers; then
    # Prefer the live resource-control update, where systemd supports it.
    if sudo systemctl set-property --runtime "$unit" 'Delegate=cpu memory pids'; then
        systemctl --user daemon-reload
    fi
fi
if ! has_controllers; then
    # Older systemd versions may need a unit drop-in and manager restart.
    # Never restart a user manager which owns this running CI process.
    if grep -Fq "/$unit/" /proc/self/cgroup; then
        echo "Cannot safely restart the user manager containing this runner" >&2
        exit 1
    fi
    dir="/run/systemd/system/$unit.d"
    sudo mkdir -p "$dir"
    printf '[Service]\nDelegate=cpu memory pids\n' | sudo tee "$dir/50-deadlion-ci-delegate.conf" >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl restart "$unit"
fi
systemctl --user daemon-reload
if ! has_controllers; then
    echo "Required cgroup v2 controllers were not delegated" >&2
    systemctl show "$unit" --property=Delegate --property=ControlGroup >&2
    exit 1
fi
systemctl --user --no-pager status --lines=0 >/dev/null || true
echo "Delegated CPU, memory and PID controllers; live resource-limit probe remains required."
