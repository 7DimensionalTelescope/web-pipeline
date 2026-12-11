"""Endpoint contracts that the React frontend depends on.

None of these tests touch PostgreSQL: either the endpoint answers before it
would reach the database, or the database accessor is monkeypatched with a
recorder through the ``patch_get_db`` / ``patch_v1_handler`` / ``fake_db``
fixtures, which patch by name across ``app.blueprints.*`` and ``app.routes`` so
they survive the handlers being moved between modules. Tests that genuinely
need the live database live in test_integration_db.py and are marked
``integration``.
"""

from __future__ import annotations

import json

import pytest


# ---------------------------------------------------------------------------
# /api/plot
# ---------------------------------------------------------------------------


def test_plot_without_param_is_a_400_not_a_500(client):
    """Regression: `param.split(',')` on None raised AttributeError, and the
    bare `except Exception` turned it into a 500."""
    resp = client.get("/api/plot")
    assert resp.status_code == 400
    assert "param" in resp.get_json()["error"]


def test_plot_with_empty_param_is_a_400(client):
    resp = client.get("/api/plot?param=")
    assert resp.status_code == 400


def test_plot_with_only_commas_is_a_400(client):
    resp = client.get("/api/plot?param=,,,")
    assert resp.status_code == 400
    assert resp.get_json()["error"]


def test_plot_v1_passes_a_hashable_scalar_param(client, patch_v1_handler):
    """THE regression this suite exists for.

    /api/plot?version=v1 split `param` into a list and handed the list to
    DatabaseV1Handler.get_image_qa, which uses it as a dict key. Every v1
    request died with `unhashable type: list` and the broad `except Exception`
    reported it as "no data available" for months.
    """
    seen = {}

    class RecordingV1:
        def get_image_qa(self, param=None, **kwargs):
            seen["param"] = param
            seen["kwargs"] = kwargs
            # The real handler does `param_to_column[param]`; anything
            # unhashable blows up here exactly as it did in production.
            {param: "column"}
            return []

    patch_v1_handler(RecordingV1)

    resp = client.get("/api/plot?version=v1&param=seeing&type=science&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    assert isinstance(seen["param"], str), (
        f"v1 handler received {type(seen['param']).__name__}; it must be a "
        "single hashable column name"
    )
    assert seen["param"] == "seeing"
    hash(seen["param"])  # would raise TypeError for a list


def test_plot_v1_with_multiple_params_still_sends_one_column(client, patch_v1_handler):
    seen = {}

    class RecordingV1:
        def get_image_qa(self, param=None, **kwargs):
            seen["param"] = param
            return []

    patch_v1_handler(RecordingV1)

    resp = client.get("/api/plot?version=v1&param=seeing,zp&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    assert seen["param"] == "seeing"


def test_plot_v1_forwards_the_date_range(client, patch_v1_handler):
    seen = {}

    class RecordingV1:
        def get_image_qa(self, param=None, **kwargs):
            seen.update(kwargs)
            return []

    patch_v1_handler(RecordingV1)

    client.get("/api/plot?version=v1&param=seeing&dateMin=2025-01-01&dateMax=2025-01-05")
    assert seen["date_min"] == "2025-01-01"
    assert seen["date_max"] == "2025-01-05"


def test_plot_v2_receives_the_full_param_list(client, fake_db):
    """The v2 handler takes a list of columns; that split must be preserved."""
    resp = client.get("/api/plot?param=seeing,zp_auto&type=science&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    kind, param, kwargs = fake_db.calls[0]
    assert kind == "get_image_qa"
    assert param == ["seeing", "zp_auto"]
    assert kwargs["image_type"] == "science"


def test_plot_returns_an_empty_list_never_null_when_there_is_no_data(client, fake_db):
    """A night with no QA rows is a valid answer. Returning null (or 404) made
    the client keep rendering the previously loaded date."""
    resp = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    assert resp.get_json() == []


def test_plot_groups_into_box_stats_for_wide_date_ranges(client, monkeypatch):
    """Ranges wider than GROUP_LIMIT days come back as min/q1/median/q3/max.

    The aggregation itself now runs in Postgres (PERCENTILE_CONT), because
    collapsing it in Python meant fetching every raw row first - 214,689 of them
    for a 7-month range that returns 2,649 boxes. This asserts the endpoint
    delegates to that query and passes the range through untouched.
    """
    calls = []

    def fake_grouped(param, image_type=None, date_min=None, date_max=None):
        calls.append((param, image_type, date_min, date_max))
        return [{
            "nightdate": "2025-01-01", "unit": "7DT01", "filter": "m650",
            "min": 1.0, "q1": 2.0, "median": 3.0, "q3": 4.0, "max": 5.0,
        }]

    monkeypatch.setattr("app.blueprints.common.get_image_qa_grouped", fake_grouped)

    resp = client.get(
        "/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-03-01"
    )
    assert resp.status_code == 200
    (payload,) = resp.get_json()
    assert payload["min"] == 1.0
    assert payload["median"] == 3.0
    assert payload["max"] == 5.0
    assert calls == [("seeing", "single", "2025-01-01", "2025-03-02")]


def test_plot_refuses_non_aggregatable_params_over_wide_ranges(client, fake_db):
    """A parameter that is not a numeric image_qa column cannot be aggregated in
    SQL; over a multi-month range it is refused rather than fetching every raw row."""
    resp = client.get("/api/plot?param=backval&dateMin=2025-01-01&dateMax=2025-03-01")
    assert resp.status_code == 400
    assert fake_db.calls == []


def test_plot_dark_grouping_passes_the_image_type_through(client, monkeypatch):
    """The 100s-only dark filter has to happen before aggregation, which means
    the SQL path needs to know the image type."""
    seen = {}

    def fake_grouped(param, image_type=None, **kwargs):
        seen["image_type"] = image_type
        return []

    monkeypatch.setattr("app.blueprints.common.get_image_qa_grouped", fake_grouped)

    resp = client.get(
        "/api/plot?param=clipstd&type=dark&dateMin=2025-01-01&dateMax=2025-03-01"
    )
    assert resp.status_code == 200
    assert seen["image_type"] == "dark"


def test_plot_does_not_group_for_narrow_date_ranges(client, patch_get_db):
    rows = [
        {"nightdate": "2025-01-01", "unit": "7DT01", "filter": "m650", "seeing": 1.0}
    ]

    class DB:
        def get_image_qa(self, param=None, **kwargs):
            return list(rows)

    patch_get_db(DB())

    resp = client.get("/api/plot?param=seeing&dateMin=2025-01-01&dateMax=2025-01-03")
    assert resp.get_json() == rows


# ---------------------------------------------------------------------------
# /api/pipeline-status and /api/masterframe-status
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("endpoint", ["/api/pipeline-status", "/api/masterframe-status"])
@pytest.mark.parametrize(
    "query",
    [
        "",
        "?date=",
        "?date=undefined",
        "?date=null",
        "?date=2025-1-1",
        "?date=20250101",
        "?date=not-a-date",
        "?date=2025-01-01T00:00:00",
        "?date=' OR 1=1--",
    ],
)
def test_status_endpoints_answer_with_a_list_for_a_bad_date(client, endpoint, query):
    """Never null: the UI calls .map() on this and kept a stale date's rows on
    screen when it got null instead of []."""
    resp = client.get(endpoint + query)
    assert resp.status_code == 200
    body = resp.get_json()
    assert isinstance(body, list), f"{endpoint}{query} returned {body!r}"


@pytest.mark.parametrize("endpoint", ["/api/pipeline-status", "/api/masterframe-status"])
def test_status_endpoints_turn_a_null_db_result_into_an_empty_list(
    client, patch_get_db, endpoint
):
    class DB:
        class process_status:
            @staticmethod
            def read_data_by_params(**kwargs):
                return None

        def get_process_status(self, date, **kwargs):
            return None

    patch_get_db(DB())

    resp = client.get(endpoint + "?date=2025-01-01")
    assert resp.status_code == 200
    assert resp.get_json() == []


@pytest.mark.parametrize("endpoint", ["/api/pipeline-status", "/api/masterframe-status"])
def test_status_endpoints_report_a_database_error(client, patch_get_db, endpoint):
    """A database failure is a 503 with an error, not an empty night (known-07)."""

    class DB:
        class process_status:
            @staticmethod
            def read_data_by_params(**kwargs):
                raise RuntimeError("connection refused")

        def get_process_status(self, date, **kwargs):
            raise RuntimeError("connection refused")

    patch_get_db(DB())

    resp = client.get(endpoint + "?date=2025-01-01")
    assert resp.status_code == 503
    body = resp.get_json()
    assert body["error"]
    assert "connection refused" not in body["error"]


def test_masterframe_status_asks_for_preprocess(client, patch_get_db):
    calls = []

    class DB:
        class process_status:
            @staticmethod
            def read_data_by_params(**kwargs):
                calls.append(kwargs)
                return None

    patch_get_db(DB())
    client.get("/api/masterframe-status?date=2025-01-01")
    assert [kwargs.get("config_type") for kwargs in calls] == ["preprocess"]


# ---------------------------------------------------------------------------
# /api/rerun
# ---------------------------------------------------------------------------


def test_rerun_reports_not_implemented(client):
    """It used to answer "rerun completed successfully" with the body commented
    out, so the UI showed success for a no-op."""
    resp = client.post("/api/rerun")
    assert resp.status_code == 501
    body = resp.get_json()
    assert body["success"] is False
    assert body["error"]


def test_rerun_rejects_get(client):
    assert client.get("/api/rerun").status_code == 405


# ---------------------------------------------------------------------------
# Path traversal through the file-serving endpoints
# ---------------------------------------------------------------------------


TRAVERSALS = [
    "/etc/passwd",
    "../../../../etc/passwd",
    "/balmer/data1/processed/../../../etc/passwd",
    "/home/7dt/web-pipeline/backend/.env",
    "/proc/self/environ",
]


@pytest.mark.parametrize("path", TRAVERSALS)
def test_text_endpoint_refuses_traversal(client, path):
    resp = client.get("/api/text", query_string={"file_path": path})
    assert 400 <= resp.status_code < 500, f"{path} -> {resp.status_code}"
    assert b"root:" not in resp.data


@pytest.mark.parametrize("path", TRAVERSALS)
def test_comments_get_refuses_traversal(client, path):
    resp = client.get("/api/comments", query_string={"file_path": path})
    assert 400 <= resp.status_code < 500, f"{path} -> {resp.status_code}"
    assert b"root:" not in resp.data


@pytest.mark.parametrize("path", TRAVERSALS)
def test_comments_post_refuses_traversal(client, path):
    resp = client.post(
        "/api/comments",
        query_string={"file_path": path},
        json={"author": "a", "datetime": "b", "comment": "c"},
    )
    assert 400 <= resp.status_code < 500, f"{path} -> {resp.status_code}"


def test_text_endpoint_refuses_traversal_via_the_underscore_shorthand(client):
    """The "<obj>_<filt>_<date>" fallback joins user input onto a data root, so
    the result must be re-checked against the allowlist."""
    resp = client.get(
        "/api/text", query_string={"file_path": "a_b_../../../../etc/passwd"}
    )
    assert 400 <= resp.status_code < 500
    assert b"root:" not in resp.data


@pytest.mark.parametrize("path", TRAVERSALS)
def test_image_endpoint_refuses_traversal(client, path):
    resp = client.get("/api/image", query_string={"filename": path})
    assert 400 <= resp.status_code < 500, f"{path} -> {resp.status_code}"
    assert b"root:" not in resp.data


@pytest.mark.parametrize("endpoint", ["/api/text", "/api/comments"])
def test_missing_file_path_is_a_400(client, endpoint):
    resp = client.get(endpoint)
    assert resp.status_code == 400
    assert "file_path" in resp.get_json()["error"]


def test_comments_post_rejects_a_body_with_missing_fields(auth_client, tmp_path, pipeline_root):
    """Field validation must happen even for an allowed path."""
    root = tmp_path / "processed"
    (root / "2025-01-01").mkdir(parents=True)
    (root / "2025-01-01" / "comments.yml").write_text("")

    resp = auth_client.post(
        "/api/comments",
        query_string={"file_path": str(root / "2025-01-01" / "comments.txt")},
        json={"author": "a"},
    )
    assert resp.status_code == 400
    assert "Missing field" in resp.get_json()["error"]
    assert not (root / "2025-01-01" / "comments.txt").exists(), "must not write before validating"


# ---------------------------------------------------------------------------
# Response headers
# ---------------------------------------------------------------------------


API_ENDPOINTS_WITHOUT_DB = [
    "/api/plot",
    "/api/text",
    "/api/comments",
    "/api/pipeline-status",
    "/api/masterframe-status",
]


@pytest.mark.parametrize("endpoint", API_ENDPOINTS_WITHOUT_DB)
def test_api_responses_are_not_cached(client, endpoint):
    resp = client.get(endpoint)
    assert resp.headers.get("Cache-Control") == "no-store", endpoint


def test_successful_image_response_is_cacheable(client, tmp_path, monkeypatch):
    """Rendered figures are immutable and multi-megabyte; no-store here meant
    re-downloading them on every navigation.

    The allowlist resolver is patched so this needs neither the NFS mounts nor
    a real figure on disk.
    """
    from app.blueprints import files as files_bp

    figure = tmp_path / "figure.jpg"
    figure.write_bytes(b"\xff\xd8\xff\xe0 not really a jpeg")
    monkeypatch.setattr(files_bp, "resolve_existing_path", lambda _c: str(figure))
    monkeypatch.setattr(files_bp, "in_data_roots", lambda _p: True)

    resp = client.get("/api/image", query_string={"filename": "figure.jpg"})
    assert resp.status_code == 200
    assert resp.headers.get("Cache-Control") != "no-store"
    assert "max-age=" in resp.headers.get("Cache-Control", "")


def test_failed_image_response_is_not_cached(client):
    """A 404 must not be cached: the carve-out is for immutable figures, and
    caching the miss would keep serving it after the file appeared."""
    resp = client.get("/api/image", query_string={"filename": "/etc/passwd"})
    assert resp.status_code == 404
    assert resp.headers.get("Cache-Control") == "no-store"


def test_single_image_handles_a_missing_image_name(client):
    """Regression: /api/single_image had no try/except and no validation, so
    PathHandler(None) raised an unhandled TypeError and returned a non-JSON
    500. It was also the only file endpoint whose output path never went
    through resolve_existing_path, leaving it outside the allowlist.
    """
    resp = client.get("/api/single_image")
    assert 400 <= resp.status_code < 500
    assert resp.get_json()["success"] is False
    # The immutable-figure cache carve-out applies to successful responses
    # only, so this validation error is correctly no-store.
    assert resp.headers.get("Cache-Control") == "no-store"


def test_security_headers_are_present(client):
    resp = client.get("/api/plot")
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    assert resp.headers["X-Frame-Options"] == "DENY"
    assert resp.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "max-age=" in resp.headers["Strict-Transport-Security"]
    csp = resp.headers["Content-Security-Policy"]
    assert "default-src 'self'" in csp
    assert "frame-ancestors 'none'" in csp
    assert "object-src 'none'" in csp


def test_error_responses_are_json(client):
    """The frontend always calls response.json(); an HTML error page breaks it."""
    resp = client.get("/api/plot")
    assert resp.mimetype == "application/json"
    json.loads(resp.data)


# ---------------------------------------------------------------------------
# /api/validate-password
# ---------------------------------------------------------------------------


def test_validate_password_rejects_a_wrong_password(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    resp = client.post("/api/validate-password", json={"password": "wrong"})
    assert resp.status_code == 401
    assert resp.get_json() == {"valid": False}


def test_validate_password_rejects_an_empty_body(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    resp = client.post("/api/validate-password", json={})
    assert resp.status_code == 401


def test_validate_password_accepts_the_configured_password(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    resp = client.post("/api/validate-password", json={"password": "correct-horse"})
    assert resp.status_code == 200
    assert resp.get_json()["valid"] is True


def test_validate_password_refuses_when_no_password_is_configured(client, monkeypatch):
    """Regression: an unset SDT_ACCESS_PASSWORD used to compare equal to a
    missing "password" field (None == None) and authenticate everyone."""
    monkeypatch.delenv("SDT_ACCESS_PASSWORD", raising=False)
    resp = client.post("/api/validate-password", json={})
    assert resp.status_code != 200
    assert resp.get_json()["valid"] is False


def test_validate_password_is_throttled(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    codes = [
        client.post("/api/validate-password", json={"password": "nope"}).status_code
        for _ in range(15)
    ]
    assert 429 in codes, "the shared password can be brute-forced at wire speed"


def test_a_wrong_password_issues_no_session(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    client.post("/api/validate-password", json={"password": "nope"})
    resp = client.post("/api/remove-task", json={"index": 0})
    assert resp.status_code == 401


# ---------------------------------------------------------------------------
# Authentication on the destructive scheduler endpoints
# ---------------------------------------------------------------------------


DESTRUCTIVE_ENDPOINTS = ["/api/rerun-task", "/api/stash-task", "/api/remove-task"]


@pytest.mark.parametrize("endpoint", DESTRUCTIVE_ENDPOINTS)
def test_destructive_endpoints_require_a_session(client, endpoint):
    """These delete and requeue pipeline work. Without a session they were
    reachable by anyone who knew the URL."""
    resp = client.post(endpoint, json={"index": 0})
    assert resp.status_code == 401
    body = resp.get_json()
    assert body["success"] is False
    assert body["authenticated"] is False


@pytest.mark.parametrize("endpoint", DESTRUCTIVE_ENDPOINTS)
def test_destructive_endpoints_reject_get(client, endpoint):
    """A GET-able mutation is trivially triggerable from an <img> tag."""
    assert client.get(endpoint).status_code == 405


@pytest.mark.parametrize("endpoint", DESTRUCTIVE_ENDPOINTS)
def test_destructive_endpoints_get_past_auth_with_a_session(auth_client, endpoint):
    """With a session the request is no longer rejected as unauthenticated.

    It may still fail on the scheduler itself (which needs the real pipeline),
    so only the 401 is asserted against.
    """
    resp = auth_client.post(endpoint, json={"index": 0})
    assert resp.status_code != 401


def test_session_cookie_is_httponly_and_samesite(app):
    assert app.config["SESSION_COOKIE_HTTPONLY"] is True
    assert app.config["SESSION_COOKIE_SAMESITE"] == "Lax"


def test_app_refuses_to_start_without_a_signing_key(monkeypatch):
    """A missing SDT_SECRET_KEY must be a loud startup failure, not a
    generated-per-worker key that silently hands out forgeable sessions."""
    from app.auth import load_secret_key

    monkeypatch.delenv("SDT_SECRET_KEY", raising=False)
    with pytest.raises(RuntimeError):
        load_secret_key()

    monkeypatch.setenv("SDT_SECRET_KEY", "   ")
    with pytest.raises(RuntimeError):
        load_secret_key()
