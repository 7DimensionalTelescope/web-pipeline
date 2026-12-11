"""Local dev server: stub pipeline, fixture data from test/*.json, loopback only, under devguard.

    python devserver.py [--port 5001] [--scheduler-db COPY.db] [--state DIR]

Never touches production: no PostgreSQL, no /var/db/scheduler.db, no writes
outside --state. Pair it with `npm start` (frontend/src/setupProxy.js).
"""

import argparse
import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
from email.utils import parsedate_to_datetime
from pathlib import Path
from types import SimpleNamespace

from werkzeug.security import generate_password_hash

BACKEND_DIR = Path(__file__).resolve().parent
FIXTURES = BACKEND_DIR / "test"
STUB_DIR = BACKEND_DIR / "tests" / "_stub_pipeline"
QA_FIXTURES = {"bias": "bias.json", "dark": "dark.json", "flat": "flat.json", "bpmask": "bpmask.json"}


def _load(name):
    with open(FIXTURES / name, encoding="utf-8") as f:
        return json.load(f)


class _StatusRow:
    """A process_status row as read_data_by_params(return_pyTable=True) gives it, from a 2025 fixture row."""

    RENAMED = {"obj": "object", "filt": "filter", "data_type": "config_type"}

    def __init__(self, id, fixture):
        self.data = {self.RENAMED.get(k, k): v for k, v in fixture.items() if k != "run_date"}
        self.data["nightdate"] = parsedate_to_datetime(fixture["run_date"]).date().isoformat()
        if self.data["config_type"] == "masterframe":
            self.data["config_type"] = "preprocess"
        self.id = self.data["id"] = id
        self.config_type = self.data["config_type"]

    def to_dict(self):
        return dict(self.data)


class FixtureDB:
    """Stands in for pipeline.services.database.DatabaseHandler, as the routes did before 7d17333."""

    def __init__(self):
        fixture = _load("pipeline-status.json") + _load("masterframe-status.json")
        rows = [_StatusRow(i, r) for i, r in enumerate(fixture)]
        # Any night answers the fixture nights, as get_process_status did.
        self.process_status = SimpleNamespace(read_data_by_params=lambda config_type=None, **kwargs: [
            row for row in rows if config_type in (None, row.config_type)])
        self.image_qa = SimpleNamespace(
            get_by_process_status_id=lambda id: rows[id],
            classify_images=lambda row: {k: row.data[k] for k in ("bias", "dark", "flat")})

    def get_process_status(self, date, config_type="science", **kwargs):
        return _load("pipeline-status.json" if config_type == "science" else "masterframe-status.json")

    def get_image_qa(self, param=None, image_type=None, date_min=None, date_max=None, **kwargs):
        rows = _load(QA_FIXTURES.get(image_type, "science.json"))
        for row in rows:
            run_date = str(row.get("run_date") or "")
            if run_date and not run_date[:4].isdigit():  # RFC 2822, e.g. "Thu, 06 Mar 2025 00:00:00 GMT"
                run_date = parsedate_to_datetime(run_date).date().isoformat()
            row.setdefault("nightdate", run_date[:10] or None)
        return rows

    def get_image_qa_grouped(self, param, image_type="single", date_min=None, date_max=None):
        from app.utils import group_image_qa_with_stats

        return group_image_qa_with_stats(self.get_image_qa(param, image_type), param)


def _production_schema():
    """The scheduler table as recorded in this checkout's tests/test_scheduler_pagination.py."""
    text = (BACKEND_DIR / "tests" / "test_scheduler_pagination.py").read_text(encoding="utf-8")
    return re.search(r'^_SCHEMA = """(.*?)"""', text, re.S | re.M).group(1)


def _build_scheduler_db(path):
    """Queue from test/scheduler.json; columns the fixture lacks stay NULL."""
    path.unlink(missing_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript(_production_schema())
    conn.executemany(
        'INSERT INTO scheduler ("index", config, config_type, input_type, is_ready, priority, readiness,'
        " status, dependent_idx, pid, kwargs, process_start, process_end) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (r["index"], r["config"], r.get("config_type") or r.get("type") or "science",
             r["input_type"], int(r["status"] == "Ready"), r["priority"], 1, r["status"],
             r.get("dependent_idx"), r.get("pid"), "{}", r.get("process_start"), r.get("process_end"))
            for r in _load("scheduler.json")["data"]
        ],
    )
    conn.commit()
    conn.close()
    return path


def write_dev_users(state):
    """One member and one operator with fresh passwords, in a new dir: never over a user file --state may hold."""
    path = Path(tempfile.mkdtemp(prefix="users-", dir=state)) / "users.json"
    passwords = {"dev-member": secrets.token_urlsafe(9), "dev-operator": secrets.token_urlsafe(9)}
    path.write_text(json.dumps({
        name: {"hash": generate_password_hash(password), "role": name.split("-")[1]}
        for name, password in passwords.items()
    }))
    return path, passwords


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--port", type=int, default=5001)
    parser.add_argument("--scheduler-db", help="sqlite file to serve as the queue, e.g. a .backup copy")
    parser.add_argument("--state", help="scratch dir for every file the server writes (default: new temp dir)")
    args = parser.parse_args()

    state = Path(args.state or tempfile.mkdtemp(prefix="web-pipeline-dev-")).resolve()
    (state / "tmp").mkdir(parents=True, exist_ok=True)
    os.environ["TMPDIR"] = tempfile.tempdir = str(state / "tmp")
    os.environ["SDT_METRICS_DB"] = str(state / "metrics.sqlite3")
    os.environ["SDT_METRICS_SAMPLER"] = "0"
    os.environ["SDT_SESSION_COOKIE_SECURE"] = "0"
    os.environ.setdefault("SDT_SECRET_KEY", secrets.token_urlsafe(32))
    users_file, passwords = write_dev_users(state)
    os.environ["SDT_USERS_FILE"] = str(users_file)
    os.environ.setdefault("SDT_STATUS_FILE", str(FIXTURES / "status.json"))

    scheduler_db = Path(args.scheduler_db).resolve() if args.scheduler_db else state / "scheduler.db"

    import devguard

    devguard.install(state, scheduler_db, allow_listen=True)

    sys.path.insert(0, str(STUB_DIR))
    import pipeline

    sys.path.insert(0, str(BACKEND_DIR))
    from app import create_app
    from app.blueprints import common, scheduler

    app = create_app()
    real = sorted(name for name, mod in sys.modules.items() if name.split(".")[0] == "pipeline"
                  and not str(getattr(mod, "__file__", "") or "").startswith(str(STUB_DIR)))
    if not getattr(pipeline, "STUB", False) or real:
        sys.exit(f"refusing to start: real pipeline modules loaded: {real}")

    if not args.scheduler_db:
        _build_scheduler_db(scheduler_db)
    scheduler.SCHEDULER_DB_PATH = str(scheduler_db)
    fixtures = FixtureDB()
    common.get_db = lambda: fixtures
    common.get_image_qa_grouped = fixtures.get_image_qa_grouped

    print(f"devserver: state={state} scheduler_db={scheduler_db}")
    for name, password in passwords.items():
        print(f"devserver: account {name} password {password}")
    app.run(host="127.0.0.1", port=args.port, debug=False, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()
