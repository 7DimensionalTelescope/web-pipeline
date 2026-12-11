"""Caching and compression for the QA plot endpoint.

Loading a QA plot was slow for three compounding reasons:

  1. Postgres had no index on ``image_qa (image_type, date_obs)``, so every
     request sequentially scanned a 1 GB table.
  2. Nothing on the host compressed responses - ``gzip`` is commented out in
     nginx.conf - so a default 7-day plot shipped 2.5 MB of highly repetitive
     JSON uncompressed.
  3. The endpoint was ``no-store``, so switching tabs and coming back paid the
     full cost again even though a finished night's QA can never change.

(1) is a database migration. These tests cover (2) and (3).
"""

import gzip
import json

import pytest


def _decoded_json(resp):
    """The Werkzeug test client hands back the raw body, so gzip has to be
    undone here - which also proves the bytes really are a valid gzip stream."""
    body = resp.get_data()
    if resp.headers.get("Content-Encoding") == "gzip":
        body = gzip.decompress(body)
    return json.loads(body)


ROWS = [
    {"nightdate": "2025-01-01", "unit": "7DT01", "filter": "m650", "seeing": 1.0}
]


@pytest.fixture()
def stub_db(patch_get_db):
    class DB:
        calls = 0

        def get_image_qa(self, param=None, **kwargs):
            DB.calls += 1
            return list(ROWS)

    db = DB()
    DB.calls = 0
    patch_get_db(db)
    return DB


# ---------------------------------------------------------------------------
# Caching
# ---------------------------------------------------------------------------


def test_repeat_request_is_served_without_touching_the_database(client, stub_db):
    first = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert first.status_code == 200
    assert stub_db.calls == 1

    second = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert second.status_code == 200
    assert second.get_json() == first.get_json()
    # The whole point: the scan does not run again.
    assert stub_db.calls == 1


def test_a_different_range_is_a_different_cache_entry(client, stub_db):
    client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    client.get("/api/plot?param=seeing&dateMin=2025-02-01&dateMax=2025-02-03")
    assert stub_db.calls == 2


def test_version_is_part_of_the_cache_key(client, stub_db, patch_v1_handler):
    """v1 and v2 answer the same (param, range) with different numbers; keying
    only on the range would serve one pipeline's data for the other."""

    class V1:
        def get_image_qa(self, **kwargs):
            return [{"unit": "7DT01", "seeing": 99.0}]

    patch_v1_handler(V1)

    v2 = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    v1 = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03&version=v1"
    )
    assert v2.get_json() != v1.get_json()
    assert v1.get_json()[0]["seeing"] == 99.0


def test_clearing_the_cache_forces_a_refetch(client, stub_db):
    from app.blueprints.qa import clear_plot_cache

    client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert stub_db.calls == 1
    clear_plot_cache()
    client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert stub_db.calls == 2


def test_settled_ranges_are_cached_longer_than_live_ones(client, stub_db, monkeypatch):
    """A range that already ended cannot change; one ending today still can."""
    from datetime import date, timedelta

    from app.blueprints.qa import PLOT_CACHE_TTL_LIVE, PLOT_CACHE_TTL_SETTLED

    # Both ranges exceed GROUP_LIMIT, so they take the SQL-aggregated path rather than get_db().
    monkeypatch.setattr("app.blueprints.common.get_image_qa_grouped", lambda *a, **k: list(ROWS))

    today = date.today().isoformat()
    long_ago = (date.today() - timedelta(days=400)).isoformat()

    live = client.get(f"/api/plot?param=seeing&dateMin={long_ago}&dateMax={today}")
    settled = client.get(
        f"/api/plot?param=seeing&dateMin={long_ago}&dateMax=2024-01-01"
    )

    assert f"max-age={int(PLOT_CACHE_TTL_LIVE)}" in live.headers["Cache-Control"]
    assert f"max-age={int(PLOT_CACHE_TTL_SETTLED)}" in settled.headers["Cache-Control"]


def test_errors_are_not_cached(client, patch_get_db):
    """A transient database failure must not be pinned for an hour."""

    class Boom:
        calls = 0

        def get_image_qa(self, param=None, **kwargs):
            Boom.calls += 1
            if Boom.calls == 1:
                raise RuntimeError("connection reset")
            return list(ROWS)

    patch_get_db(Boom())

    first = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert first.status_code == 500

    second = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert second.status_code == 200
    assert second.get_json() == ROWS


# ---------------------------------------------------------------------------
# Serialisation
# ---------------------------------------------------------------------------


def test_dates_stay_rfc_2822_not_iso(client, patch_get_db):
    """The rows carry raw datetime objects and the endpoint no longer goes
    through ``jsonify``, so the date format has to be asserted explicitly.

    RFC 2822 names GMT; a bare ISO-8601 timestamp has no offset and ``new
    Date()`` reads it as *local* time. Swapping one for the other still parses
    in the browser but silently shifts every point by the viewer's UTC offset.
    """
    from datetime import date as _date
    from datetime import datetime as _datetime

    class DB:
        def get_image_qa(self, param=None, **kwargs):
            return [{
                "date_obs": _datetime(2025, 12, 25, 3, 46, 26),
                "nightdate": _date(2025, 12, 24),
                "unit": "7DT05",
                "seeing": 1.0,
            }]

    patch_get_db(DB())

    (row,) = client.get("/api/plot?param=seeing&dateMin=2025-12-24&dateMax=2025-12-25").get_json()
    assert row["date_obs"] == "Thu, 25 Dec 2025 03:46:26 GMT"
    assert row["nightdate"] == "Wed, 24 Dec 2025 00:00:00 GMT"


# ---------------------------------------------------------------------------
# Conditional requests
# ---------------------------------------------------------------------------


def test_matching_etag_gets_a_bodiless_304(client, stub_db):
    first = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    etag = first.headers.get("ETag")
    assert etag

    second = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"If-None-Match": etag},
    )
    assert second.status_code == 304
    assert second.get_data() == b""


def test_stale_etag_gets_the_full_body(client, stub_db):
    resp = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"If-None-Match": '"not-the-current-one"'},
    )
    assert resp.status_code == 200
    assert resp.get_json() == ROWS


def test_plot_keeps_its_own_cache_control_not_the_blanket_no_store(client, stub_db):
    """Every other /api/ route is no-store. This one revalidates instead, which
    is what makes the 304 above possible."""
    resp = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert "no-store" not in resp.headers["Cache-Control"]
    assert "must-revalidate" in resp.headers["Cache-Control"]


def test_other_api_routes_are_still_no_store(client, stub_db, tmp_path, monkeypatch):
    monkeypatch.setattr("app.blueprints.scheduler.SCHEDULER_DB_PATH", str(tmp_path / "scheduler.db"))
    resp = client.get("/api/scheduler?limit=0")
    assert resp.headers["Cache-Control"] == "no-store"


# ---------------------------------------------------------------------------
# Compression
# ---------------------------------------------------------------------------


@pytest.fixture()
def big_db(patch_get_db):
    """Comfortably over the compression threshold, and repetitive like the real
    payloads (one exptime, a dozen units, a handful of filters)."""

    class DB:
        def get_image_qa(self, param=None, **kwargs):
            return [
                {
                    "nightdate": "2025-01-01",
                    "unit": f"7DT{i % 12:02d}",
                    "filter": "m650",
                    "exptime": 100.0,
                    "image_name": f"T04100_m650_7DT{i % 12:02d}_20250101_{i:06d}_100s",
                    "seeing": i * 0.001,
                }
                for i in range(2000)
            ]

    patch_get_db(DB())
    return DB


def test_large_json_is_gzipped_when_the_client_accepts_it(client, big_db):
    resp = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "gzip"},
    )
    assert resp.status_code == 200
    assert resp.headers["Content-Encoding"] == "gzip"
    assert "Accept-Encoding" in resp.headers["Vary"]

    # Round-trips, and the compression is actually worth doing on this shape of
    # data (the real payloads compress 7.6x).
    payload = _decoded_json(resp)
    assert len(payload) == 2000
    raw = len(json.dumps(payload).encode())
    assert int(resp.headers["Content-Length"]) < raw / 3


def test_body_is_untouched_when_the_client_cannot_decode_gzip(client, big_db):
    resp = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "identity"},
    )
    assert resp.status_code == 200
    assert "Content-Encoding" not in resp.headers
    assert len(_decoded_json(resp)) == 2000


def test_small_responses_are_not_compressed(client, stub_db):
    """Below the threshold the gzip header costs more than it saves."""
    resp = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "gzip"},
    )
    assert "Content-Encoding" not in resp.headers


def test_compression_survives_the_cache(client, big_db):
    """A cache hit returns stored bytes; it must still be encoded correctly for
    whichever client asks for it."""
    client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "gzip"},
    )
    plain = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "identity"},
    )
    assert "Content-Encoding" not in plain.headers
    assert len(_decoded_json(plain)) == 2000

    zipped = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03",
        headers={"Accept-Encoding": "gzip"},
    )
    assert zipped.headers["Content-Encoding"] == "gzip"
    assert _decoded_json(zipped) == _decoded_json(plain)


def test_images_are_not_recompressed(client):
    """PNG is already compressed; gzipping it burns CPU to add bytes. It is also
    a streamed send_file response, which must not be buffered into memory."""
    resp = client.get(
        "/api/image?filename=/nope/not-a-real-file.png",
        headers={"Accept-Encoding": "gzip"},
    )
    assert "Content-Encoding" not in resp.headers
