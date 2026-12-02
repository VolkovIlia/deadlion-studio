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

# Controller availability at the manager's own cgroup is not evidence that
# its children have those controllers enabled. Always install the delegation
# override and restart the manager, even when its bus is already responsive.
if grep -Fq "/$unit/" /proc/self/cgroup; then
    echo "Cannot safely restart the user manager containing this runner" >&2
    exit 1
fi
dir="/run/systemd/system/$unit.d"
sudo mkdir -p "$dir"
printf '[Service]\nDelegate=cpu memory pids\nCPUAccounting=yes\nMemoryAccounting=yes\nTasksAccounting=yes\n' |
    sudo tee "$dir/90-deadlion-ci-delegate.conf" >/dev/null
sudo systemctl daemon-reload
sudo loginctl enable-linger "$USER"

restarted=false
for attempt in 1 2 3 4; do
    sudo systemctl reset-failed "$unit" "$runtime_unit" || true
    if sudo systemctl start "$runtime_unit" &&
       sudo systemctl restart "$unit"; then
        for poll in {1..10}; do
            if manager_ready; then
                restarted=true
                break 2
            fi
            sleep 1
        done
    fi
    diagnostics
    sleep "$attempt"
done
if ! "$restarted"; then
    echo "Required cgroup v2 controllers or user manager unavailable" >&2
    diagnostics
    exit 1
fi

systemctl --user daemon-reload
# Persist controller activation in the user manager's application slice.
# The transient services used by the production sandbox are placed here.
systemctl --user start app.slice
systemctl --user set-property --runtime app.slice CPUAccounting=yes MemoryAccounting=yes TasksAccounting=yes
# Check the actual kernel files from inside a non-root transient service,
# rather than accepting a systemd property or parent controller list.
if ! systemd-run --user --wait --collect --pipe --quiet \
    -p CPUQuota=100% -p MemoryMax=64M -p MemorySwapMax=0 -p TasksMax=32 /bin/sh -ec '
    group=$(sed -n "s/^0:://p" /proc/self/cgroup)
    test -n "$group"
    root="/sys/fs/cgroup$group"
    for file in cpu.max memory.max memory.swap.max pids.max; do
        printf "%s: " "$file"
        cat "$root/$file"
    done
    read -r quota period < "$root/cpu.max"
    test "$quota" != max && test "$quota" -le "$period"
    test "$(cat "$root/memory.max")" -le 67108864
    test "$(cat "$root/memory.swap.max")" = 0
    test "$(cat "$root/pids.max")" -le 32
'; then
    diagnostics
    group=$(systemctl show "$unit" --property=ControlGroup --value)
    for cg in "/sys/fs/cgroup$group" "/sys/fs/cgroup$group/app.slice"; do
        for file in cgroup.controllers cgroup.subtree_control cgroup.type; do
            printf '%s: ' "$cg/$file" >&2
            cat "$cg/$file" >&2 || true
        done
    done
    exit 1
fi
echo "Verified delegated CPU, memory, swap and PID limits in a non-root transient service."
