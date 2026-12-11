"""Security patches s2: auth-01, auth-03, auth-04, auth-05, auth-08 (password), Q-08.

The scheduler POSTs carry no ``?index``, so a request that gets past auth stops
with 400 before any Scheduler is built; no queue is touched.
"""

import time

import pytest


@pytest.fixture()
def reset_spoofed_key():
    from app.auth import _password_throttle

    _password_throttle.reset("203.0.113.9")
    yield
    _password_throttle.reset("203.0.113.9")


# auth-01: the throttle key is the real peer, not X-Forwarded-For


def test_throttle_ignores_a_client_supplied_forwarded_for(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    codes = [
        client.post("/api/validate-password", json={"password": "nope"},
                    headers={"X-Forwarded-For": f"10.0.0.{i}"}).status_code
        for i in range(15)
    ]
    assert 429 in codes


def test_a_spoofed_forwarded_for_cannot_lock_out_another_address(
        client, monkeypatch, reset_spoofed_key):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    for _ in range(12):
        client.post("/api/validate-password", json={"password": "nope"},
                    headers={"X-Forwarded-For": "203.0.113.9"})
    resp = client.post("/api/validate-password", json={"password": "nope"},
                       environ_base={"REMOTE_ADDR": "203.0.113.9"})
    assert resp.status_code == 401


# auth-03: a browser request from another origin is refused


@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "same-site", "Origin": "https://evil.snu.ac.kr"},
    {"Sec-Fetch-Site": "cross-site"},
    {"Origin": "https://evil.snu.ac.kr"},
    {"Origin": "null"},
])
def test_destructive_post_from_another_origin_is_refused(auth_client, headers):
    resp = auth_client.post("/api/remove-task", headers=headers)
    assert resp.status_code == 403
    assert resp.get_json()["success"] is False


@pytest.mark.parametrize("headers", [
    {"Sec-Fetch-Site": "same-origin", "Origin": "http://localhost"},
    {"Sec-Fetch-Site": "none"},
    {},
])
def test_destructive_post_from_the_same_origin_gets_past_the_check(auth_client, headers):
    resp = auth_client.post("/api/remove-task", headers=headers)
    assert resp.status_code == 400


# auth-04: a session ends a fixed time after login, however often it is used


def test_session_expires_twelve_hours_after_login(auth_client):
    with auth_client.session_transaction() as s:
        s["authenticated_at"] = int(time.time()) - 13 * 3600
    assert auth_client.post("/api/remove-task").status_code == 401


def test_session_without_a_login_time_is_not_authenticated(auth_client):
    with auth_client.session_transaction() as s:
        s.pop("authenticated_at")
    assert auth_client.post("/api/remove-task").status_code == 401


def test_a_fresh_session_is_still_accepted(auth_client):
    assert auth_client.post("/api/remove-task").status_code == 400


# auth-05: the session cookie does not share ToO's name


def test_session_cookie_does_not_collide_with_other_apps_on_the_host(client):
    resp = client.post("/api/validate-password", json={"password": "test-only-password"})
    assert resp.status_code == 200
    cookies = resp.headers.getlist("Set-Cookie")
    assert any(c.startswith("sdt_pipeline_session=") for c in cookies)
    assert not any(c.startswith("session=") for c in cookies)


def test_a_too_session_cookie_does_not_log_the_pipeline_out(auth_client):
    auth_client.set_cookie("localhost", "session", "a-cookie-signed-by-another-app")
    assert auth_client.post("/api/remove-task").status_code == 400


# auth-08: a JSON body that is not an object is a wrong password, not a crash


@pytest.mark.parametrize("body", [["x"], "x", 5, True])
def test_validate_password_with_a_non_object_body_is_a_401(client, body):
    resp = client.post("/api/validate-password", json=body)
    assert resp.status_code == 401
    assert resp.get_json() == {"valid": False}


# Q-08: request bodies are capped before the JSON is parsed


def test_oversized_password_body_is_refused_before_parsing(client):
    resp = client.post("/api/validate-password",
                       data=b"{" + b" " * 100_000 + b"}", content_type="application/json")
    assert resp.status_code == 413


def test_oversized_password_value_is_refused(client):
    resp = client.post("/api/validate-password", json={"password": "x" * 100_000})
    assert resp.status_code == 413


def test_ordinary_password_body_is_not_capped(client):
    resp = client.post("/api/validate-password", json={"password": "x" * 1000})
    assert resp.status_code == 401
