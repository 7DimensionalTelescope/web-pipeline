"""Review fixes on the queue endpoints: 500 bodies without exception text (auth-07), and the
write connections wait for the daemon's lock as long as the pipeline's Scheduler (30 s)."""

from __future__ import annotations

import sqlite3

import pytest

from app.blueprints import scheduler as scheduler_bp

LEAK = "/abs/secret/path/leaked"


def test_get_sqlite_error_body_has_no_sqlite_text(client, tmp_path, monkeypatch):
    bad = tmp_path / "scheduler.db"
    bad.write_bytes(b"this is not a sqlite database" * 100)
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(bad))
    resp = client.get("/api/scheduler?limit=0")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Database error"}


def test_get_other_error_body_has_no_exception_text(client, tmp_path, monkeypatch):
    db = tmp_path / "scheduler.db"
    sqlite3.connect(db).close()

    def boom(*_a, **_k):
        raise RuntimeError(LEAK)

    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(db))
    monkeypatch.setattr(scheduler_bp, "_aggregate_counts", boom)
    resp = client.get("/api/scheduler?limit=0")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


@pytest.mark.parametrize("route", ["/api/rerun-task", "/api/remove-task"])
def test_write_actions_wait_30_s_for_the_queue_lock(auth_client, tmp_path, monkeypatch, route):
    db = tmp_path / "scheduler.db"
    conn = sqlite3.connect(db)
    conn.execute('CREATE TABLE scheduler ("index" INTEGER PRIMARY KEY, config TEXT, status TEXT, readiness INTEGER, '
                 'is_ready INTEGER, pid INTEGER, process_start TEXT, process_end TEXT, kwargs TEXT)')
    conn.execute("INSERT INTO scheduler VALUES (1, '/data/c.yml', 'Failed', 0, 0, 0, '', '', '[]')")
    conn.commit()
    conn.close()
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(db))
    real_connect = sqlite3.connect
    timeouts = []

    def spy(database, *args, **kwargs):
        if "mode=rw" in str(database):
            timeouts.append(kwargs.get("timeout"))
        return real_connect(database, *args, **kwargs)

    monkeypatch.setattr(scheduler_bp.sqlite3, "connect", spy)
    resp = auth_client.post(route, query_string={"index": "1"})
    assert resp.status_code == 200
    assert timeouts and all(t >= 30 for t in timeouts), timeouts
