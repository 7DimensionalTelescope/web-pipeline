"""app.utils.read_proc_status -- used by the dashboard's process panel."""

from __future__ import annotations

import os
import sys

import pytest

from app.utils import ProcStatus, read_proc_status

pytestmark = pytest.mark.skipif(
    not sys.platform.startswith("linux") or not os.path.isdir("/proc"),
    reason="read_proc_status reads /proc, which only exists on Linux",
)


def _free_pid():
    """A pid that is not in use. /proc/<pid> must not exist for it."""
    for pid in range(4_000_000, 4_000_100):
        if not os.path.exists(f"/proc/{pid}"):
            return pid
    pytest.skip("could not find an unused pid")


def test_live_pid_returns_a_populated_status():
    status = read_proc_status(os.getpid())

    assert isinstance(status, ProcStatus)
    assert status.pid == os.getpid()
    # e.g. "R (running)" / "S (sleeping)"
    assert isinstance(status.state, str) and status.state
    assert isinstance(status.threads, int) and status.threads >= 1
    assert isinstance(status.vmrss_kb, int) and status.vmrss_kb > 0


def test_status_is_immutable():
    """ProcStatus is a frozen dataclass; callers must not mutate the snapshot."""
    status = read_proc_status(os.getpid())
    with pytest.raises(Exception):
        status.pid = 1  # type: ignore[misc]


def test_nonexistent_pid_returns_none():
    assert read_proc_status(_free_pid()) is None


def test_negative_and_zero_pids_return_none():
    assert read_proc_status(-1) is None
    assert read_proc_status(0) is None


def test_pid_1_is_readable_or_cleanly_none():
    """Init always exists, but in a restricted container /proc may be masked;
    either way the function must never raise."""
    status = read_proc_status(1)
    assert status is None or isinstance(status, ProcStatus)
