"""Inert stand-in for pipeline.services.database."""


class StubDatabaseUnavailable(RuntimeError):
    """Raised when a test reaches for the production database."""


class DatabaseHandler:
    """Constructing this in a stubbed environment is always a test bug.

    The real handler opens a connection pool to the production database.
    Tests that need it must be marked ``@pytest.mark.integration``; tests that
    only exercise route logic must monkeypatch ``app.routes.get_db``.
    """

    def __init__(self, *args, **kwargs):
        raise StubDatabaseUnavailable(
            "The real 'pipeline' package is not installed, so there is no "
            "database connection. Mark this test @pytest.mark.integration or "
            "monkeypatch app.routes.get_db / app.routes.DatabaseV1Handler."
        )
