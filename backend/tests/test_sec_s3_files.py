"""Security package s3, files blueprint: /api/text, /api/image, /api/images,
/api/single_image and POST /api/comments (findings Q-05/files-03, files-01,
files-02, auth-06, auth-08 comments part, observations O4 and O5).

Hermetic: the allowlist roots are the stub pipeline's, moved under tmp_path (pipeline_root).
"""

from __future__ import annotations

import os
from datetime import datetime

import pytest

from app.blueprints import files as files_bp

SECRET = "SDT_SECRET_KEY=hunter2"


@pytest.fixture()
def roots(tmp_path, pipeline_root):
    data_root = tmp_path / "processed"
    night = data_root / "2025-01-01"
    night.mkdir(parents=True)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.env").write_text(SECRET + "\n")
    return {"data_root": data_root, "night": night, "outside": outside}


# --- /api/text (Q-05, files-03) ------------------------------------------------


def test_text_refuses_a_non_text_suffix(client, roots):
    fits = roots["night"] / "coadd.fits"
    fits.write_text("SIMPLE  =                    T\n")
    resp = client.get("/api/text", query_string={"file_path": str(fits)})
    assert resp.status_code == 400
    assert "SIMPLE" not in resp.get_data(as_text=True)


def test_text_refuses_a_text_symlink_to_a_non_text_file(client, roots):
    fits = roots["night"] / "coadd.fits"
    fits.write_text("SIMPLE  =                    T\n")
    (roots["night"] / "coadd.log").symlink_to(fits)
    resp = client.get("/api/text", query_string={"file_path": str(roots["night"] / "coadd.log")})
    assert resp.status_code == 400


def test_text_refuses_a_file_over_the_cap(client, roots, monkeypatch):
    monkeypatch.setattr(files_bp, "TEXT_MAX_BYTES", 1024)
    big = roots["night"] / "big.log"
    big.write_text("x" * 1025)
    resp = client.get("/api/text", query_string={"file_path": str(big)})
    assert resp.status_code == 413
    assert "xxxx" not in resp.get_data(as_text=True)


def test_text_still_serves_a_config(client, roots):
    cfg = roots["night"] / "2025-01-01_7DT01.yml"
    cfg.write_text("name: " + "y" * 1000 + "\n")
    resp = client.get("/api/text", query_string={"file_path": str(cfg)})
    assert resp.status_code == 200, resp.data
    assert resp.get_json()["content"].startswith("name: yyy")


def test_text_does_not_follow_a_symlink_swapped_in_after_the_check(client, roots, monkeypatch):
    """files-01, same root cause: the checked path is replaced by a link before open()."""
    link = roots["night"] / "swapped.log"
    link.symlink_to(roots["outside"] / "secret.env")
    monkeypatch.setattr(files_bp, "resolve_existing_path", lambda _c: str(link))
    resp = client.get("/api/text", query_string={"file_path": str(link)})
    assert resp.status_code >= 400
    assert SECRET not in resp.get_data(as_text=True)


# --- /api/image (files-02) -----------------------------------------------------


def test_image_refuses_html(client, roots):
    page = roots["night"] / "x.html"
    page.write_text("<script src='x.js'></script>")
    resp = client.get("/api/image", query_string={"filename": str(page)})
    assert resp.status_code == 404
    assert resp.get_json()["success"] is False
    assert not resp.content_type.startswith("text/html")


def test_image_refuses_a_jpg_symlink_to_html(client, roots):
    page = roots["night"] / "x.html"
    page.write_text("<script src='x.js'></script>")
    (roots["night"] / "x.jpg").symlink_to(page)
    resp = client.get("/api/image", query_string={"filename": str(roots["night"] / "x.jpg")})
    assert resp.status_code == 404


def test_image_still_serves_a_jpg(client, roots):
    fig = roots["night"] / "fig.jpg"
    fig.write_bytes(b"\xff\xd8\xff\xe0 not really a jpeg")
    resp = client.get("/api/image", query_string={"filename": str(fig)})
    assert resp.status_code == 200
    assert resp.content_type == "image/jpeg"


# --- /api/images (O5) ----------------------------------------------------------


def _figure(directory):
    (directory / "figures").mkdir(parents=True, exist_ok=True)
    (directory / "figures" / "a.jpg").write_bytes(b"\xff\xd8")


@pytest.mark.parametrize("params", [
    lambda o: {"config": str(o / "T00001_m650_2025-01-01.yml")},
    lambda o: {"config": str(o.parent / "processed" / ".." / "outside" / "T00001_m650_2025-01-01.yml")},
    lambda o: {"config": "../outside/T00001_m650_2025-01-01.yml"},
    lambda o: {"nightdate": "2025-01-01", "obj": "../..", "filt": "outside"},
    lambda o: {"masterframe": "true", "nightdate": "2025-01-01", "unit": str(o)},
])
def test_images_does_not_list_outside_the_data_roots(client, roots, params):
    _figure(roots["outside"])
    resp = client.get("/api/images", query_string=params(roots["outside"]))
    body = resp.get_json()
    assert body["success"] is False
    assert body.get("images", []) == []


def test_images_still_lists_a_config_under_a_root(client, roots):
    target = roots["night"] / "T00001" / "m650"
    _figure(target)
    resp = client.get("/api/images", query_string={"config": str(target / "T00001_m650_2025-01-01.yml")})
    body = resp.get_json()
    assert body["success"] is True
    assert body["images"] == [str(target / "figures" / "a.jpg")]


# --- /api/single_image (O4) ----------------------------------------------------


def test_single_image_reads_the_private_attribute(client, roots, monkeypatch):
    """The public figure_dir triggers PathHandler's auto-mkdir."""
    import pipeline.path

    figures = roots["night"] / "T00001" / "m650" / "figures"
    figures.mkdir(parents=True)
    (figures / "img.jpg").write_bytes(b"\xff\xd8")

    class FakePathHandler(pipeline.path.PathHandler):
        def __init__(self, name, is_pipeline=False):
            pass

        @property
        def figure_dir(self):
            raise AssertionError("public attribute read: it would mkdir")

        @property
        def _figure_dir(self):
            return [str(figures)]

    monkeypatch.setattr(pipeline.path, "PathHandler", FakePathHandler)
    resp = client.get("/api/single_image", query_string={"image_name": "img"})
    assert resp.status_code == 200, resp.data
    assert resp.get_json()["images"] == [os.path.realpath(figures / "img.jpg")]


# --- POST /api/comments (auth-06, auth-08) -------------------------------------


@pytest.fixture()
def comments_target(roots):
    cfg_dir = roots["night"] / "T00001" / "m650"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "T00001_m650_2025-01-01.yml").write_text("name: x\n")
    return cfg_dir / "T00001_m650_2025-01-01.txt"


def _post(auth_client, target, body):
    return auth_client.post("/api/comments", query_string={"file_path": str(target)}, json=body)


def test_comment_datetime_is_stamped_by_the_server(auth_client, comments_target):
    resp = _post(auth_client, comments_target, {"author": "a", "datetime": "not-a-date", "comment": "c"})
    assert resp.status_code == 200, resp.data
    author, stamp, text = comments_target.read_text().rstrip("\n").split("|")
    assert (author, text) == ("a", "c")
    assert stamp != "not-a-date"
    assert stamp.endswith("Z") and len(stamp) == len("2026-12-11T03:04:05.123Z")
    datetime.fromisoformat(stamp[:-1] + "+00:00")


def test_comment_without_a_datetime_is_accepted(auth_client, comments_target):
    resp = _post(auth_client, comments_target, {"author": "a", "comment": "c"})
    assert resp.status_code == 200, resp.data


@pytest.mark.parametrize("body", [
    {"author": "a" * 201, "datetime": "2025-01-01T00:00:00Z", "comment": "c"},
    {"author": "a", "datetime": "2025-01-01T00:00:00Z", "comment": "c" * 10001},
])
def test_overlong_comment_fields_are_refused(auth_client, comments_target, body):
    resp = _post(auth_client, comments_target, body)
    assert resp.status_code == 400
    assert not comments_target.exists()


@pytest.mark.parametrize("body", [["x"], "x", 5, True])
def test_comment_body_must_be_a_json_object(auth_client, comments_target, body):
    resp = _post(auth_client, comments_target, body)
    assert resp.status_code == 400
    assert resp.is_json
    assert not comments_target.exists()
