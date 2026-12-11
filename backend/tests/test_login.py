"""Personal accounts and roles: who may call which endpoint, the login flow, the user file and its tool.

Every account and password here is a fake test value.
"""

from __future__ import annotations

import json
import logging
import os
import stat
import time

import pipeline.const
import pytest

import manage_users

# As in conftest.TEST_ACCOUNTS.
ACCOUNTS = {
    "test-member": ("member-pass-not-real", "member"),
    "test-operator": ("operator-pass-not-real", "operator"),
}

# Every route of the site and the role it needs: None is public, "login" is the login endpoint itself.
ROUTES = {
    ("/", "GET"): None,
    ("/static/<path:filename>", "GET"): None,
    ("/api/status", "GET"): None,
    ("/api/status-history", "GET"): None,
    ("/api/filter-definitions", "GET"): None,
    ("/api/service-status", "GET"): None,
    ("/api/service-log", "GET"): None,
    ("/api/pipeline-log", "GET"): None,
    ("/api/inst-log", "GET"): None,
    ("/api/pipeline-status", "GET"): None,
    ("/api/masterframe-status", "GET"): None,
    ("/api/text", "GET"): None,
    ("/api/images", "GET"): None,
    ("/api/single_image", "GET"): None,
    ("/api/image", "GET"): None,
    ("/api/comments", "GET"): None,
    ("/api/plot", "GET"): None,
    ("/api/qa-config", "GET"): None,
    ("/api/scheduler", "GET"): None,
    ("/api/session", "GET"): None,
    ("/api/logout", "POST"): None,
    ("/api/validate-password", "POST"): "login",
    ("/api/stale/status", "GET"): "member",
    ("/api/stale/summary", "GET"): "member",
    ("/api/stale/products", "GET"): "member",
    ("/api/stale/configs", "GET"): "member",
    ("/api/stale/configs.txt", "GET"): "member",
    ("/api/comments", "POST"): "member",
    ("/api/rerun", "POST"): "operator",
    ("/api/rerun-task", "POST"): "operator",
    ("/api/stash-task", "POST"): "operator",
    ("/api/remove-task", "POST"): "operator",
    ("/api/stale/refresh", "POST"): "operator",
}

MATRIX = [(rule, method, who) for (rule, method), role in ROUTES.items() if role != "login"
          for who in ("anonymous", "member", "operator")]


def test_every_route_of_the_site_has_a_role(app):
    routes = {(rule.rule, method) for rule in app.url_map.iter_rules()
              for method in rule.methods - {"HEAD", "OPTIONS"}}
    assert routes == set(ROUTES)


@pytest.fixture()
def quiet_targets(app, pipeline_root, tmp_path, monkeypatch):
    """No sweep directory: a refresh that got through could write nothing. No systemctl. A built index.html for /."""
    from app.blueprints import system

    monkeypatch.setattr(pipeline.const, "STALE_SWEEP_DIR", None)
    monkeypatch.setattr(system.subprocess, "check_output", lambda *a, **k: "active\n")
    (tmp_path / "index.html").write_text("<html></html>")
    monkeypatch.setattr(app, "static_folder", str(tmp_path))


@pytest.mark.parametrize("rule,method,who", MATRIX)
def test_role_matrix(app, login_as, quiet_targets, rule, method, who):
    client = app.test_client() if who == "anonymous" else login_as(f"test-{who}")
    # No ?index and no file_path: a request that gets past the role check stops at 400, 501 or 503.
    resp = client.open(rule.replace("<path:filename>", "x"), method=method)
    needed = ROUTES[(rule, method)]
    if needed is None or (who, needed) in {("member", "member"), ("operator", "member"), ("operator", "operator")}:
        assert resp.status_code not in (401, 403), resp.data
    elif who == "anonymous":
        assert resp.status_code == 401
        assert resp.get_json() == {"success": False, "authenticated": False, "error": "Log in to do this."}
    else:
        assert resp.status_code == 403
        assert resp.get_json() == {"success": False, "authenticated": True,
                                   "error": "Your role (member) does not allow this."}


# --- login, session, logout ------------------------------------------------------------------------


def _login(client, name, password):
    return client.post("/api/validate-password", json={"username": name, "password": password})


@pytest.mark.parametrize("name", ["test-member", "test-operator"])
def test_login_answers_the_account_and_role(client, name):
    password, role = ACCOUNTS[name]
    resp = _login(client, name, password)
    assert resp.status_code == 200
    assert resp.get_json() == {"success": True, "user": name, "role": role}
    assert client.get("/api/session").get_json() == {"authenticated": True, "user": name, "role": role}


def test_session_of_an_anonymous_visitor(client):
    resp = client.get("/api/session")
    assert resp.status_code == 200
    assert resp.get_json() == {"authenticated": False, "user": None, "role": None}


def test_logout_ends_the_session(auth_client):
    assert auth_client.post("/api/logout").get_json() == {"success": True}
    assert auth_client.get("/api/session").get_json()["authenticated"] is False
    assert auth_client.post("/api/remove-task").status_code == 401


@pytest.mark.parametrize("endpoint", ["/api/validate-password", "/api/logout"])
def test_login_and_logout_from_another_origin_are_refused(auth_client, endpoint):
    resp = auth_client.post(endpoint, json={"username": "test-operator", "password": "operator-pass-not-real"},
                            headers={"Origin": "https://evil.snu.ac.kr"})
    assert resp.status_code == 403
    assert auth_client.get("/api/session").get_json()["user"] == "test-operator"


@pytest.mark.parametrize("name,password", [
    ("test-operator", "wrong-pass-not-real"),
    ("nobody", "operator-pass-not-real"),
    ("test-operator", ""),
    ("", ""),
    (None, None),
    (5, ["x"]),
])
def test_a_failed_login_says_the_same_and_issues_no_session(client, name, password):
    resp = client.post("/api/validate-password", json={"username": name, "password": password})
    assert resp.status_code == 401
    assert resp.get_json() == {"success": False, "error": "Wrong user name or password."}
    assert client.get("/api/session").get_json()["authenticated"] is False


def test_a_failed_login_ends_an_earlier_session(auth_client):
    _login(auth_client, "test-operator", "wrong-pass-not-real")
    assert auth_client.get("/api/session").get_json()["authenticated"] is False


@pytest.mark.parametrize("name", ["test-operator", "nobody"])
def test_an_unknown_name_costs_one_hash_check_like_a_wrong_password(client, monkeypatch, name):
    from app import auth

    checks = []
    real = auth.check_password_hash
    monkeypatch.setattr(auth, "check_password_hash", lambda h, p: checks.append(h) or real(h, p))
    assert _login(client, name, "wrong-pass-not-real").status_code == 401
    assert len(checks) == 1


def test_failed_logins_count_in_the_throttle(client):
    codes = [_login(client, "nobody", "wrong-pass-not-real").status_code for _ in range(11)]
    assert codes[-1] == 429
    resp = _login(client, "test-operator", "operator-pass-not-real")
    assert resp.status_code == 429
    assert resp.get_json() == {"success": False, "error": "Too many login attempts. Try again later."}


def test_an_own_login_between_wrong_guesses_does_not_reset_the_throttle(app):
    member = app.test_client()
    codes = []
    for _ in range(3):
        codes += [_login(app.test_client(), "test-operator", "wrong-pass-not-real").status_code for _ in range(3)]
        codes.append(_login(member, "test-member", "member-pass-not-real").status_code)
    assert codes[:10] == [401, 401, 401, 200] * 2 + [401, 401]
    assert codes[10:] == [429, 429]


def test_a_session_of_the_shared_password_is_not_authenticated(client):
    with client.session_transaction() as s:
        s["sdt_authenticated"] = True
        s["authenticated_at"] = int(time.time())
    assert client.get("/api/session").get_json()["authenticated"] is False
    assert client.post("/api/remove-task").status_code == 401


def test_the_session_ends_twelve_hours_after_login(member_client):
    with member_client.session_transaction() as s:
        s["authenticated_at"] = int(time.time()) - 13 * 3600
    assert member_client.get("/api/session").get_json()["authenticated"] is False
    assert member_client.get("/api/stale/status").status_code == 401


# --- the user file ----------------------------------------------------------------------------------


@pytest.fixture()
def tool(monkeypatch, users_file):
    """``tool(*argv, password=None)`` runs manage_users.py on the test's user file."""

    def run(*argv, password=None, again=None):
        answers = iter([password, password if again is None else again])
        monkeypatch.setattr(manage_users.getpass, "getpass", lambda prompt="": next(answers))
        manage_users.main(list(argv))

    return run


def test_a_removed_account_is_logged_out_at_its_next_request(login_as, tool):
    client = login_as("test-operator")
    tool("remove", "test-operator")
    assert client.get("/api/session").get_json() == {"authenticated": False, "user": None, "role": None}
    assert client.post("/api/remove-task").status_code == 401


def test_a_changed_role_holds_from_the_next_request(login_as, tool):
    client = login_as("test-operator")
    assert client.post("/api/remove-task").status_code == 400
    tool("role", "test-operator", "member")
    assert client.get("/api/session").get_json()["role"] == "member"
    assert client.post("/api/remove-task").status_code == 403
    tool("role", "test-operator", "operator")
    assert client.post("/api/remove-task").status_code == 400


def test_a_new_password_ends_the_sessions_of_the_old_one(login_as, users_file, tool):
    client = login_as("test-operator")
    tool("passwd", "test-operator", password="new-operator-pass-not-real")
    assert client.get("/api/session").get_json()["authenticated"] is False
    assert client.post("/api/remove-task").status_code == 401


def test_a_removed_and_recreated_account_does_not_revive_old_sessions(login_as, users_file, tool):
    client = login_as("test-operator")
    tool("remove", "test-operator")
    tool("add", "test-operator", "--role", "operator", password="other-operator-pass-not-real")
    assert client.get("/api/session").get_json()["authenticated"] is False


def test_the_session_holds_no_hash_of_the_account(login_as):
    from app import auth

    client = login_as("test-member")
    with client.session_transaction() as s:
        stored = dict(s)
    hash_ = auth.load_accounts()["test-member"]["hash"]
    assert set(stored) == {"user", "key", "authenticated_at", "_permanent"}
    assert len(stored["key"]) == 16 and stored["key"] not in hash_


def test_a_changed_password_holds_for_the_next_login(client, users_file, tool):
    tool("passwd", "test-member", password="new-member-pass-not-real")
    assert _login(client, "test-member", "member-pass-not-real").status_code == 401
    assert _login(client, "test-member", "new-member-pass-not-real").status_code == 200


@pytest.mark.parametrize("content", [None, "{}", "not json", "[]"])
def test_without_accounts_the_public_parts_work_and_a_login_is_503(client, tmp_path, monkeypatch, content):
    path = tmp_path / "users.json"
    if content is not None:
        path.write_text(content)
    monkeypatch.setenv("SDT_USERS_FILE", str(path))
    resp = _login(client, "test-operator", "operator-pass-not-real")
    assert resp.status_code == 503
    assert "manage_users.py" in resp.get_json()["error"]
    assert client.get("/api/session").status_code == 200
    assert client.get("/api/plot").status_code == 400
    assert client.post("/api/remove-task").status_code == 401


@pytest.mark.parametrize("content", ["", "{}", "not json"])
def test_the_user_file_is_logged_once_per_change_and_only_when_malformed(client, tmp_path, monkeypatch, caplog,
                                                                         content):
    path = tmp_path / "users.json"
    path.write_text(content)
    monkeypatch.setenv("SDT_USERS_FILE", str(path))
    caplog.set_level(logging.INFO, logger="app")
    for _ in range(3):
        client.get("/api/session")
        _login(client, "test-member", "member-pass-not-real")
    warnings = [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert len(warnings) == (1 if content == "not json" else 0)
    assert not any(r.exc_info for r in caplog.records)


def test_a_user_file_made_readable_by_chmod_is_read_again(client, users_file):
    if os.geteuid() == 0:
        pytest.skip("root reads any file")
    users_file.chmod(0)
    assert _login(client, "test-member", "member-pass-not-real").status_code == 503
    time.sleep(0.05)  # past the kernel's coarse timestamp tick
    users_file.chmod(0o640)
    assert _login(client, "test-member", "member-pass-not-real").status_code == 200


def test_an_unknown_name_is_checked_against_a_hash_of_the_current_default_method(client, users_file, monkeypatch):
    from app import auth

    data = json.loads(users_file.read_text())
    data["test-member"]["hash"] = "nosuchmethod$salt$abc"
    users_file.write_text(json.dumps(data))
    checks = []
    real = auth.check_password_hash
    monkeypatch.setattr(auth, "check_password_hash", lambda h, p: checks.append(h) or real(h, p))
    assert _login(client, "nobody", "wrong-pass-not-real").status_code == 401
    assert checks == [auth._DUMMY_HASH]
    assert auth._DUMMY_HASH.split("$")[0] == auth.generate_password_hash("x").split("$")[0]
    assert _login(client, "test-member", "member-pass-not-real").status_code == 401


def test_the_site_and_the_tool_share_the_default_path(monkeypatch):
    from app import auth

    monkeypatch.delenv("SDT_USERS_FILE")
    backend = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    assert manage_users.users_file() == auth.DEFAULT_USERS_FILE == os.path.join(backend, "users.json")


# --- the log ----------------------------------------------------------------------------------------


def test_login_and_failed_login_are_logged_without_the_password(client, caplog):
    caplog.set_level(logging.INFO, logger="app")
    _login(client, "test-member", "member-pass-not-real")
    _login(client, "nobody", "wrong-pass-not-real")
    lines = [r.getMessage() for r in caplog.records if r.name == "app"]
    assert "login: user=test-member from 127.0.0.1" in lines
    assert "failed login: user='nobody' from 127.0.0.1" in lines
    assert not any("pass-not-real" in line for line in lines)


def test_operator_actions_are_logged_with_account_action_and_index(auth_client, caplog):
    caplog.set_level(logging.INFO, logger="app")
    auth_client.post("/api/remove-task?index=")
    assert ("operator action: user=test-operator action=/api/remove-task index='' status=400"
            in [r.getMessage() for r in caplog.records if r.name == "app"])


def test_an_operator_action_that_raises_is_logged(auth_client, caplog, monkeypatch):
    from app.blueprints import scheduler

    def broken(*args, **kwargs):
        raise RuntimeError("scheduler down")

    monkeypatch.setattr(scheduler, "_connect", broken)
    caplog.set_level(logging.INFO, logger="app")
    with pytest.raises(RuntimeError):  # TESTING propagates; in production the generic 500 handler answers
        auth_client.post("/api/stash-task?index=7")
    assert ("operator action: user=test-operator action=/api/stash-task index='7' status=500"
            in [r.getMessage() for r in caplog.records if r.name == "app"])


def test_a_member_action_writes_no_operator_line(member_client, caplog):
    caplog.set_level(logging.INFO, logger="app")
    member_client.post("/api/remove-task?index=42")
    assert not any("operator action" in r.getMessage() for r in caplog.records)


# --- the comment author -----------------------------------------------------------------------------


def test_the_comment_author_is_the_sessions_account(login_as, tmp_path, pipeline_root):
    night = tmp_path / "processed" / "2025-01-01"
    night.mkdir(parents=True)
    (night / "c.yml").write_text("a: 1\n")
    client = login_as("test-member")
    resp = client.post("/api/comments", query_string={"file_path": str(night / "c.txt")},
                       json={"author": "someone-else", "comment": "hello"})
    assert resp.status_code == 200, resp.data
    assert (night / "c.txt").read_text().split("|")[0] == "test-member"


# --- manage_users.py --------------------------------------------------------------------------------


def test_tool_add_list_and_file_form(users_file, tool, capsys):
    tool("add", "new.user_1", "--role", "operator", password="added-pass-not-real")
    data = json.loads(users_file.read_text())
    assert data["new.user_1"]["role"] == "operator"
    assert data["new.user_1"]["hash"] != "added-pass-not-real"
    assert "added-pass-not-real" not in users_file.read_text()
    assert stat.S_IMODE(users_file.stat().st_mode) == 0o640
    capsys.readouterr()
    tool("list")
    out = capsys.readouterr().out
    assert out == "new.user_1\toperator\ntest-member\tmember\ntest-operator\toperator\n"


def test_tool_replaces_the_file_and_keeps_its_group(users_file, tool):
    before = users_file.stat()
    tool("role", "test-member", "operator")
    after = users_file.stat()
    assert after.st_ino != before.st_ino
    assert after.st_gid == before.st_gid
    assert sorted(p.name for p in users_file.parent.iterdir()) == ["users.json", "users.json.lock"]


def test_tool_creates_a_missing_file(tmp_path, monkeypatch, tool):
    path = tmp_path / "new" / "users.json"
    path.parent.mkdir()
    monkeypatch.setenv("SDT_USERS_FILE", str(path))
    tool("add", "first", "--role", "member", password="first-pass-not-real")
    assert list(json.loads(path.read_text())) == ["first"]


@pytest.mark.parametrize("argv,password,again", [
    (("add", "bad name", "--role", "member"), "valid-pass-not-real", None),
    (("add", "x" * 33, "--role", "member"), "valid-pass-not-real", None),
    (("add", "", "--role", "member"), "valid-pass-not-real", None),
    (("add", "short", "--role", "member"), "too-short", None),
    (("add", "typo", "--role", "member"), "valid-pass-not-real", "other-pass-not-real"),
    (("add", "test-member", "--role", "member"), "valid-pass-not-real", None),
    (("passwd", "nobody"), "valid-pass-not-real", None),
    (("role", "nobody", "member"), None, None),
    (("remove", "nobody"), None, None),
])
def test_tool_refusals_leave_the_file_as_it_was(users_file, tool, argv, password, again):
    before = users_file.read_bytes()
    with pytest.raises(SystemExit) as exc:
        tool(*argv, password=password, again=again)
    assert exc.value.code not in (0, None)
    assert users_file.read_bytes() == before


@pytest.mark.parametrize("argv", [
    ("add", "x", "--role", "admin"),
    ("add", "x"),
    ("role", "test-member", "admin"),
    ("add", "x", "--role", "member", "--password", "p"),
])
def test_tool_takes_no_password_argument_and_only_the_two_roles(users_file, tool, argv):
    with pytest.raises(SystemExit) as exc:
        tool(*argv)
    assert exc.value.code == 2


def test_tool_remove(users_file, tool):
    tool("remove", "test-member")
    assert list(json.loads(users_file.read_text())) == ["test-operator"]


def test_tool_two_overlapping_runs_both_keep_their_change(users_file, monkeypatch):
    import threading

    first_at_prompt, first_may_go = threading.Event(), threading.Event()

    def getpass(prompt=""):
        if threading.current_thread().name == "first":
            first_at_prompt.set()
            first_may_go.wait(10)
        return "overlap-pass-not-real"

    monkeypatch.setattr(manage_users.getpass, "getpass", getpass)
    first = threading.Thread(name="first", target=manage_users.main, args=(["add", "conc-a", "--role", "member"],))
    second = threading.Thread(name="second", target=manage_users.main, args=(["add", "conc-b", "--role", "member"],))
    first.start()
    assert first_at_prompt.wait(10)
    second.start()
    second.join(0.5)
    first_may_go.set()
    first.join(10)
    second.join(10)
    assert {"conc-a", "conc-b"} <= set(json.loads(users_file.read_text()))


@pytest.mark.parametrize("content", ["", "  \n"])
def test_tool_takes_an_empty_file_as_no_accounts(users_file, tool, content):
    users_file.write_text(content)
    tool("add", "first", "--role", "operator", password="first-pass-not-real")
    assert list(json.loads(users_file.read_text())) == ["first"]


@pytest.mark.parametrize("content", ["not json", "[]", '{"a": {"hash": "x"}}', '{"a": 1}'])
def test_tool_refuses_a_malformed_file_in_one_line(users_file, tool, content):
    users_file.write_text(content)
    with pytest.raises(SystemExit) as exc:
        tool("list")
    assert "is not a user file this tool can read" in str(exc.value.code)
    assert users_file.read_text() == content


def test_devserver_never_writes_over_a_user_file_in_its_state_dir(tmp_path):
    import devserver

    (tmp_path / "users.json").write_text("production accounts")
    path, passwords = devserver.write_dev_users(tmp_path)
    assert (tmp_path / "users.json").read_text() == "production accounts"
    assert path.parent.parent == tmp_path
    assert set(json.loads(path.read_text())) == set(passwords) == {"dev-member", "dev-operator"}
