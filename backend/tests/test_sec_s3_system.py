"""Security package s3, system blueprint: /api/pipeline-log, /api/service-log
and /api/service-status (finding files-01, observations O7 and O8).

Hermetic: the glob, the allowlist roots, the fixed log path and systemctl are
all redirected; nothing on the host is read or run.
"""

from __future__ import annotations

import builtins
import os
import subprocess

import pytest

from app import utils
from app.blueprints import system

SECRET = "SDT_SECRET_KEY=hunter2"


@pytest.fixture()
def logdir(tmp_path, monkeypatch):
    log = tmp_path / "log"
    log.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    secret = outside / "secret.env"
    secret.write_text(SECRET + "\n")
    real = log / "2026-12-08_17-23-46_monitor_1.log"
    real.write_text("real monitor line\n")
    os.utime(real, (1_000_000, 1_000_000))  # older than the planted link's target
    monkeypatch.setattr(utils, "ALLOWED_READ_ROOTS", [str(log) + os.sep])
    return {"log": log, "secret": secret, "real": real}


def _glob_returns(monkeypatch, paths):
    monkeypatch.setattr(system.glob, "glob", lambda _pattern: [str(p) for p in paths])


def test_pipeline_log_drops_a_symlink_out_of_the_roots(client, logdir, monkeypatch):
    link = logdir["log"] / "z_monitor_1"
    link.symlink_to(logdir["secret"])
    _glob_returns(monkeypatch, [logdir["real"], link])
    body = client.get("/api/pipeline-log").get_data(as_text=True)
    assert SECRET not in body
    assert "real monitor line" in body


def test_pipeline_log_does_not_follow_a_symlink_swapped_in_after_the_check(client, logdir, monkeypatch):
    link = logdir["log"] / "z_monitor_1"
    link.symlink_to(logdir["secret"])
    _glob_returns(monkeypatch, [link])
    monkeypatch.setattr(system, "resolve_existing_path", lambda p: p)
    resp = client.get("/api/pipeline-log")
    assert resp.status_code == 500
    assert SECRET not in resp.get_data(as_text=True)


def _big_log(path, n_lines, width=100):
    with open(path, "w") as f:
        for i in range(n_lines):
            f.write(f"line {i:07d} ".ljust(width - 1, "x") + "\n")


def test_pipeline_log_serves_a_bounded_tail(client, logdir, monkeypatch):
    _big_log(logdir["real"], 20_000)  # 2,000,000 bytes
    _glob_returns(monkeypatch, [logdir["real"]])
    content = client.get("/api/pipeline-log").get_json()["content"]
    assert len(content) <= system.LOG_TAIL_BYTES
    assert content.startswith("line ")  # cut at a line boundary
    assert content.endswith(f"line {19_999:07d} ".ljust(99, "x") + "\n")


def test_service_log_serves_a_bounded_tail(client, tmp_path, monkeypatch):
    log = tmp_path / "pipeline-trigger.log"
    _big_log(log, 500, width=4000)  # 2,000,000 bytes in 500 lines
    real_open = builtins.open

    def fake_open(path, mode="r", *args, **kwargs):
        assert path == "/var/log/pipeline-trigger.log"
        return real_open(log, mode, *args, **kwargs)

    monkeypatch.setattr(system, "open", fake_open, raising=False)
    content = client.get("/api/service-log").get_json()["content"]
    assert len(content) <= system.LOG_TAIL_BYTES
    assert content.startswith("line ")
    assert content.endswith(f"line {499:07d} ".ljust(3999, "x") + "\n")


def test_service_status_has_a_timeout(client, monkeypatch):
    seen = {}

    def fake_check_output(argv, **kwargs):
        seen.update(kwargs)
        raise subprocess.TimeoutExpired(argv, kwargs.get("timeout"))

    monkeypatch.setattr(system.subprocess, "check_output", fake_check_output)
    monkeypatch.setitem(system._service_status_cache, "value", None)
    resp = client.get("/api/service-status")
    assert seen.get("timeout") and seen["timeout"] <= 10
    assert resp.status_code == 200
    assert resp.get_data(as_text=True).startswith("error:")
