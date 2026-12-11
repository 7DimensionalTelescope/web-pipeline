"""GET /api/scheduler: pagination, bounds checking and the counts aggregate.

The live table is 162,034 rows / 51.5 MB of JSON and the dashboard polls it
every 20 s, so the endpoint now pages in SQL and ships aggregates in the
envelope. These tests build a small SQLite file in tmp_path and point the
module-level ``SCHEDULER_DB_PATH`` at it -- no fixture here ever opens
/var/db/scheduler.db except the ones marked ``integration``, which only read.
"""

from __future__ import annotations

import sqlite3

import pytest

from app.blueprints import scheduler as scheduler_bp


# The production schema, verbatim (sqlite3 /var/db/scheduler.db ".schema").
# ``dispatch`` was formerly named ``external`` (worker host; empty = local).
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

# 25 rows: 10 Ready, 8 Failed, 5 Completed, 2 Processing.
_STATUS_PLAN = (
    [("Ready", 0)] * 10
    + [("Failed", 0)] * 8
    + [("Completed", 0)] * 5
    + [("Processing", 4242)] * 2
)
EXPECTED_COUNTS = {"Ready": 10, "Failed": 8, "Completed": 5, "Processing": 2}
TOTAL_ROWS = len(_STATUS_PLAN)


def _make_db(path):
    conn = sqlite3.connect(path)
    conn.executescript(_SCHEMA)
    rows = []
    for i, (status, pid) in enumerate(_STATUS_PLAN):
        rows.append(
            (
                i,                                   # index
                f"/data/config_{i}.yml",             # config
                "science" if i % 2 == 0 else "masterframe",
                "Daily" if i % 3 else "Reprocess",   # input_type
                1 if status == "Ready" else 0,       # is_ready
                i % 5,                               # priority
                1,                                   # readiness
                status,
                None,                                # dependent_idx
                pid,
                '{"k": "v"}',                        # kwargs
                "2026-08-02T01:00:00" if status != "Ready" else "",
                "2026-08-02T01:00:30" if status in ("Completed", "Failed") else "",
                "balmer" if status == "Processing" and i % 2 == 0 else "",  # dispatch
            )
        )
    conn.executemany(
        'INSERT INTO scheduler VALUES (' + ",".join("?" * 14) + ")", rows
    )
    conn.commit()
    conn.close()


@pytest.fixture()
def sched_db(tmp_path, monkeypatch):
    """A throwaway scheduler.db that the endpoint will read instead of /var/db."""
    path = tmp_path / "scheduler.db"
    _make_db(path)
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(path))
    return path


@pytest.fixture()
def proc_calls(monkeypatch):
    """Record every pid handed to read_proc_status by the endpoint."""
    calls = []

    def fake(pid):
        calls.append(pid)
        return None

    monkeypatch.setattr(scheduler_bp, "read_proc_status", fake)
    return calls


def _get(client, query=""):
    resp = client.get("/api/scheduler" + query)
    assert resp.status_code == 200, resp.data
    return resp.get_json()


# ---------------------------------------------------------------------------
# Envelope: the keys the React side reads must not move
# ---------------------------------------------------------------------------


def test_envelope_keeps_the_existing_keys(client, sched_db):
    """Queue.js and Overview.js both read response.data.data / .count."""
    body = _get(client, "?limit=5")
    assert body["success"] is True
    assert isinstance(body["data"], list)
    assert body["count"] == len(body["data"]) == 5


def test_row_shape_is_unchanged(client, sched_db):
    row = _get(client, "?limit=1")["data"][0]
    assert set(row) == {
        "index", "config", "config_type", "input_type", "priority", "status",
        "dependent_idx", "pid", "process_start", "process_end", "dispatch",
        "duration", "state", "threads", "vmrss_kb",
        "log_file", "debug_log_file", "comments_file", "waits_for",
    }


def test_duration_is_seconds_between_start_and_end(client, sched_db):
    body = _get(client, "?status=Completed&limit=5000")
    assert body["data"], "fixture should contain Completed rows"
    assert all(row["duration"] == 30.0 for row in body["data"])


def test_duration_is_none_when_a_timestamp_is_missing(client, sched_db):
    body = _get(client, "?status=Ready&limit=5000")
    assert all(row["duration"] is None for row in body["data"])


# ---------------------------------------------------------------------------
# limit / offset
# ---------------------------------------------------------------------------


def test_default_limit_is_applied(client, sched_db, monkeypatch):
    """With no limit the response is capped, and says so in the envelope."""
    monkeypatch.setattr(scheduler_bp, "DEFAULT_LIMIT", 4)
    body = _get(client)
    assert body["count"] == 4
    assert body["limit"] == 4
    assert body["offset"] == 0
    assert body["total"] == TOTAL_ROWS
    assert body["has_more"] is True


def test_limit_caps_the_rows_but_not_the_total(client, sched_db):
    body = _get(client, "?limit=3")
    assert body["count"] == 3
    assert body["total"] == TOTAL_ROWS
    assert body["has_more"] is True


def test_offset_pages_through_without_gaps_or_overlap(client, sched_db):
    seen = []
    for offset in range(0, TOTAL_ROWS, 10):
        # order=asc: the default is now "active first", which deliberately
        # does not tile in index order.
        page = _get(client, f"?limit=10&offset={offset}&order=asc")
        assert page["offset"] == offset
        seen.extend(row["index"] for row in page["data"])
    assert seen == list(range(TOTAL_ROWS)), "pages must tile the table in index order"


def test_last_page_reports_has_more_false(client, sched_db):
    body = _get(client, f"?limit=10&offset={TOTAL_ROWS - 5}")
    assert body["count"] == 5
    assert body["has_more"] is False


def test_offset_past_the_end_is_an_empty_page_not_an_error(client, sched_db):
    body = _get(client, "?limit=10&offset=100000")
    assert body["data"] == []
    assert body["count"] == 0
    assert body["total"] == TOTAL_ROWS
    assert body["has_more"] is False


def test_limit_zero_returns_counts_without_rows(client, sched_db):
    """The Overview tab wants totals only; it should download no rows."""
    body = _get(client, "?limit=0")
    assert body["data"] == []
    assert body["count"] == 0
    assert body["limit"] == 0
    assert body["total"] == TOTAL_ROWS
    assert body["counts"] == EXPECTED_COUNTS


def test_paging_is_done_in_sql_not_in_python(client, sched_db, monkeypatch):
    """Fetching everything and slicing keeps the memory cost we are removing."""
    executed = []
    real_connect = sqlite3.connect

    def spy_connect(*args, **kwargs):
        conn = real_connect(*args, **kwargs)
        conn.set_trace_callback(executed.append)
        return conn

    monkeypatch.setattr(sqlite3, "connect", spy_connect)
    _get(client, "?limit=3&offset=2")

    page_sql = [s for s in executed if "LIMIT" in s.upper()]
    assert page_sql, f"no LIMIT reached SQLite; statements were {executed}"
    assert "OFFSET" in page_sql[0].upper()
    assert any("GROUP BY" in s.upper() for s in executed), (
        "counts must come from a GROUP BY, not from counting the page"
    )


# ---------------------------------------------------------------------------
# Bounds validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "query",
    [
        "?limit=abc",
        "?limit=1.5",
        "?limit=-1",
        "?limit=999999999",
        "?limit=all%20rows",
        "?offset=abc",
        "?offset=-1",
        "?offset=1e9",
        "?is_ready=maybe",
    ],
)
def test_bad_parameters_are_a_400_with_an_error(client, sched_db, query):
    resp = client.get("/api/scheduler" + query)
    assert resp.status_code == 400, resp.data
    body = resp.get_json()
    assert body["error"]
    assert body["success"] is False


def test_the_maximum_limit_is_enforced(client, sched_db):
    resp = client.get(f"/api/scheduler?limit={scheduler_bp.MAX_LIMIT + 1}")
    assert resp.status_code == 400
    error = resp.get_json()["error"]
    assert str(scheduler_bp.MAX_LIMIT) in error


def test_the_maximum_limit_itself_is_accepted(client, sched_db):
    body = _get(client, f"?limit={scheduler_bp.MAX_LIMIT}")
    assert body["limit"] == scheduler_bp.MAX_LIMIT
    assert body["count"] == TOTAL_ROWS


def test_empty_limit_and_offset_fall_back_to_the_defaults(client, sched_db):
    body = _get(client, "?limit=&offset=")
    assert body["limit"] == scheduler_bp.DEFAULT_LIMIT
    assert body["offset"] == 0


# ---------------------------------------------------------------------------
# Aggregates
# ---------------------------------------------------------------------------


def test_counts_cover_the_whole_table_not_the_page(client, sched_db):
    body = _get(client, "?limit=2")
    assert body["count"] == 2
    assert body["counts"] == EXPECTED_COUNTS
    assert sum(body["counts"].values()) == body["total"] == TOTAL_ROWS


def test_counts_by_input_type_and_config_type(client, sched_db):
    body = _get(client, "?limit=0")
    assert sum(body["counts_by_input_type"].values()) == TOTAL_ROWS
    assert set(body["counts_by_input_type"]) == {"Daily", "Reprocess"}
    assert sum(body["counts_by_config_type"].values()) == TOTAL_ROWS
    assert set(body["counts_by_config_type"]) == {"science", "masterframe"}
    assert sum(body["counts_by_dispatch"].values()) == TOTAL_ROWS
    # Fixture: one of the two Processing rows is dispatched to balmer;
    # everything else (including the other Processing row) is local / proton.
    assert body["counts_by_dispatch"] == {"proton": TOTAL_ROWS - 1, "balmer": 1}


def test_dispatch_filter_selects_hosts(client, sched_db):
    balmer = _get(client, "?dispatch=balmer&limit=5000")
    assert balmer["count"] == 1
    assert all(row["dispatch"] == "balmer" for row in balmer["data"])

    local = _get(client, "?dispatch=proton&limit=5000")
    assert local["count"] == TOTAL_ROWS - 1
    assert all(not row["dispatch"] for row in local["data"])

    both = _get(client, "?dispatch=proton,balmer&limit=0")
    assert both["total"] == TOTAL_ROWS


def test_dispatch_filter_proton_keeps_rows_claimed_by_proton(client, sched_db):
    """The Host box counts a literal 'proton' with the empty rows; the filter must match it too (known-04)."""
    conn = sqlite3.connect(sched_db)
    conn.execute("UPDATE scheduler SET dispatch = 'proton' WHERE \"index\" = 0")
    conn.commit()
    conn.close()

    body = _get(client, "?dispatch=proton&limit=0")
    assert body["total"] == body["counts_all_by_dispatch"]["proton"] == TOTAL_ROWS - 1
    assert _get(client, "?dispatch=balmer,proton&limit=0")["total"] == TOTAL_ROWS


@pytest.mark.parametrize("param", ["status", "config_type", "input_type", "dispatch"])
def test_empty_filter_matches_nothing(client, sched_db, param):
    body = _get(client, f"?{param}=&limit=0")
    assert body["total"] == 0


@pytest.mark.parametrize("param", ["status", "config_type", "input_type", "dispatch"])
def test_counts_all_survive_a_filter(client, sched_db, param):
    """The checkbox labels come from counts_all, so they have to survive a
    filter that would otherwise zero out every other option."""
    body = _get(client, f"?{param}=science&limit=0") if param == "config_type" else (
        _get(client, f"?{param}=Ready&limit=0") if param == "status" else (
            _get(client, f"?{param}=Daily&limit=0") if param == "input_type" else
            _get(client, f"?{param}=proton&limit=0")
        )
    )
    assert body["counts_all"] == EXPECTED_COUNTS
    assert "proton" in body["counts_all_by_dispatch"]
    assert sum(body["counts_all_by_dispatch"].values()) == TOTAL_ROWS


def test_counts_follow_the_filters(client, sched_db):
    body = _get(client, "?status=Failed&limit=0")
    assert body["counts"] == {"Failed": EXPECTED_COUNTS["Failed"]}
    assert body["total"] == EXPECTED_COUNTS["Failed"]


def test_status_filter_still_selects_rows(client, sched_db):
    body = _get(client, "?status=Processing&limit=5000")
    assert body["count"] == EXPECTED_COUNTS["Processing"]
    assert {row["status"] for row in body["data"]} == {"Processing"}


def test_config_type_and_is_ready_filters_still_work(client, sched_db):
    body = _get(client, "?config_type=science&limit=5000")
    assert {row["config_type"] for row in body["data"]} == {"science"}

    ready = _get(client, "?is_ready=1&limit=0")
    assert ready["total"] == EXPECTED_COUNTS["Ready"]


# ---------------------------------------------------------------------------
# /proc reads
# ---------------------------------------------------------------------------


def test_proc_is_only_read_for_rows_on_the_page(client, sched_db, proc_calls):
    """The two Processing rows sit at the end of the table in index order; a
    first page that stops short of them must not cost a /proc read."""
    _get(client, "?limit=5&order=asc")
    assert proc_calls == []


def test_proc_is_read_for_live_rows_on_the_page(client, sched_db, proc_calls):
    body = _get(client, "?status=Processing&limit=5000")
    assert body["count"] == 2
    # Same pid on both rows -> memoised to a single read.
    assert proc_calls == [4242]
    assert all(row["state"] is None for row in body["data"])


def test_terminal_rows_never_touch_proc(client, sched_db, proc_calls, monkeypatch):
    """A pid on a Completed/Failed row refers to a process that has exited (or
    to a recycled pid), so reading /proc for it is misleading as well as slow."""
    import sqlite3 as _sqlite3

    conn = _sqlite3.connect(sched_db)
    conn.execute("UPDATE scheduler SET pid = 4242 WHERE status != 'Processing'")
    conn.commit()
    conn.close()

    body = _get(client, "?status=Completed&limit=5000")
    assert body["count"] == EXPECTED_COUNTS["Completed"]
    assert proc_calls == []
    for row in body["data"]:
        assert row["pid"] == 4242
        assert row["state"] is None
        assert row["threads"] is None
        assert row["vmrss_kb"] is None


def test_live_proc_values_are_passed_through(client, sched_db, monkeypatch):
    from app.utils import ProcStatus

    monkeypatch.setattr(
        scheduler_bp,
        "read_proc_status",
        lambda pid: ProcStatus(pid=pid, state="R (running)", threads=7, vmrss_kb=123),
    )
    row = _get(client, "?status=Processing&limit=1")["data"][0]
    assert (row["state"], row["threads"], row["vmrss_kb"]) == ("R (running)", 7, 123)


# ---------------------------------------------------------------------------
# Guards on the rest of the module (these were fixed; keep them fixed)
# ---------------------------------------------------------------------------


def test_rerun_still_reports_not_implemented(auth_client):
    resp = auth_client.post("/api/rerun")
    assert resp.status_code == 501
    assert resp.get_json()["success"] is False


@pytest.mark.parametrize(
    "endpoint", ["/api/rerun-task", "/api/stash-task", "/api/remove-task"]
)
def test_mutations_stay_post_only_and_authenticated(client, endpoint):
    assert client.get(endpoint).status_code == 405
    assert client.post(endpoint, json={"index": 0}).status_code == 401


# ---------------------------------------------------------------------------
# The live database (read-only)
# ---------------------------------------------------------------------------


@pytest.mark.integration
def test_live_scheduler_page_matches_the_live_totals(client):
    import os

    if not os.path.exists(scheduler_bp.SCHEDULER_DB_PATH):
        pytest.skip("no live scheduler.db on this host")

    body = _get(client, "?limit=10")
    assert body["count"] == 10
    assert body["limit"] == 10

    conn = sqlite3.connect(f"file:{scheduler_bp.SCHEDULER_DB_PATH}?mode=ro", uri=True)
    try:
        expected_total = conn.execute("SELECT COUNT(*) FROM scheduler").fetchone()[0]
        expected_counts = dict(
            conn.execute("SELECT status, COUNT(*) FROM scheduler GROUP BY status")
        )
    finally:
        conn.close()

    # The queue moves between the two reads, so compare shape and magnitude
    # rather than demanding equality of a live counter.
    assert body["total"] > 0
    assert abs(body["total"] - expected_total) < 500
    assert set(body["counts"]) == set(expected_counts)


@pytest.mark.integration
def test_live_paged_response_is_far_smaller_than_the_full_one(client):
    import os

    if not os.path.exists(scheduler_bp.SCHEDULER_DB_PATH):
        pytest.skip("no live scheduler.db on this host")

    paged = client.get("/api/scheduler?limit=100")
    assert paged.status_code == 200
    # The unpaged response is ~51 MB; one page must be a rounding error next
    # to it. 1 MB is a deliberately loose ceiling for 100 rows (~32 kB).
    assert len(paged.data) < 1_000_000


# ---------------------------------------------------------------------------
# order=desc
# ---------------------------------------------------------------------------


def test_order_asc_returns_ascending_indices(client, sched_db):
    resp = client.get("/api/scheduler", query_string={"limit": 5, "order": "asc"})
    rows = resp.get_json()["data"]
    indices = [r["index"] for r in rows]
    assert indices == sorted(indices)


def test_order_desc_returns_the_newest_rows_first(client, sched_db):
    """The queue's active rows sit at the high end of `index`; without this a
    client would have to fetch `total` first just to compute an offset."""
    asc = client.get("/api/scheduler", query_string={"limit": 5}).get_json()
    desc = client.get("/api/scheduler", query_string={"limit": 5, "order": "desc"}).get_json()

    desc_indices = [r["index"] for r in desc["data"]]
    assert desc_indices == sorted(desc_indices, reverse=True)
    assert desc["total"] == asc["total"]
    if desc["total"] > 5:
        assert desc_indices[0] > asc["data"][0]["index"]


def test_order_is_case_insensitive(client, sched_db):
    resp = client.get("/api/scheduler", query_string={"limit": 3, "order": "DESC"})
    assert resp.status_code == 200


def test_order_rejects_anything_else(client):
    """Guards against the value reaching the ORDER BY as raw SQL."""
    for bad in ("index", "1; DROP TABLE scheduler", "ascending", "rand()"):
        resp = client.get("/api/scheduler", query_string={"order": bad})
        assert resp.status_code == 400, bad
        assert "order" in resp.get_json()["error"]


def test_order_desc_composes_with_offset(client, sched_db):
    page1 = client.get("/api/scheduler", query_string={"limit": 3, "order": "desc"}).get_json()
    page2 = client.get(
        "/api/scheduler", query_string={"limit": 3, "offset": 3, "order": "desc"}
    ).get_json()
    if page1["total"] >= 6:
        assert page1["data"][-1]["index"] > page2["data"][0]["index"]


# ---------------------------------------------------------------------------
# order=active - regression guard
# ---------------------------------------------------------------------------


def test_active_is_the_default_order(client, sched_db):
    """Regression: the queue page briefly ordered by index descending, and the
    running jobs vanished from it entirely.

    On the live table Processing spanned index 395,171-506,764 while the newest
    1,000 rows all started above 511,250 - the highest indices are freshly
    *Completed* jobs, not active ones - so a newest-first page contained none of
    the 21 running jobs. Running work must lead the default page.
    """
    default = _get(client, "?limit=5000")
    explicit = _get(client, "?limit=5000&order=active")
    assert [r["index"] for r in default["data"]] == [r["index"] for r in explicit["data"]]

    statuses = [str(r["status"]).lower() for r in default["data"]]
    processing = [i for i, s in enumerate(statuses) if s == "processing"]
    assert processing, "fixture should contain Processing rows"
    other = [i for i, s in enumerate(statuses) if s != "processing"]
    assert max(processing) < min(other), "every Processing row must precede the rest"


def test_active_order_survives_a_small_page(client, sched_db):
    """The bug was only visible because the page was bounded: a tiny limit must
    still surface the running jobs."""
    body = _get(client, "?limit=1&order=active")
    assert body["count"] == 1
    assert str(body["data"][0]["status"]).lower() == "processing"


def test_active_order_breaks_ties_by_index_ascending(client, sched_db):
    """Within a status, longest-queued first - the order the scheduler works."""
    body = _get(client, "?status=Ready&limit=5000&order=active")
    indices = [r["index"] for r in body["data"]]
    assert indices == sorted(indices)


# ---------------------------------------------------------------------------
# Multi-value filters, search, and whole-table counts
# ---------------------------------------------------------------------------


def _statuses_in(body):
    return {str(r["status"]).lower() for r in body["data"]}


def test_every_status_is_reachable_through_its_own_filter(client, sched_db):
    """Regression: with filtering done client-side over a fixed window, any
    status outside that window returned zero rows even though the filter showed
    a non-zero count next to it. On the live table that hid Failed (42,319),
    Stashed (6,937), Completed (4,327) and Rejected (685) completely.
    """
    all_statuses = _get(client, "?limit=0")["counts"]
    assert len(all_statuses) > 1, "fixture needs several statuses to be meaningful"

    for status, expected in all_statuses.items():
        body = _get(client, f"?status={status}&limit=100")
        assert body["total"] == expected, status
        assert body["data"], f"{status} must return rows, not an empty page"
        assert _statuses_in(body) == {status.lower()}


def test_status_accepts_multiple_values(client, sched_db):
    counts = _get(client, "?limit=0")["counts"]
    picked = sorted(counts)[:2]
    if len(picked) < 2:
        pytest.skip("fixture has only one status")

    body = _get(client, f"?status={','.join(picked)}&limit=5000")
    assert body["total"] == sum(counts[p] for p in picked)
    assert _statuses_in(body) == {p.lower() for p in picked}

    repeated = _get(client, "?" + "&".join(f"status={p}" for p in picked) + "&limit=5000")
    assert repeated["total"] == body["total"]


def test_status_filter_is_case_insensitive(client, sched_db):
    status = sorted(_get(client, "?limit=0")["counts"])[0]
    lower = _get(client, f"?status={status.lower()}&limit=0")["total"]
    upper = _get(client, f"?status={status.upper()}&limit=0")["total"]
    assert lower == upper > 0


def test_search_matches_the_config_path(client, sched_db):
    sample = _get(client, "?limit=1&order=asc")["data"][0]["config"]
    fragment = sample.split("/")[-1][:6]
    body = _get(client, f"?search={fragment}&limit=5000")
    assert body["total"] >= 1
    assert all(fragment in r["config"] for r in body["data"])


def test_search_wildcards_are_escaped_not_interpreted(client, sched_db):
    """A bare % would otherwise match every row."""
    total = _get(client, "?limit=0")["total"]
    body = _get(client, "?search=%&limit=0")
    assert body["total"] < total or total == 0


def test_counts_all_ignores_the_filters(client, sched_db):
    """The filter checkboxes must keep showing what each option would yield;
    using the filtered counts there collapses every other option to zero."""
    unfiltered = _get(client, "?limit=0")
    status = sorted(unfiltered["counts"])[0]
    filtered = _get(client, f"?status={status}&limit=0")

    assert filtered["counts"] == {status: unfiltered["counts"][status]}
    assert filtered["counts_all"] == unfiltered["counts"]
    assert filtered["total_all"] == unfiltered["total"]
    assert filtered["total"] == unfiltered["counts"][status]


def test_paging_covers_a_filtered_set_exactly_once(client, sched_db):
    """Walking the pager must visit every matching row, once."""
    status = max(_get(client, "?limit=0")["counts"].items(), key=lambda kv: kv[1])[0]
    total = _get(client, f"?status={status}&limit=0")["total"]

    seen = []
    for offset in range(0, total, 3):
        seen.extend(r["index"] for r in _get(client, f"?status={status}&limit=3&offset={offset}")["data"])

    assert len(seen) == total
    assert len(set(seen)) == total, "pages must not overlap"


def test_too_many_filter_values_is_a_400(client, sched_db):
    resp = client.get("/api/scheduler", query_string={"status": ",".join(str(i) for i in range(60))})
    assert resp.status_code == 400
    assert "status" in resp.get_json()["error"]


# ---------------------------------------------------------------------------
# Empty vs absent filter values
#
# The UI filter groups are checkboxes, so "no box ticked" is a real selection
# meaning "show me nothing". Treating it the same as "no filter" showed the
# whole table instead - the exact opposite of what was asked for.
# ---------------------------------------------------------------------------


def test_absent_filter_means_no_constraint(client, sched_db):
    body = _get(client, "?limit=0")
    assert body["total"] == sum(EXPECTED_COUNTS.values())


@pytest.mark.parametrize("param", ["status", "config_type", "input_type"])
def test_present_but_empty_filter_matches_nothing(client, sched_db, param):
    body = _get(client, f"?{param}=&limit=5000")
    assert body["total"] == 0
    assert body["data"] == []


@pytest.mark.parametrize("param", ["status", "config_type", "input_type"])
def test_an_empty_filter_still_reports_whole_table_counts(client, sched_db, param):
    """The checkbox labels come from counts_all, so they have to survive a
    selection that matches nothing - otherwise every box would read (0) and
    there would be no way to tell what re-ticking one would give you."""
    body = _get(client, f"?{param}=&limit=0")
    assert body["counts_all"] == EXPECTED_COUNTS
    assert body["total_all"] == sum(EXPECTED_COUNTS.values())


def test_empty_filter_is_not_confused_with_a_whitespace_value(client, sched_db):
    """', ,' is still an empty selection, not a search for a blank status."""
    body = _get(client, "?status=,%20,&limit=0")
    assert body["total"] == 0


def test_one_empty_group_wins_over_a_populated_one(client, sched_db):
    """Filter groups are ANDed: nothing ticked in any one of them means no rows,
    whatever the others say."""
    body = _get(client, "?status=Processing&config_type=&limit=0")
    assert body["total"] == 0
