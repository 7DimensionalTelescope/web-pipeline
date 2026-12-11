"""POST /api/stale/refresh: a request file for the stale-sweep service.

The service drops a request that comes less than ``min_interval`` seconds after
the snapshot was written, and ignores one while it runs, so the endpoint
answers 429 and 409 instead of leaving a file that would be dropped.
"""

from __future__ import annotations

import json
import os

import pipeline.const
import pytest

from app.blueprints import stale as stale_bp


@pytest.fixture()
def sweep_dir(tmp_path, monkeypatch):
    directory = tmp_path / "stale_sweep"
    (directory / "request").mkdir(parents=True)
    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", str(directory))
    return directory


def _status(directory, **status):
    (directory / "status.json").write_text(json.dumps({"min_interval": 600, **status}))


def _snapshot(directory, age_seconds):
    path = directory / "stale_sweep.db"
    path.touch()
    mtime = path.stat().st_mtime - age_seconds
    os.utime(path, (mtime, mtime))


def _requests(directory):
    return os.listdir(directory / "request")


def test_refresh_needs_a_session(client, sweep_dir):
    assert client.post("/api/stale/refresh").status_code == 401
    assert _requests(sweep_dir) == []


def test_refresh_is_post_only(auth_client, sweep_dir):
    assert auth_client.get("/api/stale/refresh").status_code == 405


def test_refresh_when_not_configured_is_503(auth_client, monkeypatch):
    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", None)
    assert auth_client.post("/api/stale/refresh").status_code == 503


def test_refresh_while_a_sweep_runs_is_409(auth_client, sweep_dir):
    _snapshot(sweep_dir, age_seconds=3600)
    _status(sweep_dir, state="running", started_at="2026-12-10T04:00:00+00:00", trigger="schedule")
    assert auth_client.post("/api/stale/refresh").status_code == 409
    assert _requests(sweep_dir) == []


def test_refresh_too_soon_is_429(auth_client, sweep_dir):
    _snapshot(sweep_dir, age_seconds=100)
    _status(sweep_dir, state="idle", status="ok")
    resp = auth_client.post("/api/stale/refresh")
    assert resp.status_code == 429
    retry_after = resp.get_json()["retry_after"]
    assert 495 <= retry_after <= 500
    assert resp.headers["Retry-After"] == str(retry_after)
    assert _requests(sweep_dir) == []


@pytest.mark.parametrize("age_seconds", [None, 601])
def test_refresh_leaves_one_empty_request_file(auth_client, sweep_dir, age_seconds):
    if age_seconds is not None:
        _snapshot(sweep_dir, age_seconds)
        _status(sweep_dir, state="idle", status="failed", message="boom")
    resp = auth_client.post("/api/stale/refresh")
    assert resp.status_code == 202
    assert resp.get_json() == {"success": True}
    names = _requests(sweep_dir)
    assert len(names) == 1
    assert names[0].startswith("request-") and names[0][len("request-"):].isdigit()
    assert (sweep_dir / "request" / names[0]).stat().st_size == 0
    assert sorted(os.listdir(sweep_dir)) == sorted(
        ["request"] + (["stale_sweep.db", "status.json"] if age_seconds else [])
    )


def test_refresh_after_an_interrupted_sweep_is_accepted(auth_client, sweep_dir, monkeypatch):
    def kill(pid, signal):
        raise ProcessLookupError

    monkeypatch.setattr(stale_bp.os, "kill", kill)
    _snapshot(sweep_dir, age_seconds=3600)
    _status(sweep_dir, state="running", pid=4321, started_at="2026-12-10T04:00:00+00:00", trigger="schedule")
    assert auth_client.post("/api/stale/refresh").status_code == 202


def test_second_refresh_while_one_is_pending_is_409(auth_client, sweep_dir):
    _snapshot(sweep_dir, age_seconds=3600)
    _status(sweep_dir, state="idle", status="ok")
    assert auth_client.post("/api/stale/refresh").status_code == 202
    assert auth_client.post("/api/stale/refresh").status_code == 409
    assert len(_requests(sweep_dir)) == 1


@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "cross-site"},
    {"Origin": "https://evil.snu.ac.kr"},
])
def test_refresh_from_another_origin_is_refused(auth_client, sweep_dir, headers):
    resp = auth_client.post("/api/stale/refresh", headers=headers)
    assert resp.status_code == 403
    assert _requests(sweep_dir) == []


@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "same-origin", "Origin": "http://localhost"},
    {},
])
def test_refresh_from_the_same_origin_with_a_session_is_accepted(auth_client, sweep_dir, headers):
    assert auth_client.post("/api/stale/refresh", headers=headers).status_code == 202
    assert len(_requests(sweep_dir)) == 1


def test_refresh_with_an_oversized_body_is_413(auth_client, sweep_dir):
    resp = auth_client.post("/api/stale/refresh", data=b"x" * (64 * 1024 + 1))
    assert resp.status_code == 413
    assert _requests(sweep_dir) == []


def test_refresh_write_error_has_a_generic_body(auth_client, sweep_dir):
    (sweep_dir / "request").rmdir()
    resp = auth_client.post("/api/stale/refresh")
    assert resp.status_code == 500
    assert resp.get_json() == {"success": False, "error": "The request could not be written."}


def test_refresh_when_the_pipeline_lacks_the_constant_is_503(auth_client, monkeypatch):
    monkeypatch.delattr(pipeline.const, "STALE_SWEEP_DIR")
    assert auth_client.post("/api/stale/refresh").status_code == 503
