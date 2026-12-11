"""Security patch s1: the site's Postgres sessions and the v1 reader (Q-02, Q-03)."""

import os
from contextlib import contextmanager


def test_postgres_sessions_are_read_only_and_time_bounded():
    import app.database  # noqa: F401  sets PGOPTIONS on import

    options = os.environ["PGOPTIONS"]
    assert "-c statement_timeout=50000" in options
    assert "-c default_transaction_read_only=on" in options


def test_v1_reader_runs_one_statement_per_request(monkeypatch):
    from app import database

    executed = []

    class Cursor:
        def execute(self, query, params=None):
            executed.append(query)

        def fetchall(self):
            return []

        def fetchone(self):
            return (0,)

    class Conn:
        @contextmanager
        def cursor(self):
            yield Cursor()

    class Table:
        @contextmanager
        def get_connection(self):
            yield Conn()

    class Handler:
        process_status = Table()

    monkeypatch.setattr(database, "get_database_handler", lambda: Handler())
    for date_max in ("2025-01-05", "2025-03-01"):
        executed.clear()
        assert database.DatabaseV1Handler().get_image_qa("seeing", "2025-01-01", date_max) == []
        assert len(executed) == 1
        assert "COUNT(" not in executed[0]
