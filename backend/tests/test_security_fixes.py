"""Regression tests for the 2026-12 security fixes.

- /api/plot: v2 column names must be image_qa columns (they reach the SELECT list unquoted).
- /api/validate-password: the password is read from the JSON body only.
- /api/comments: POST needs a session, and the target is <config>.txt beside <config>.yml.
"""

from datetime import datetime

import pytest


INJECTIONS = [
    "seeing,(SELECT 1)",
    "seeing FROM image_qa; --",
    "pg_sleep(5)",
    "seeing' OR '1'='1",
    "seeing;DROP TABLE image_qa",
    "1+1",
    "seeing.id",
]


@pytest.mark.parametrize("raw", INJECTIONS)
def test_plot_rejects_invalid_sql_identifiers(client, fake_db, raw):
    resp = client.get("/api/plot", query_string={"param": raw})
    assert resp.status_code == 400
    assert "Invalid QA parameter" in resp.get_json()["error"]
    assert fake_db.calls == [], "nothing may reach the database"


def test_plot_accepts_image_qa_columns(client, fake_db):
    for raw in (
        "clipmed,clipstd", "uniform", "sigmean", "seeingsd",
        "zp_auto", "ul5_5", "bin2mad",
    ):
        query = {"param": raw, "dateMin": "2025-01-01", "dateMax": "2025-01-02"}
        assert client.get("/api/plot", query_string=query).status_code == 200, raw


def test_plot_v1_keeps_its_own_parameter_names(client, patch_v1_handler):
    seen = []

    class V1:
        def get_image_qa(self, param=None, **kwargs):
            seen.append(param)
            return []

    patch_v1_handler(V1)
    resp = client.get("/api/plot", query_string={"param": "zp", "version": "v1", "dateMin": "2025-01-01", "dateMax": "2025-01-02"})
    assert resp.status_code == 200
    assert seen == ["zp"]


def test_validate_password_ignores_a_query_string_password(client, monkeypatch):
    monkeypatch.setenv("SDT_ACCESS_PASSWORD", "correct-horse")
    resp = client.post("/api/validate-password?password=correct-horse", json={})
    assert resp.status_code == 401
    assert resp.get_json()["valid"] is False


@pytest.fixture()
def config_dir(tmp_path, monkeypatch):
    from app import utils

    root = tmp_path / "processed"
    night = root / "2025-01-01" / "T00001" / "m650"
    night.mkdir(parents=True)
    (night / "T00001_m650_2025-01-01.yml").write_text("name: x\n")
    log_root = tmp_path / "log"
    log_root.mkdir()
    (log_root / "a.yml").write_text("")
    monkeypatch.setattr(utils, "DATA_ROOTS", [str(root) + "/"])
    monkeypatch.setattr(utils, "MASTERFRAME_ROOTS", [])
    monkeypatch.setattr(utils, "ALLOWED_READ_ROOTS", [str(root) + "/", str(log_root) + "/"])
    return root, night, log_root


COMMENT = {"author": "a", "datetime": "2025-01-01T00:00:00Z", "comment": "hello"}


def test_comments_post_needs_a_session(client, config_dir):
    _, night, _ = config_dir
    target = night / "T00001_m650_2025-01-01.txt"
    resp = client.post("/api/comments", query_string={"file_path": str(target)}, json=COMMENT)
    assert resp.status_code == 401
    assert not target.exists()


def test_comments_post_appends_beside_the_config(auth_client, config_dir):
    _, night, _ = config_dir
    target = night / "T00001_m650_2025-01-01.txt"
    resp = auth_client.post("/api/comments", query_string={"file_path": str(target)}, json=COMMENT)
    assert resp.status_code == 200, resp.data
    author, stamp, text = target.read_text().rstrip("\n").split("|")
    assert (author, text) == ("a", "hello")
    datetime.fromisoformat(stamp.replace("Z", "+00:00"))  # stamped by the server
    got = auth_client.get("/api/comments", query_string={"file_path": str(target)}).get_json()
    assert got == {"comments": [{"author": "a", "datetime": stamp, "text": "hello"}]}


def test_comments_get_stays_open(client, config_dir):
    _, night, _ = config_dir
    resp = client.get("/api/comments", query_string={"file_path": str(night / "T00001_m650_2025-01-01.txt")})
    assert resp.status_code == 200
    assert resp.get_json() == {"comments": []}


@pytest.mark.parametrize("name", [
    "T00001_m650_2025-01-01.yml",          # the config itself
    "T00001_m650_2025-01-01.log",          # not a comments file
    "other.txt",                           # no config beside it
    "new_dir/T00001_m650_2025-01-01.txt",  # no directory creation
])
def test_comments_post_refuses_anything_but_the_comments_file(auth_client, config_dir, name):
    _, night, _ = config_dir
    target = night / name
    before = target.read_bytes() if target.exists() else None
    resp = auth_client.post("/api/comments", query_string={"file_path": str(target)}, json=COMMENT)
    assert resp.status_code == 400
    assert (target.read_bytes() if target.exists() else None) == before
    assert not (night / "new_dir").exists()


def test_comments_post_refuses_a_read_only_root(auth_client, config_dir):
    """Log and ref roots may be read by /api/text but never written."""
    _, _, log_root = config_dir
    target = log_root / "a.txt"
    resp = auth_client.post("/api/comments", query_string={"file_path": str(target)}, json=COMMENT)
    assert resp.status_code == 400
    assert not target.exists()
