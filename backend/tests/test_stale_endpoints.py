"""GET /api/stale/*: the Stale tab's reads of the stale-sweep snapshot.

Every test builds its own snapshot in tmp_path with the schema that
pipeline/cli/stale_sweep writes, and points pipeline.const.STALE_SWEEP_DIR at
it. Expected counts are computed here from the same rows, never copied from a
response.
"""

from __future__ import annotations

import json
import os
import sqlite3
from collections import Counter

import pipeline.const
import pytest

from app.blueprints import stale as stale_bp


@pytest.fixture()
def client(member_client):
    """The Stale tab's reads need a member's session."""
    return member_client


# The tables of pipeline/cli/stale_sweep (SCHEMA there, stale_products as pandas.to_sql makes it).
_SCHEMA = """
CREATE TABLE sweep (
    id INTEGER PRIMARY KEY, started_at TEXT, ended_at TEXT, trigger TEXT, dry_run INTEGER, pipeline_version TEXT
);
CREATE TABLE plan_refresh (
    sweep_id INTEGER, unit TEXT, message TEXT, group_rows INTEGER, master_rows INTEGER, seconds REAL
);
CREATE TABLE plan_unit (unit TEXT PRIMARY KEY, refreshed_at TEXT, stale INTEGER);
CREATE TABLE stale_counts (sweep_id INTEGER, reason TEXT, image_type TEXT, n INTEGER);
CREATE TABLE "stale_products" (
"id" INTEGER,
  "image_name" TEXT,
  "image_type" TEXT,
  "object" TEXT,
  "filter" TEXT,
  "unit" TEXT,
  "nightdate" TEXT,
  "reason" TEXT,
  "sources" TEXT,
  "depth" INTEGER,
  "n_sources" INTEGER,
  "config_name" TEXT,
  "config_type" TEXT,
  "science_config" TEXT
);
"""
_INDEXED = ["reason", "image_type", "object", "filter", "unit", "nightdate", "science_config"]
_COLUMNS = [
    "id", "image_name", "image_type", "object", "filter", "unit", "nightdate", "reason",
    "sources", "depth", "n_sources", "config_name", "config_type", "science_config",
]
_OBJECTS = ["NGC0253", "NGC1566", "T01234", "M_1"]
_SOURCES = ["flat", "bias,flat", "dark,flatdark", "single"]


def _product(i):
    reason = ["remade", "source-remade", "orphaned"][i % 3]
    image_type = "coadd" if i % 4 == 0 else "single"
    obj = _OBJECTS[i // 10]
    band = ["m400", "m425"][i % 2]
    nightdate = None if i % 8 == 0 else f"2024-0{i % 3 + 1}-{10 + i % 7}"
    sources = "" if reason == "remade" and image_type == "single" else _SOURCES[i % 4]
    config = None if i == 1 else f"{obj}_{band}_{nightdate or 'coadd'}"
    return {
        "id": i, "image_name": f"img{i:03d}", "image_type": image_type, "object": obj,
        "filter": band, "unit": f"7DT0{i % 3 + 1}", "nightdate": nightdate, "reason": reason,
        "sources": sources, "depth": i % 3, "n_sources": sources.count(",") + bool(sources),
        "config_name": config, "config_type": "coadd" if image_type == "coadd" else "science",
        "science_config": config,
    }


PRODUCTS = [_product(i) for i in range(40)]
UNITS = [("7DT01", "2026-12-10T13:00:19+09:00", 1), ("7DT02", "2026-12-09T19:43:50+09:00", 0)]


def _write_snapshot(directory, products=PRODUCTS, n_sweeps=3, extra_column=False):
    """A stale_sweep.db like the service's: n_sweeps kept, the products of the last."""
    temp = directory / "stale_sweep.db.new"
    db = sqlite3.connect(temp)
    db.executescript(_SCHEMA)
    db.execute("PRAGMA user_version = 1")
    columns = list(_COLUMNS)
    if extra_column:
        db.execute('ALTER TABLE stale_products ADD COLUMN "extra" TEXT')
        columns.append("extra")
    for sweep_id in range(1, n_sweeps + 1):
        db.execute(
            "INSERT INTO sweep VALUES (?, ?, ?, 'schedule', 0, '1.11.21')",
            [sweep_id, f"2026-12-10T{sweep_id % 24:02d}:00:00+00:00",
             f"2026-12-10T{sweep_id % 24:02d}:03:00+00:00"],
        )
        db.execute("INSERT INTO stale_counts VALUES (?, 'remade', 'single', ?)", [sweep_id, 1000 + sweep_id])
    db.execute("DELETE FROM stale_counts WHERE sweep_id = ?", [n_sweeps])
    counts = Counter((p["reason"], p["image_type"]) for p in products)
    db.executemany(
        "INSERT INTO stale_counts VALUES (?, ?, ?, ?)",
        [(n_sweeps, reason, image_type, n) for (reason, image_type), n in counts.items()],
    )
    db.executemany("INSERT INTO plan_refresh VALUES (?, ?, ?, ?, ?, ?)", [
        (1, "7DT01", "refreshed", 10, 5, 1.5),
        (n_sweeps, "7DT01", "inputs moved during the computation: nothing written", None, None, 2.0),
    ])
    db.executemany("INSERT INTO plan_unit VALUES (?, ?, ?)", UNITS)
    db.executemany(
        f"INSERT INTO stale_products VALUES ({','.join('?' * len(columns))})",
        [[p[c] for c in _COLUMNS] + ([f"x{p['id']}"] if extra_column else []) for p in products],
    )
    for column in _INDEXED:
        db.execute(f"CREATE INDEX stale_products_{column} ON stale_products ({column})")
    db.commit()
    db.close()
    os.replace(temp, directory / "stale_sweep.db")


def _write_status(directory, **status):
    (directory / "status.json").write_text(json.dumps(status))


IDLE_OK = dict(
    state="idle", started_at="2026-12-10T03:00:00+00:00", trigger="schedule", min_interval=600,
    ended_at="2026-12-10T03:03:00+00:00", status="ok", message="",
)


@pytest.fixture()
def sweep_dir(tmp_path, monkeypatch):
    directory = tmp_path / "stale_sweep"
    (directory / "request").mkdir(parents=True)
    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", str(directory))
    monkeypatch.setattr(stale_bp, "_summary_cache", (None, None))
    return directory


@pytest.fixture()
def snapshot(sweep_dir):
    _write_snapshot(sweep_dir)
    _write_status(sweep_dir, **IDLE_OK)
    return sweep_dir


def _get(client, path, **query):
    resp = client.get("/api/stale/" + path, query_string=query)
    assert resp.status_code == 200, resp.data
    return resp.get_json()


def _select(**want):
    return [p for p in PRODUCTS if all(p[k] == v for k, v in want.items())]


# ---------------------------------------------------------------------------
# status: one state per test
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("value", [None, "/nonexistent/stale_sweep"])
def test_status_not_configured(client, monkeypatch, value):
    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", value)
    body = _get(client, "status")
    assert body["configured"] is False
    assert body["snapshot"] is None and body["plan"] is None and body["counts"] is None
    assert body["can_request"] is False


def test_status_not_configured_when_the_pipeline_lacks_the_constant(client, monkeypatch):
    monkeypatch.delattr(pipeline.const, "STALE_SWEEP_DIR")
    assert _get(client, "status")["configured"] is False


def test_status_before_the_first_sweep(client, sweep_dir):
    body = _get(client, "status")
    assert body["configured"] is True
    assert body["state"] is None and body["run"] is None
    assert body["snapshot"] is None and body["plan"] is None and body["counts"] is None
    assert body["can_request"] is True and body["retry_after"] == 0


def test_status_idle_ok(client, snapshot):
    body = _get(client, "status")
    assert (body["state"], body["status"]) == ("idle", "ok")
    assert body["run"] == IDLE_OK
    assert body["snapshot"]["sweep"]["id"] == 3
    assert body["snapshot"]["age_seconds"] > 0

    plan = body["plan"]
    assert (plan["n_units"], plan["n_stale"]) == (2, 1)
    by_unit = {u["unit"]: u for u in plan["units"]}
    assert by_unit["7DT01"]["stale"] is True
    assert by_unit["7DT01"]["last_refresh"]["sweep_id"] == 3
    assert by_unit["7DT01"]["last_refresh"]["message"].startswith("inputs moved")
    assert by_unit["7DT02"] == {
        "unit": "7DT02", "refreshed_at": UNITS[1][1], "stale": False, "last_refresh": None,
    }

    counts = body["counts"]
    assert counts["total"] == len(PRODUCTS)
    assert counts["by_reason"] == dict(Counter(p["reason"] for p in PRODUCTS))
    assert sum(r["n"] for r in counts["by_type"]) == len(PRODUCTS)
    for row in counts["by_type"]:
        assert row["n"] == len(_select(reason=row["reason"], image_type=row["image_type"]))


def test_status_while_running(client, snapshot):
    _write_status(snapshot, state="running", started_at="2026-12-10T04:00:00+00:00",
                  trigger="request", min_interval=600)
    body = _get(client, "status")
    assert body["state"] == "running" and body["status"] is None
    assert body["can_request"] is False
    assert body["snapshot"]["sweep"]["id"] == 3  # the last one that worked is still shown


def _fake_kill(monkeypatch, error):
    """os.kill(pid, 0) as the kernel answers it: None when alive, else the given error."""
    def kill(pid, signal):
        assert signal == 0
        if error is not None:
            raise error
    monkeypatch.setattr(stale_bp.os, "kill", kill)


@pytest.mark.parametrize("error, state, can_request", [
    (None, "running", False),
    (PermissionError(), "running", False),  # alive, owned by the service's user
    (ProcessLookupError(), "interrupted", True),
])
def test_status_checks_the_pid_of_a_running_sweep(client, snapshot, monkeypatch, error, state, can_request):
    old = os.stat(snapshot / "stale_sweep.db").st_mtime - 700
    os.utime(snapshot / "stale_sweep.db", (old, old))
    _fake_kill(monkeypatch, error)
    _write_status(snapshot, state="running", pid=4321, started_at="2026-12-10T04:00:00+00:00",
                  trigger="schedule", min_interval=600)
    body = _get(client, "status")
    assert body["state"] == state
    assert body["can_request"] is can_request


def test_status_with_a_pending_request(client, snapshot):
    old = os.stat(snapshot / "stale_sweep.db").st_mtime - 700
    os.utime(snapshot / "stale_sweep.db", (old, old))
    assert _get(client, "status")["can_request"] is True
    (snapshot / "request" / "request-1").touch()
    body = _get(client, "status")
    assert body["request_pending"] is True and body["can_request"] is False


def test_status_after_a_failed_sweep(client, snapshot):
    _write_status(snapshot, **{**IDLE_OK, "status": "failed", "message": "OperationalError: boom"})
    body = _get(client, "status")
    assert (body["state"], body["status"]) == ("idle", "failed")
    assert body["run"]["message"] == "OperationalError: boom"
    assert body["counts"]["total"] == len(PRODUCTS)


def test_status_waits_min_interval_after_the_snapshot(client, snapshot):
    body = _get(client, "status")
    assert body["can_request"] is False
    assert 590 <= body["retry_after"] <= 600

    old = os.stat(snapshot / "stale_sweep.db").st_mtime - 700
    os.utime(snapshot / "stale_sweep.db", (old, old))
    body = _get(client, "status")
    assert body["can_request"] is True and body["retry_after"] == 0


# ---------------------------------------------------------------------------
# endpoints that need a snapshot
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("path", ["summary", "products", "configs", "configs.txt"])
def test_reads_without_a_snapshot_are_503(client, sweep_dir, monkeypatch, path):
    assert client.get("/api/stale/" + path).status_code == 503
    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", None)
    resp = client.get("/api/stale/" + path)
    assert resp.status_code == 503
    assert "not configured" in resp.get_json()["error"]


def test_snapshot_is_never_opened_for_writing(client, snapshot):
    before = sorted(os.listdir(snapshot))
    for path in ("status", "summary", "products", "configs", "configs.txt"):
        assert client.get("/api/stale/" + path).status_code == 200
    assert sorted(os.listdir(snapshot)) == before


# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------

def test_summary_aggregates(client, snapshot):
    body = _get(client, "summary")
    assert body["sweep_id"] == 3

    expected_sources = Counter(p["sources"] for p in PRODUCTS)
    assert {r["sources"]: r["n"] for r in body["by_sources"]} == dict(expected_sources)

    expected_units = Counter((p["unit"], p["reason"]) for p in PRODUCTS)
    assert {(r["unit"], r["reason"]): r["n"] for r in body["by_unit"]} == dict(expected_units)

    expected_months = Counter(
        (p["nightdate"][:7] if p["nightdate"] else "multi-epoch", p["reason"]) for p in PRODUCTS
    )
    assert {(r["month"], r["reason"]): r["n"] for r in body["by_month"]} == dict(expected_months)

    expected_types = Counter(p["config_type"] for p in PRODUCTS)
    assert {r["config_type"]: r["n"] for r in body["by_config_type"]} == dict(expected_types)

    trend = {(r["sweep_id"], r["reason"]): r["n"] for r in body["trend"]}
    assert trend[(1, "remade")] == 1001
    assert trend[(3, "remade")] == len(_select(reason="remade"))

    with_config = [p for p in PRODUCTS if p["science_config"]]
    assert body["configs"] == {
        "n": len({p["science_config"] for p in with_config}),
        "products": len(with_config),
        "no_config": len(PRODUCTS) - len(with_config),
    }


def test_summary_trend_counts_a_sweep_without_stale_products(client, sweep_dir):
    _write_snapshot(sweep_dir, products=[])
    trend = _get(client, "summary")["trend"]
    assert {r["sweep_id"] for r in trend} == {1, 2, 3}
    assert [(r["reason"], r["n"]) for r in trend if r["sweep_id"] == 3] == [(None, 0)]


def test_summary_folds_sources_beyond_the_top_15(client, sweep_dir):
    products = [{**PRODUCTS[0], "id": i, "sources": f"s{i % 20:02d}"} for i in range(40)]
    _write_snapshot(sweep_dir, products=products)
    rows = _get(client, "summary")["by_sources"]
    assert len(rows) == 16
    assert rows[-1] == {"sources": "other", "n": 10}
    assert sum(r["n"] for r in rows) == 40


def test_summary_trend_is_thinned_evenly(client, sweep_dir):
    _write_snapshot(sweep_dir, n_sweeps=450)
    ids = sorted({r["sweep_id"] for r in _get(client, "summary")["trend"]})
    assert len(ids) <= stale_bp.MAX_TREND_SWEEPS + 1
    assert ids[0] == 1 and ids[-2:] == [449, 450]  # the previous sweep, for the change since it


def test_summary_is_cached_per_snapshot_file(client, snapshot, monkeypatch):
    calls = []
    real = stale_bp._summary
    monkeypatch.setattr(stale_bp, "_summary", lambda cur: calls.append(1) or real(cur))
    _get(client, "summary")
    _get(client, "summary")
    assert len(calls) == 1

    _write_snapshot(snapshot, products=PRODUCTS[:10], n_sweeps=4)
    body = _get(client, "summary")
    assert len(calls) == 2
    assert body["sweep_id"] == 4
    assert sum(r["n"] for r in body["by_sources"]) == 10


def test_zero_stale_products(client, sweep_dir):
    _write_snapshot(sweep_dir, products=[])
    status = _get(client, "status")
    assert status["counts"] == {"total": 0, "by_reason": {}, "by_type": []}
    summary = _get(client, "summary")
    assert summary["by_sources"] == [] and summary["by_unit"] == [] and summary["by_month"] == []
    assert _get(client, "products")["total"] == 0
    assert _get(client, "configs")["rows"] == []
    assert client.get("/api/stale/configs.txt").data == b""


# ---------------------------------------------------------------------------
# products: filters and paging
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("query, expected", [
    ({}, PRODUCTS),
    ({"reason": "remade"}, _select(reason="remade")),
    ({"reason": "remade,orphaned"}, [p for p in PRODUCTS if p["reason"] != "source-remade"]),
    ({"image_type": "coadd"}, _select(image_type="coadd")),
    ({"unit": "7DT02"}, _select(unit="7DT02")),
    ({"filter": "m425"}, _select(filter="m425")),
    ({"config_type": "science"}, _select(config_type="science")),
    ({"object": "NGC0253"}, _select(object="NGC0253")),
    ({"object": "NGC*"}, [p for p in PRODUCTS if p["object"].startswith("NGC")]),
    ({"object": "M_*"}, _select(object="M_1")),
    ({"object": "NGC"}, []),
    ({"science_config": "T01234_m400*"},
     [p for p in PRODUCTS if (p["science_config"] or "").startswith("T01234_m400")]),
    # "flat" must not match "dark,flatdark"
    ({"source": "flat"}, [p for p in PRODUCTS if "flat" in p["sources"].split(",")]),
    ({"source": "flatdark"}, [p for p in PRODUCTS if "flatdark" in p["sources"].split(",")]),
    # the exact set, as a bar of the sources chart counts it
    ({"sources": "flat"}, _select(sources="flat")),
    ({"sources": ""}, _select(sources="")),
    ({"nightdate_from": "2024-02-01", "nightdate_to": "2024-02-14"},
     [p for p in PRODUCTS if p["nightdate"] and "2024-02-01" <= p["nightdate"] <= "2024-02-14"]),
    # date('9999-12-31', '+1 day') is NULL: the bound must not go through it
    ({"nightdate_to": "9999-12-31"}, [p for p in PRODUCTS if p["nightdate"]]),
    ({"reason": "source-remade", "unit": "7DT01", "source": "single"},
     [p for p in _select(reason="source-remade", unit="7DT01") if "single" in p["sources"].split(",")]),
])
def test_products_filters(client, snapshot, query, expected):
    body = _get(client, "products", limit=500, **query)
    assert body["total"] == len(expected)
    assert sorted(r["id"] for r in body["rows"]) == [p["id"] for p in expected]


def test_products_envelope_and_default_page(client, snapshot):
    body = _get(client, "products")
    assert body["limit"] == 50 and body["offset"] == 0
    assert body["n_configs"] == len({p["science_config"] for p in PRODUCTS if p["science_config"]})
    assert body["columns"] == _COLUMNS
    assert body["rows"][0] == PRODUCTS[0]


def test_products_paging_covers_every_row_once(client, snapshot):
    seen = []
    for offset in range(0, 40, 15):
        body = _get(client, "products", limit=15, offset=offset, sort="nightdate", order="desc")
        assert body["total"] == 40
        seen += body["rows"]
    assert sorted(r["id"] for r in seen) == list(range(40))
    dated = [r["nightdate"] for r in seen if r["nightdate"]]
    assert dated == sorted(dated, reverse=True)


def test_products_with_an_extra_column(client, sweep_dir):
    _write_snapshot(sweep_dir, extra_column=True)
    body = _get(client, "products", sort="extra", order="desc", limit=3)
    assert body["columns"] == _COLUMNS + ["extra"]
    assert [r["extra"] for r in body["rows"]] == sorted((f"x{i}" for i in range(40)), reverse=True)[:3]
    assert _get(client, "summary")["sweep_id"] == 3


@pytest.mark.parametrize("path", ["products", "configs", "configs.txt"])
@pytest.mark.parametrize("query, fragment", [
    ({"colour": "red"}, "unknown parameter"),
    ({"sort": "image_name; DROP TABLE sweep"}, "'sort'"),
    ({"order": "sideways"}, "'order'"),
    ({"nightdate_from": "2024-13-01"}, "nightdate_from"),
    ({"nightdate_to": "yesterday"}, "nightdate_to"),
    ({"source": "bias,flat"}, "'source'"),
    ({"source": ""}, "'source'"),
    # a second value would be dropped and an empty one would match nothing: both narrow the answer unseen
    ({"reason": ["remade", "orphaned"]}, "more than once"),
    ({"order": ["asc", "desc"]}, "more than once"),
    ({"reason": ""}, "'reason' has an empty value"),
    ({"unit": "7DT01,"}, "'unit' has an empty value"),
    ({"object": ""}, "'object' has an empty value"),
])
def test_bad_parameters_are_400(client, snapshot, path, query, fragment):
    resp = client.get("/api/stale/" + path, query_string=query)
    assert resp.status_code == 400
    assert fragment in resp.get_json()["error"]


@pytest.mark.parametrize("path", ["products", "configs"])
@pytest.mark.parametrize("query", [
    {"limit": "501"}, {"limit": "-1"}, {"limit": "ten"}, {"offset": "-1"}, {"offset": "1.5"},
    {"offset": str(2**63)},  # past sqlite's INTEGER: an OverflowError if it reached the query
])
def test_bad_paging_is_400(client, snapshot, path, query):
    resp = client.get("/api/stale/" + path, query_string=query)
    assert resp.status_code == 400
    assert resp.get_json()["success"] is False


@pytest.mark.parametrize("path", ["products", "configs", "configs.txt"])
def test_a_long_comma_list_is_400(client, snapshot, path):
    ok = client.get("/api/stale/" + path, query_string={"unit": ",".join(["7DT01"] * stale_bp.MAX_FILTER_VALUES)})
    assert ok.status_code == 200
    # far past the cap: one bound value each would pass sqlite's limit of host parameters
    resp = client.get("/api/stale/" + path, query_string={"reason": ",".join(["x"] * 250_001)})
    assert resp.status_code == 400
    assert "at most" in resp.get_json()["error"]


def test_configs_txt_takes_no_paging(client, snapshot):
    assert client.get("/api/stale/configs.txt?limit=10").status_code == 400


# ---------------------------------------------------------------------------
# configs
# ---------------------------------------------------------------------------

def _expected_configs(products):
    configs = {}
    for p in products:
        if p["science_config"] is None:
            continue
        row = configs.setdefault(p["science_config"], {"n": 0, "reasons": Counter(), "sources": set()})
        row["n"] += 1
        row["reasons"][p["reason"]] += 1
        row["sources"].update(t for t in p["sources"].split(",") if t)
    return configs


@pytest.mark.parametrize("query, products", [
    ({}, PRODUCTS),
    ({"reason": "orphaned"}, _select(reason="orphaned")),
    ({"object": "NGC1*", "source": "flat"},
     [p for p in PRODUCTS if p["object"].startswith("NGC1") and "flat" in p["sources"].split(",")]),
])
def test_configs_group_the_selection(client, snapshot, query, products):
    expected = _expected_configs(products)
    body = _get(client, "configs", limit=500, **query)
    assert body["total"] == len(expected)
    assert {r["science_config"] for r in body["rows"]} == set(expected)
    for row in body["rows"]:
        want = expected[row["science_config"]]
        assert row["n"] == want["n"]
        assert row["reasons"] == dict(want["reasons"])
        assert row["sources"] == sorted(want["sources"])
        members = [p for p in products if p["science_config"] == row["science_config"]]
        assert row["n_objects"] == len({p["object"] for p in members})
        assert row["n_filters"] == len({p["filter"] for p in members})
        assert row["n_nights"] == len({p["nightdate"] for p in members if p["nightdate"]})
        assert row["config_types"] == sorted({p["config_type"] for p in members})
    assert body["no_config"] == sum(p["science_config"] is None for p in products)
    ns = [r["n"] for r in body["rows"]]
    assert ns == sorted(ns, reverse=True)


def test_configs_show_a_config_that_spans_several_objects(client, sweep_dir):
    products = [{**PRODUCTS[i], "science_config": "sciproc_base"} for i in (0, 11, 22, 33)]
    _write_snapshot(sweep_dir, products=products)
    (row,) = _get(client, "configs")["rows"]
    nights = sorted(p["nightdate"] for p in products if p["nightdate"])
    assert (row["n_objects"], row["n_filters"]) == (4, 2)
    assert (row["nightdate"], row["nightdate_last"]) == (nights[0], nights[-1])
    assert row["config_types"] == ["coadd", "science"]


def test_configs_paging_and_sort(client, snapshot):
    expected = sorted(_expected_configs(PRODUCTS))
    first = _get(client, "configs", sort="science_config", order="asc", limit=5)
    second = _get(client, "configs", sort="science_config", order="asc", limit=5, offset=5)
    assert [r["science_config"] for r in first["rows"] + second["rows"]] == expected[:10]
    assert first["total"] == len(expected)


def test_configs_txt_lists_the_selection(client, snapshot):
    resp = client.get("/api/stale/configs.txt", query_string={"reason": "remade"})
    assert resp.status_code == 200
    assert resp.mimetype == "text/plain"
    names = resp.data.decode().splitlines()
    assert sorted(names) == sorted(_expected_configs(_select(reason="remade")))


def test_configs_txt_is_capped(client, snapshot, monkeypatch):
    monkeypatch.setattr(stale_bp, "MAX_TXT_LINES", 3)
    assert len(client.get("/api/stale/configs.txt").data.decode().splitlines()) == 3


def test_a_database_error_has_a_generic_body(client, snapshot, monkeypatch):
    def broken(cur):
        raise sqlite3.OperationalError(f"disk I/O error: {snapshot}")

    monkeypatch.setattr(stale_bp, "_columns", broken)
    resp = client.get("/api/stale/products")
    assert resp.status_code == 500
    assert resp.get_json() == {"success": False, "error": "Database error"}
