"""Security patch s1: bounds and error bodies of /api/plot and /api/qa-config (Q-01, Q-03, Q-07, auth-07)."""

import io
import json
import logging

import pytest

NARROW = {"dateMin": "2025-01-01", "dateMax": "2025-01-02"}


# Q-01: no unbounded v2 scan

def test_plot_v2_refuses_a_date_form_that_strptime_rejects_but_postgres_casts(client, fake_db):
    resp = client.get("/api/plot?param=backval&dateMin=1900-01-01T00:00&dateMax=2100-01-01T00:00")
    assert resp.status_code == 400
    assert fake_db.calls == []


@pytest.mark.parametrize("query", [
    "param=seeing",
    "type=single&param=seeing&dateMax=2025-01-02",
    "type=science&param=seeing&dateMin=&dateMax=2026-12-01",
])
def test_plot_v2_needs_both_dates_for_science_types(client, fake_db, query):
    resp = client.get(f"/api/plot?{query}")
    assert resp.status_code == 400
    assert fake_db.calls == []


@pytest.mark.parametrize("query", [
    "type=bias&param=clipmed,clipstd",
    "type=dark&param=uniform",
    "type=flat&param=sigmean",
])
def test_plot_overview_calls_without_dates_still_work(client, fake_db, query):
    assert client.get(f"/api/plot?{query}").status_code == 200
    assert len(fake_db.calls) == 1


def test_plot_v2_refuses_more_than_four_params(client, fake_db):
    resp = client.get("/api/plot", query_string={"param": "seeing,seeing,seeing,seeing,seeing", **NARROW})
    assert resp.status_code == 400
    assert fake_db.calls == []


# Q-03: v1 needs both dates and cannot be pushed past the cache

@pytest.fixture()
def v1_calls(patch_v1_handler):
    calls = []

    class V1:
        def get_image_qa(self, param=None, **kwargs):
            calls.append((param, kwargs))
            return []

    patch_v1_handler(V1)
    return calls


@pytest.mark.parametrize("query", [
    "version=v1&param=seeing",
    "version=v1&param=seeing&dateMin=2025-01-01",
    "version=v1&param=seeing&dateMax=2025-01-01",
])
def test_plot_v1_needs_both_dates(client, v1_calls, query):
    assert client.get(f"/api/plot?{query}").status_code == 400
    assert v1_calls == []


def test_plot_v1_type_does_not_split_the_cache(client, v1_calls):
    for kind in ("a", "b", "c"):
        resp = client.get(f"/api/plot?version=v1&param=seeing&type={kind}&dateMin=2025-01-01&dateMax=2025-01-05")
        assert resp.status_code == 200
    assert len(v1_calls) == 1


def test_plot_v1_ignored_param_tail_does_not_split_the_cache(client, v1_calls):
    for param in ("seeing", "seeing,x", "seeing,y,z"):
        resp = client.get(f"/api/plot?version=v1&param={param}&dateMin=2025-01-01&dateMax=2025-01-05")
        assert resp.status_code == 200
    assert len(v1_calls) == 1


# Q-07: only image_qa columns, and no SQL in a 500 body

@pytest.mark.parametrize("name", [
    "image_qa", "current_user", "system_user", "session_user", "current_catalog",
    "current_schema", "ctid", "xmin", "tableoid", "nosuchcol", "new_qa_metric_v3",
])
def test_plot_refuses_names_that_are_not_image_qa_columns(client, fake_db, name):
    resp = client.get("/api/plot", query_string={"type": "bias", "param": name, **NARROW})
    assert resp.status_code == 400
    assert fake_db.calls == []


def test_plot_500_body_does_not_echo_the_database_error(client, patch_get_db):
    class DB:
        def get_image_qa(self, param=None, **kwargs):
            raise Exception('Failed to execute query: column "x" does not exist LINE 1: SELECT x, date_obs FROM image_qa')

    patch_get_db(DB())
    resp = client.get("/api/plot", query_string={"param": "seeing", **NARROW})
    assert resp.status_code == 500
    body = resp.get_data(as_text=True)
    assert "SELECT" not in body and "image_qa" not in body


# auth-07: malformed dates stop at the route; qa-config errors stay in the log

@pytest.mark.parametrize("query", [
    "param=seeing&dateMin=x",
    "param=seeing&dateMax=x",
    "param=seeing&dateMin=x&dateMax=2025-01-01",
    "type=bias&param=clipmed&dateMin=19000101",
    "version=v1&param=seeing&dateMin=x&dateMax=2025-01-01",
])
def test_plot_refuses_malformed_dates(client, fake_db, v1_calls, query):
    resp = client.get(f"/api/plot?{query}")
    assert resp.status_code == 400
    assert fake_db.calls == [] and v1_calls == []


@pytest.mark.parametrize("failure", ["io", "json"])
def test_qa_config_500_body_has_no_exception_text(client, monkeypatch, failure):
    from app.blueprints import qa

    def fake_open(path, mode="r", *args, **kwargs):
        if failure == "io":
            raise IOError(13, "Permission denied", path)
        return io.StringIO("{not json")

    monkeypatch.setattr(qa.os.path, "exists", lambda path: True)
    monkeypatch.setattr(qa, "open", fake_open, raising=False)
    resp = client.get("/api/qa-config?type=science")
    assert resp.status_code == 500
    body = resp.get_data(as_text=True)
    assert "/home/7dt" not in body and "Permission denied" not in body
    assert "Expecting" not in body and "line 1" not in body
    assert json.loads(body)["error"]


# The address in the rejection log is the one nginx passes, not the client's X-Forwarded-For.

def test_plot_rejection_log_uses_the_peer_address(client, fake_db, caplog):
    caplog.set_level(logging.WARNING)
    client.get("/api/plot", query_string={"param": "1+1", **NARROW},
               headers={"X-Forwarded-For": "203.0.113.9"})
    lines = [r.getMessage() for r in caplog.records if "Rejected invalid QA param" in r.getMessage()]
    assert lines and "127.0.0.1" in lines[0] and "203.0.113.9" not in lines[0]
