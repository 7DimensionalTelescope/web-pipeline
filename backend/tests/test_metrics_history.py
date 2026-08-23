"""Time history for the System Status Monitor.

The dashboard used to show only the current sample, because that is all
/tmp/system_status.json holds. These cover the store that keeps the series and
the endpoint that serves it -- including the two things easiest to get quietly
wrong: recording a stale snapshot as if it were current, and zero-filling gaps
so a dead monitor looks like an idle machine.

Storage is not recorded (disk occupancy is slow and near-monotonic; the bar on
the dashboard already says everything a chart would). test_storage_is_not_
recorded pins that, so it stays a decision rather than an oversight.
"""

import time

import pytest

from app import metrics_history as mh


def status_at(when, cpu=10.0, mem=20.0, gpus=2):
    """A snapshot shaped exactly like the host monitor's file."""
    stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(when))
    return {
        "cpu": {"percent": cpu, "cores": [1.0, 2.0], "timestamp": stamp},
        "memory": {"total": 1000, "used": 200, "percent": mem, "timestamp": stamp},
        "disk": {
            "partitions": [{"name": "Lyman data1", "total": 100, "used": 88, "percent": 88.6}],
            "timestamp": stamp,
        },
        "gpu": {
            "info": [
                {"index": i, "used": 100 * (i + 1), "total": 1000,
                 "temperature": 38 + i, "utilization": 5 * (i + 1)}
                for i in range(gpus)
            ],
            "timestamp": stamp,
        },
        "network": {"download_speed": 2821.88, "upload_speed": 117.91, "timestamp": stamp},
        "io": {"read_speed": 8.75, "write_speed": 2.33, "timestamp": stamp},
    }


@pytest.fixture()
def slot():
    """A sample-slot boundary, so tests can address individual buckets."""
    return int(time.time()) // mh.SAMPLE_INTERVAL * mh.SAMPLE_INTERVAL


# ---------------------------------------------------------------------------
# Recording
# ---------------------------------------------------------------------------


def test_a_sample_comes_back_out_as_history(slot):
    mh.record(status_at(slot, cpu=42.0), now=slot)

    out = mh.history(slot - 60, slot + 60, points=100)
    assert out["metrics"]["cpu_percent"]["points"][0][1] == 42.0


def test_repeat_writes_in_one_slot_collapse_to_one_row(slot):
    """All five uWSGI workers may offer the same slot; the row is keyed on it."""
    mh.record(status_at(slot, cpu=42.0), now=slot)
    mh.record(status_at(slot, cpu=99.0), now=slot + mh.SAMPLE_INTERVAL - 1)

    points = mh.history(slot - 60, slot + 60, points=100)["metrics"]["cpu_percent"]["points"]
    assert len(points) == 1
    # First write wins - the alternative, averaging two views of the same
    # instant, would weight whichever worker happened to poll more often.
    assert points[0][1] == 42.0


def test_consecutive_slots_are_separate_samples(slot):
    mh.record(status_at(slot, cpu=10.0), now=slot)
    mh.record(status_at(slot, cpu=20.0), now=slot + mh.SAMPLE_INTERVAL)

    points = mh.history(slot - 60, slot + 60, points=100)["metrics"]["cpu_percent"]["points"]
    assert [p[1] for p in points] == [10.0, 20.0]


def test_a_stale_snapshot_is_not_recorded_as_current(slot):
    """If the host monitor dies, its file keeps its last values forever. Storing
    them each slot would draw a flat line that looks like a healthy idle host."""
    stale = status_at(slot - mh.MAX_BLOCK_AGE - 60, cpu=42.0)

    assert mh.record(stale, now=slot) is None
    assert mh.history(slot - 3600, slot + 60)["metrics"]["cpu_percent"]["points"] == []


def test_one_stale_block_does_not_discard_the_fresh_ones(slot):
    """The blocks carry independent timestamps and independent update threads."""
    snapshot = status_at(slot, cpu=42.0)
    snapshot["network"]["timestamp"] = time.strftime(
        "%Y-%m-%d %H:%M:%S", time.localtime(slot - mh.MAX_BLOCK_AGE - 60)
    )

    mh.record(snapshot, now=slot)

    metrics = mh.history(slot - 60, slot + 60)["metrics"]
    assert metrics["cpu_percent"]["points"][0][1] == 42.0
    assert metrics["net_down"]["points"] == []


def test_an_empty_status_file_records_nothing(slot):
    assert mh.record({}, now=slot) is None


def test_non_numeric_readings_are_dropped_not_coerced(slot):
    snapshot = status_at(slot)
    snapshot["cpu"]["percent"] = "n/a"
    snapshot["io"]["read_speed"] = True  # isinstance(True, int) is True

    mh.record(snapshot, now=slot)

    metrics = mh.history(slot - 60, slot + 60)["metrics"]
    assert metrics["cpu_percent"]["points"] == []
    assert metrics["io_read"]["points"] == []
    assert metrics["mem_percent"]["points"][0][1] == 20.0


def test_storage_is_not_recorded(slot):
    """Explicitly out of scope. Disk occupancy moves in hours and the monitor
    only refreshes it once a minute; the existing bar says as much as a chart
    could. Recording it would also be the one metric whose series never fits in
    the same 0-100 shape as the rest."""
    mh.record(status_at(slot), now=slot)

    out = mh.history(slot - 60, slot + 60)
    assert "disk" not in out
    assert not any("disk" in name or "partition" in name for name in out["metrics"])


# ---------------------------------------------------------------------------
# GPUs
# ---------------------------------------------------------------------------


def test_each_gpu_gets_its_own_series(slot):
    mh.record(status_at(slot, gpus=2), now=slot)

    gpus = mh.history(slot - 60, slot + 60)["gpus"]
    assert [g["index"] for g in gpus] == [0, 1]
    assert gpus[0]["metrics"]["utilization"]["points"][0][1] == 5.0
    assert gpus[1]["metrics"]["utilization"]["points"][0][1] == 10.0


def test_gpu_memory_is_stored_as_a_percentage(slot):
    """The monitor reports MB used and MB total; the chart wants one axis that
    means the same thing for every card."""
    mh.record(status_at(slot, gpus=1), now=slot)

    gpu = mh.history(slot - 60, slot + 60)["gpus"][0]
    assert gpu["metrics"]["mem_percent"]["points"][0][1] == 10.0  # 100 of 1000 MB
    assert gpu["metrics"]["temperature"]["points"][0][1] == 38.0


def test_a_host_with_no_gpu_yields_no_gpu_series(slot):
    mh.record(status_at(slot, gpus=0), now=slot)
    assert mh.history(slot - 60, slot + 60)["gpus"] == []


# ---------------------------------------------------------------------------
# Bucketing
# ---------------------------------------------------------------------------


def _aligned_start(slot, samples):
    """A start that sits on a bucket edge for a ``points=1`` request of this width.

    Buckets are floored against the epoch, not against the requested start, so
    that redrawing the chart a second later does not shuffle every point into a
    different bucket. That does mean an arbitrary start straddles two buckets,
    which is fine for a chart and inconvenient for an assertion.
    """
    width = samples * mh.SAMPLE_INTERVAL
    return (slot // width) * width - width


def _write_run(start, values):
    for i, cpu in enumerate(values):
        when = start + i * mh.SAMPLE_INTERVAL
        mh.record(status_at(when, cpu=cpu), now=when)


def test_samples_are_averaged_into_buckets(slot):
    start = _aligned_start(slot, 4)
    _write_run(start, [10.0, 20.0, 30.0, 40.0])

    # One bucket wide enough to hold all four.
    out = mh.history(start, start + 4 * mh.SAMPLE_INTERVAL, points=1)
    (point,) = out["metrics"]["cpu_percent"]["points"]
    assert point[1] == 25.0


def test_a_bucket_carries_its_peak_as_well_as_its_mean(slot):
    """A 20-second spike averaged over a five-minute bucket disappears, and the
    spike is usually the thing being looked for."""
    start = _aligned_start(slot, 4)
    _write_run(start, [1.0, 1.0, 97.0, 1.0])

    (point,) = mh.history(start, start + 4 * mh.SAMPLE_INTERVAL, points=1)["metrics"]["cpu_percent"]["points"]
    _ts, mean, peak = point
    assert mean == 25.0 and peak == 97.0


def test_bucket_edges_do_not_move_when_the_window_slides(slot):
    """Two requests a few seconds apart must put a given sample in the same
    bucket, or the line visibly jitters on every 30-second poll."""
    start = _aligned_start(slot, 4)
    _write_run(start, [10.0, 20.0, 30.0, 40.0])

    span = 4 * mh.SAMPLE_INTERVAL
    first = mh.history(start, start + span, points=1)["metrics"]["cpu_percent"]["points"]
    second = mh.history(start - 1, start + span - 1, points=1)["metrics"]["cpu_percent"]["points"]
    assert first[0][0] == second[-1][0]


def test_empty_buckets_are_omitted_rather_than_zero_filled(slot):
    """A gap must read as "the monitor was not reporting", not "the host was
    idle". Zero-filling would invent a plausible-looking trough."""
    start = slot - 20 * mh.SAMPLE_INTERVAL
    mh.record(status_at(start, cpu=50.0), now=start)
    later = start + 15 * mh.SAMPLE_INTERVAL
    mh.record(status_at(later, cpu=50.0), now=later)

    points = mh.history(start, start + 20 * mh.SAMPLE_INTERVAL, points=20)["metrics"]["cpu_percent"]["points"]
    assert len(points) == 2
    assert points[1][0] - points[0][0] >= 14 * mh.SAMPLE_INTERVAL * 1000


def test_buckets_are_whole_multiples_of_the_sample_interval():
    """Otherwise buckets hold alternating counts of samples and the line
    develops a sawtooth that is an artefact of the bucketing, not the host."""
    for points in (1, 7, 100, 300, 999):
        bucket = mh.bucket_seconds_for(0, 86400, points)
        assert bucket % mh.SAMPLE_INTERVAL == 0
        assert 86400 / bucket <= points + 1


def test_points_are_milliseconds_so_the_browser_reads_them_directly(slot):
    mh.record(status_at(slot), now=slot)
    out = mh.history(slot - 60, slot + 60)
    assert out["metrics"]["cpu_percent"]["points"][0][0] == pytest.approx(slot * 1000, abs=60_000)
    assert out["start"] == (slot - 60) * 1000


# ---------------------------------------------------------------------------
# Caching
# ---------------------------------------------------------------------------


def test_the_same_window_is_not_aggregated_twice(slot, monkeypatch):
    """A 30-day aggregate takes ~490 ms. Several dashboards left open must not
    each run it."""
    mh.record(status_at(slot, cpu=42.0), now=slot)
    first = mh.history(slot - 3600, slot + 60)

    calls = []
    real_connect = mh._connect
    monkeypatch.setattr(mh, "_connect", lambda: calls.append(1) or real_connect())

    second = mh.history(slot - 3600, slot + 60)
    assert second == first
    assert calls == []


def test_polls_a_few_seconds_apart_still_hit_the_cache(slot):
    """The window slides with the wall clock, so an unaligned cache key would
    miss on every single poll and cache nothing at all."""
    mh.record(status_at(slot, cpu=42.0), now=slot)

    mh.history(slot - 3600, slot)
    before = len(mh._history_cache)
    mh.history(slot - 3600 + 1, slot + 1)
    assert len(mh._history_cache) == before


def test_a_wider_range_is_cached_for_longer(slot):
    """A 30-day view's buckets are 2.4 h wide, so it cannot go visibly stale in
    a minute; an hour's buckets are 20 s and must not."""
    narrow = mh._cache_ttl(mh.bucket_seconds_for(0, 3600, 300))
    wide = mh._cache_ttl(mh.bucket_seconds_for(0, 30 * 86400, 300))
    # An hour buckets to 20s, so half a bucket is 10s - well under the ceiling.
    assert mh.CACHE_TTL_MIN <= narrow <= 15
    assert wide == mh.CACHE_TTL_MAX
    assert narrow < wide


def test_an_expired_entry_is_re_read(slot, monkeypatch):
    mh.record(status_at(slot, cpu=42.0), now=slot)
    mh.history(slot - 3600, slot + 60)

    monkeypatch.setattr(mh, "CACHE_TTL_MIN", 0.0)
    monkeypatch.setattr(mh, "CACHE_TTL_MAX", 0.0)
    mh.clear_history_cache()

    mh.record(status_at(slot + mh.SAMPLE_INTERVAL, cpu=7.0), now=slot + mh.SAMPLE_INTERVAL)
    # points=400 over this 3660s window buckets at exactly SAMPLE_INTERVAL, so
    # the two samples are always two points. At the default 300 the bucket is
    # 20s and whether they merge depends on the parity of the current clock.
    points = mh.history(slot - 3600, slot + 60, points=400)["metrics"]["cpu_percent"]["points"]
    assert [p[1] for p in points] == [42.0, 7.0]


# ---------------------------------------------------------------------------
# Retention
# ---------------------------------------------------------------------------


def test_old_samples_are_pruned(slot):
    old = slot - 86400 * 400
    mh.record(status_at(old), now=old)
    mh.record(status_at(slot), now=slot)

    mh.prune(before=slot - 86400)

    assert mh.history(old - 60, old + 60)["metrics"]["cpu_percent"]["points"] == []
    assert mh.history(slot - 60, slot + 60)["metrics"]["cpu_percent"]["points"] != []


def test_pruning_takes_the_gpu_rows_with_it(slot):
    """Two tables, one retention window; forgetting the second one leaves the
    GPU table growing without bound."""
    old = slot - 86400 * 400
    mh.record(status_at(old), now=old)

    mh.prune(before=slot - 86400)

    assert mh.history(old - 60, old + 60)["gpus"] == []


# ---------------------------------------------------------------------------
# The endpoint
# ---------------------------------------------------------------------------


def test_endpoint_returns_the_series(client, slot):
    mh.record(status_at(slot, cpu=42.0), now=slot)

    body = client.get("/api/status-history?hours=1").get_json()
    assert body["metrics"]["cpu_percent"]["points"][0][1] == 42.0
    assert body["metrics"]["cpu_percent"]["unit"] == "%"
    assert body["metrics"]["cpu_percent"]["label"] == "CPU"


def test_endpoint_reports_the_bucket_it_chose(client, slot):
    """The chart needs it to label the axis honestly - "5-minute mean" is a
    different claim from "10-second sample"."""
    body = client.get("/api/status-history?hours=24&points=100").get_json()
    assert body["bucket_seconds"] >= mh.SAMPLE_INTERVAL
    assert body["bucket_seconds"] % mh.SAMPLE_INTERVAL == 0
    assert body["sample_interval"] == mh.SAMPLE_INTERVAL


def test_endpoint_covers_every_metric_except_storage(client, slot):
    mh.record(status_at(slot), now=slot)

    body = client.get("/api/status-history?hours=1").get_json()
    assert set(body["metrics"]) == {
        "cpu_percent", "mem_percent", "net_down", "net_up", "io_read", "io_write",
    }
    assert len(body["gpus"]) == 2


@pytest.mark.parametrize("query", ["hours=0", "hours=-3", "hours=99999", "hours=abc", "points=x"])
def test_endpoint_rejects_nonsense_ranges(client, query):
    assert client.get(f"/api/status-history?{query}").status_code == 400


def test_endpoint_clamps_the_point_count(client):
    """Bounded so a hand-typed points=1000000 cannot ask SQLite for a million
    buckets of a table with a few hundred thousand rows."""
    body = client.get("/api/status-history?hours=24&points=1000000").get_json()
    assert body["bucket_seconds"] >= mh.SAMPLE_INTERVAL


def test_an_empty_history_is_an_empty_series_not_an_error(client):
    """Right after deployment there is nothing recorded yet, and the dashboard
    has to render that as "no data yet" rather than an error banner."""
    resp = client.get("/api/status-history?hours=1")
    assert resp.status_code == 200
    assert resp.get_json()["metrics"]["cpu_percent"]["points"] == []


# ---------------------------------------------------------------------------
# Sampling from /api/status
# ---------------------------------------------------------------------------


def test_polling_status_records_a_sample(client, monkeypatch, slot):
    """The fallback path: even with no sampler thread, history accrues while
    somebody has the dashboard open."""
    monkeypatch.setattr(mh, "read_status_file", lambda path=None: status_at(time.time(), cpu=42.0))
    mh._reset_schema_cache()

    assert client.get("/api/status").status_code == 200

    body = client.get("/api/status-history?hours=1").get_json()
    assert body["metrics"]["cpu_percent"]["points"][-1][1] == 42.0


def test_status_still_answers_when_history_cannot_be_written(client, monkeypatch):
    """History is a nicety. A read-only filesystem or a locked database must not
    take the status endpoint down with it."""
    monkeypatch.setattr(mh, "read_status_file", lambda path=None: status_at(time.time()))
    monkeypatch.setattr(mh, "_connect", lambda: (_ for _ in ()).throw(OSError("disk full")))
    mh._reset_schema_cache()

    resp = client.get("/api/status")
    assert resp.status_code == 200
    assert resp.get_json()["cpu"]["percent"] == 10.0


def test_retention_runs_on_the_request_path_too(monkeypatch, slot):
    """Hanging the sweep off the sampler alone would mean that on a host where
    the thread cannot run -- enable-threads missing from wsgi.ini -- samples
    still accumulate through /api/status but nothing ever deletes them."""
    swept = []
    monkeypatch.setattr(mh, "prune", lambda before=None: swept.append(before))
    monkeypatch.setattr(mh, "_prune_due", 0.0)

    mh.offer(status_at(slot), now=slot)
    assert len(swept) == 1

    # ...but not on every poll; the sweep is hourly.
    mh.offer(status_at(slot), now=slot + mh.SAMPLE_INTERVAL)
    assert len(swept) == 1


def test_offer_skips_a_slot_it_has_already_written(client, monkeypatch, slot):
    """Every open tab polls /api/status. Without the guard each one reopens the
    database to discover the row is already there."""
    calls = []
    monkeypatch.setattr(mh, "record", lambda status, now=None: calls.append(now))
    mh._reset_schema_cache()

    mh.offer({}, now=slot)
    mh.offer({}, now=slot + 1)
    assert len(calls) == 1

    mh.offer({}, now=slot + mh.SAMPLE_INTERVAL)
    assert len(calls) == 2
