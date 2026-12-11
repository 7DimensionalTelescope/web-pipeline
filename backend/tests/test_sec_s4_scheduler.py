"""Queue endpoints: no unbounded page, actions refused by row status, read-only GET."""

from __future__ import annotations

import sqlite3

import pytest

from app.blueprints import scheduler as scheduler_bp

# The production schema, as in test_scheduler_pagination.py.
_SCHEMA = """
CREATE TABLE scheduler (
    "index" INTEGER PRIMARY KEY,
    config TEXT NOT NULL,
    "config_type" TEXT NOT NULL,
    input_type TEXT NOT NULL,
    is_ready INTEGER NOT NULL,
    priority INTEGER NOT NULL,
    readiness INTEGER NOT NULL,
    status TEXT NOT NULL,
    dependent_idx TEXT,
    pid INTEGER,
    "kwargs" TEXT,
    process_start TEXT,
    process_end TEXT,
    dispatch TEXT
);
"""

STATUSES = ["Ready", "Pending", "Processing", "Completed", "Failed", "Paused", "Stashed", "Rejected"]


@pytest.fixture()
def queue_db(tmp_path, monkeypatch):
    """One row per status; the row index is the status's position in STATUSES."""
    path = tmp_path / "scheduler.db"
    conn = sqlite3.connect(path)
    conn.executescript(_SCHEMA)
    conn.executemany(
        "INSERT INTO scheduler VALUES (?,?,'science','Daily',0,1,1,?,NULL,?,'[]','2026-12-11T01:00:00','','')",
        [(i, f"/data/config_{i}.yml", status, 4242) for i, status in enumerate(STATUSES)],
    )
    conn.commit()
    conn.close()
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(path))
    return path


def _row(path, index):
    conn = sqlite3.connect(path)
    try:
        return conn.execute('SELECT * FROM scheduler WHERE "index" = ?', (index,)).fetchone()
    finally:
        conn.close()


# Q-06: limit=all no longer builds the whole table in one response.


@pytest.mark.parametrize("token", ["all", "none", "unlimited", "ALL"])
def test_limit_all_is_a_400(client, queue_db, token):
    resp = client.get(f"/api/scheduler?limit={token}")
    assert resp.status_code == 400
    assert resp.get_json()["success"] is False


# L-1: GET opens the queue read-only and never creates it.


def test_get_does_not_create_a_missing_queue_db(client, tmp_path, monkeypatch):
    missing = tmp_path / "absent.db"
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(missing))
    resp = client.get("/api/scheduler?limit=0")
    assert resp.status_code == 500
    assert not missing.exists()


def test_get_opens_the_queue_db_read_only(client, queue_db, monkeypatch):
    opened = []
    real_connect = sqlite3.connect

    def spy_connect(database, *args, **kwargs):
        opened.append((str(database), kwargs.get("uri")))
        return real_connect(database, *args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", spy_connect)
    assert client.get("/api/scheduler?limit=1").status_code == 200
    assert opened == [(f"file:{queue_db}?mode=ro", True)]


# known-01: Rerun / Remove / Stash refuse a status that does not allow them.

RERUN_OK = {"Ready", "Completed", "Failed", "Rejected", "Paused", "Stashed"}
REMOVE_OK = set(STATUSES) - {"Processing"}
STASH_OK = {"Ready", "Pending", "Failed"}


@pytest.mark.parametrize("status", STATUSES)
def test_rerun_follows_the_status_table(auth_client, queue_db, status):
    index = STATUSES.index(status)
    before = _row(queue_db, index)
    resp = auth_client.post(f"/api/rerun-task?index={index}")
    after = _row(queue_db, index)
    if status in RERUN_OK:
        assert resp.status_code == 200, resp.data
        assert resp.get_json()["success"] is True
        assert after[7] == "Ready" and after[9] == 0 and after[10] == "['-overwrite']"
    else:
        assert resp.status_code == 409, resp.data
        assert status in resp.get_json()["error"]
        assert after == before


@pytest.mark.parametrize("status", STATUSES)
def test_remove_follows_the_status_table(auth_client, queue_db, status):
    index = STATUSES.index(status)
    before = _row(queue_db, index)
    resp = auth_client.post(f"/api/remove-task?index={index}")
    if status in REMOVE_OK:
        assert resp.status_code == 200, resp.data
        assert _row(queue_db, index) is None
    else:
        assert resp.status_code == 409, resp.data
        assert status in resp.get_json()["error"]
        assert _row(queue_db, index) == before


@pytest.fixture()
def fake_scheduler(monkeypatch):
    calls = []

    class FakeScheduler:
        stashed = 1

        def __init__(self, use_system_queue=False, **kwargs):
            assert use_system_queue is True

        def stash_tasks(self, configs=None, **kwargs):
            calls.append(configs)
            return FakeScheduler.stashed

    monkeypatch.setattr(scheduler_bp, "Scheduler", FakeScheduler)
    FakeScheduler.calls = calls
    return FakeScheduler


@pytest.mark.parametrize("status", STATUSES)
def test_stash_follows_the_status_table(auth_client, queue_db, fake_scheduler, status):
    index = STATUSES.index(status)
    resp = auth_client.post(f"/api/stash-task?index={index}")
    if status in STASH_OK:
        assert resp.status_code == 200, resp.data
        assert fake_scheduler.calls == [[f"/data/config_{index}.yml"]]
    else:
        assert resp.status_code == 409, resp.data
        assert status in resp.get_json()["error"]
        assert fake_scheduler.calls == []


def test_stash_that_changed_nothing_is_a_409(auth_client, queue_db, fake_scheduler):
    fake_scheduler.stashed = 0
    resp = auth_client.post(f"/api/stash-task?index={STATUSES.index('Ready')}")
    assert resp.status_code == 409
    assert resp.get_json()["error"]


@pytest.mark.parametrize("endpoint", ["/api/rerun-task", "/api/stash-task", "/api/remove-task"])
def test_unknown_index_is_a_404(auth_client, queue_db, fake_scheduler, endpoint):
    resp = auth_client.post(f"{endpoint}?index=999")
    assert resp.status_code == 404
    assert resp.get_json()["success"] is False
    assert fake_scheduler.calls == []


@pytest.mark.parametrize("endpoint", ["/api/rerun-task", "/api/remove-task"])
def test_the_status_guard_is_inside_the_write(auth_client, queue_db, monkeypatch, endpoint):
    """A check followed by a separate write lets the daemon claim the row in between."""
    statements = []
    real_connect = sqlite3.connect

    def spy_connect(*args, **kwargs):
        conn = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(sqlite3, "connect", spy_connect)
    auth_client.post(f"{endpoint}?index={STATUSES.index('Processing')}")
    writes = [s for s in statements if s.lstrip().upper().startswith(("UPDATE", "DELETE"))]
    assert writes and all("status IN" in s for s in writes)
