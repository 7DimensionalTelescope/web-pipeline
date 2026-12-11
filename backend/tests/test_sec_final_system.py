"""Review fixes on the system blueprint: 500 bodies without exception text (auth-07)."""

from __future__ import annotations

import sys

from app import metrics_history
from app.blueprints import system

LEAK = "/abs/secret/path/leaked"


def _raise(*_a, **_k):
    raise OSError(2, "No such file or directory", LEAK)


def test_pipeline_log_eloop_body_has_no_path(client, tmp_path, monkeypatch):
    log = tmp_path / "log"
    log.mkdir()
    (tmp_path / "s").write_text("secret")
    link = log / "z_monitor_1"
    link.symlink_to(tmp_path / "s")
    monkeypatch.setattr(system.glob, "glob", lambda _p: [str(link)])
    monkeypatch.setattr(system, "resolve_existing_path", lambda p, roots=None: p)
    resp = client.get("/api/pipeline-log")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


def test_service_log_500_body_has_no_path(client, monkeypatch):
    monkeypatch.setattr(system, "open", _raise, raising=False)
    resp = client.get("/api/service-log")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


def test_status_history_500_body_has_no_exception_text(client, monkeypatch):
    monkeypatch.setattr(metrics_history, "history", _raise)
    resp = client.get("/api/status-history")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


def test_filter_definitions_500_body_has_no_exception_text(client, monkeypatch):
    monkeypatch.setitem(sys.modules, "pipeline.const.observation", None)
    resp = client.get("/api/filter-definitions")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


def test_inst_log_500_body_has_no_exception_text(client, monkeypatch):
    monkeypatch.setattr(system.glob, "glob", _raise)
    resp = client.get("/api/inst-log")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}
