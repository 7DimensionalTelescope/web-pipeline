"""Shared pytest fixtures for the 7DT web-pipeline backend.

Two things make this suite runnable both on the observatory hosts and in CI:

1. ``pipeline`` (the reduction pipeline itself) is an internal package that
   lives at /home/7dt/pipeline and is not published anywhere. If it is not
   importable we fall back to ``tests/_stub_pipeline``, whose database class
   raises on construction. Nothing here fakes a database *result*.

2. The production PostgreSQL database is never contacted by default. Tests
   that genuinely need it are marked ``@pytest.mark.integration`` and are
   skipped unless ``RUN_INTEGRATION=1`` is set in the environment.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
BACKEND_DIR = TESTS_DIR.parent
STUB_DIR = TESTS_DIR / "_stub_pipeline"
REAL_PIPELINE_DIR = Path("/home/7dt/pipeline")

# backend/ must be importable so that `app` and `config` resolve.
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# Set WEB_PIPELINE_FORCE_STUB=1 on an observatory host to reproduce what CI
# sees (no internal `pipeline` package, no database).
# The real package is only imported for RUN_INTEGRATION=1 runs.
FORCE_STUB = os.getenv("WEB_PIPELINE_FORCE_STUB") == "1" or os.getenv("RUN_INTEGRATION") != "1"

if not FORCE_STUB and REAL_PIPELINE_DIR.is_dir() and str(REAL_PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(REAL_PIPELINE_DIR))

if FORCE_STUB:
    sys.path.insert(0, str(STUB_DIR))
    import pipeline  # noqa: F401

    PIPELINE_IS_STUB = True
else:
    try:  # pragma: no cover - depends on the host
        import pipeline  # noqa: F401

        PIPELINE_IS_STUB = getattr(pipeline, "STUB", False)
    except Exception:  # ImportError, or a broken partial install
        sys.path.insert(0, str(STUB_DIR))
        import pipeline  # noqa: F401

        PIPELINE_IS_STUB = True

if PIPELINE_IS_STUB:
    import tempfile

    import devguard

    # pytest only builds a missing cache dir through a temp dir beside it, outside the allowed roots.
    (BACKEND_DIR / ".pytest_cache").mkdir(exist_ok=True)
    devguard.install(tempfile.gettempdir(), BACKEND_DIR / ".pytest_cache")


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "integration: needs the live PostgreSQL database or the NFS data "
        "mounts; skipped unless RUN_INTEGRATION=1",
    )
    if PIPELINE_IS_STUB and config.option.basetemp:
        devguard.install(config.option.basetemp)


def pytest_terminal_summary(terminalreporter):
    if PIPELINE_IS_STUB:
        terminalreporter.write_line(f"devguard: {len(devguard.blocked)} blocked operation(s)")
        for entry in devguard.blocked:
            terminalreporter.write_line(f"devguard:   {entry}")


def pytest_sessionfinish(session, exitstatus):
    if PIPELINE_IS_STUB and devguard.blocked:
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


def pytest_report_header(config):
    return (
        f"pipeline package: {'STUB (tests/_stub_pipeline)' if PIPELINE_IS_STUB else 'real'}; "
        f"integration tests: {'enabled' if os.getenv('RUN_INTEGRATION') == '1' else 'skipped'}"
    )


def pytest_collection_modifyitems(config, items):
    if os.getenv("RUN_INTEGRATION") == "1":
        return
    skip = pytest.mark.skip(reason="needs live DB/NFS; set RUN_INTEGRATION=1 to run")
    for item in items:
        if "integration" in item.keywords:
            item.add_marker(skip)


# Values the app factory requires at startup. Real secrets never appear here:
# these exist so create_app() can build a signed-session app in a test process.
TEST_ENV = {
    "SDT_SECRET_KEY": "test-only-signing-key-not-a-real-secret",
    # The session cookie is Secure in production; the test client speaks http,
    # so it would be dropped and every authenticated test would 401.
    "SDT_SESSION_COOKIE_SECURE": "0",
    # create_app() starts the metrics sampler thread. A test process has no
    # business sampling the host, and the thread would outlive the suite.
    "SDT_METRICS_SAMPLER": "0",
    # Set so that importing app.metrics_history cannot pick up the production
    # default and write metrics.sqlite3 into the checkout. The per-test
    # _metrics_db fixture below moves it again; this only covers the import.
    "SDT_METRICS_DB": str(TESTS_DIR / "_metrics_import_guard.sqlite3"),
}


# Fake accounts of the session-wide user file: name -> (password, role).
TEST_ACCOUNTS = {
    "test-member": ("member-pass-not-real", "member"),
    "test-operator": ("operator-pass-not-real", "operator"),
}


def write_users_file(path, accounts):
    """A user file as manage_users.py writes it; a cheap hash keeps the suite fast."""
    import json

    from werkzeug.security import generate_password_hash

    Path(path).write_text(json.dumps({
        name: {"hash": generate_password_hash(password, method="pbkdf2:sha256:1000"), "role": role}
        for name, (password, role) in accounts.items()
    }))


@pytest.fixture(scope="session", autouse=True)
def _test_environment():
    import tempfile

    users_file = Path(tempfile.mkdtemp()) / "users.json"
    write_users_file(users_file, TEST_ACCOUNTS)
    env = {**TEST_ENV, "SDT_USERS_FILE": str(users_file)}
    previous = {k: os.environ.get(k) for k in env}
    os.environ.update(env)
    yield
    for key, value in previous.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value


@pytest.fixture(scope="session")
def app(_test_environment):
    from app import create_app

    application = create_app()
    application.config.update(TESTING=True)
    return application


@pytest.fixture()
def pipeline_root(tmp_path, monkeypatch):
    """Move the stub pipeline's deployment values (product roots, logs, ref, queue) under tmp_path.

    The roots are named as pipeline.const.LAYOUT gives them (``processed``, ``too``, ``master_frame``,
    ``coadd``, ``log``, ``ref``); nothing is created.
    """
    if not PIPELINE_IS_STUB:
        pytest.skip("rooted in the stub pipeline")
    import pipeline.const as pconst

    for name, sub in pconst.LAYOUT.items():
        monkeypatch.setattr(pconst, name, str(tmp_path / sub))
    from app import utils

    monkeypatch.setattr(utils, "DATA_ROOTS", [str(tmp_path / r) for r in ("processed", "too", "master_frame", "coadd")])
    return tmp_path


@pytest.fixture()
def client(app):
    return app.test_client()


def login(app, name):
    """A client logged in as one of TEST_ACCOUNTS."""
    from app.auth import _password_throttle

    client = app.test_client()
    _password_throttle.reset("127.0.0.1")
    resp = client.post(
        "/api/validate-password", json={"username": name, "password": TEST_ACCOUNTS[name][0]}
    )
    assert resp.status_code == 200, resp.data
    return client


@pytest.fixture()
def login_as(app):
    return lambda name: login(app, name)


@pytest.fixture()
def member_client(app):
    return login(app, "test-member")


@pytest.fixture()
def auth_client(app):
    """A client holding an operator's session cookie."""
    return login(app, "test-operator")


@pytest.fixture()
def users_file(tmp_path, monkeypatch):
    """A user file of this test alone, holding TEST_ACCOUNTS."""
    path = tmp_path / "users.json"
    write_users_file(path, TEST_ACCOUNTS)
    monkeypatch.setenv("SDT_USERS_FILE", str(path))
    return path


@pytest.fixture(autouse=True)
def _reset_plot_cache():
    """/api/plot memoises serialised bodies process-wide. Two tests that request
    the same URL with different stub databases would otherwise see the first
    one's answer."""
    try:
        from app.blueprints.qa import clear_plot_cache
    except Exception:
        yield
        return
    clear_plot_cache()
    yield
    clear_plot_cache()


@pytest.fixture(autouse=True)
def _metrics_db(tmp_path, monkeypatch):
    """Give every test its own metrics history file.

    The module holds the path in a constant read at import time, and caches
    "the schema exists" process-wide, so both have to be moved together -- and
    the offer-once-per-slot guard reset, or the second test in a slot silently
    records nothing.
    """
    try:
        from app import metrics_history
    except Exception:
        yield None
        return
    monkeypatch.setattr(metrics_history, "DB_PATH", str(tmp_path / "metrics.sqlite3"))
    metrics_history._reset_schema_cache()
    yield tmp_path / "metrics.sqlite3"
    metrics_history._reset_schema_cache()


@pytest.fixture(autouse=True)
def _reset_password_throttle():
    """The throttle is process-global, so leaving hits behind would make later
    tests fail depending on collection order."""
    try:
        from app.auth import _password_throttle
    except Exception:
        yield
        return
    _password_throttle.reset("127.0.0.1")
    _password_throttle.reset("unknown")
    yield
    _password_throttle.reset("127.0.0.1")
    _password_throttle.reset("unknown")


# ---------------------------------------------------------------------------
# Patch targets
#
# The API handlers were split out of routes.py into app/blueprints/*. Patching
# is done by name across every module that could hold a reference, so these
# tests keep working on either layout instead of silently exercising the real
# database after a move.
# ---------------------------------------------------------------------------

_DB_MODULES = ("app.blueprints.common", "app.routes")
_V1_MODULES = ("app.blueprints.qa", "app.routes", "app.database")


def _patch_everywhere(monkeypatch, modules, attribute, value):
    import importlib

    patched = []
    for name in modules:
        try:
            module = importlib.import_module(name)
        except Exception:
            continue
        if hasattr(module, attribute):
            monkeypatch.setattr(module, attribute, value)
            patched.append(name)
    assert patched, (
        f"no module among {modules} exposes {attribute!r}; the tests would "
        "otherwise fall through to the production database"
    )
    return patched


@pytest.fixture()
def patch_get_db(monkeypatch):
    """``patch_get_db(handler)`` points every route at ``handler``."""

    def apply(handler):
        return _patch_everywhere(
            monkeypatch, _DB_MODULES, "get_db", lambda: handler
        )

    return apply


@pytest.fixture()
def patch_v1_handler(monkeypatch):
    """``patch_v1_handler(cls)`` replaces the v1 QA handler class."""

    def apply(handler_cls):
        return _patch_everywhere(
            monkeypatch, _V1_MODULES, "DatabaseV1Handler", handler_cls
        )

    return apply


class FakeDB:
    """Records the arguments the routes hand to the database layer.

    Used instead of the real handler so that route-level contracts can be
    tested without a database. It deliberately does *not* imitate query
    semantics -- it only captures the call and returns whatever the test set.
    """

    def __init__(self, image_qa=None, process_status=None):
        self.calls = []
        self._image_qa = [] if image_qa is None else image_qa
        self._process_status = process_status

    def get_image_qa(self, param=None, **kwargs):
        self.calls.append(("get_image_qa", param, kwargs))
        return self._image_qa

    def get_process_status(self, date, **kwargs):
        self.calls.append(("get_process_status", date, kwargs))
        return self._process_status


@pytest.fixture()
def fake_db(monkeypatch):
    """Replace the v2 database handler seen by every route."""
    db = FakeDB()
    _patch_everywhere(monkeypatch, _DB_MODULES, "get_db", lambda: db)
    return db
