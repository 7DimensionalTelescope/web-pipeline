"""Review fixes on the files blueprint: /api/image race and roots (files-01), /api/images config
branch (O5), comment append through a swapped link, and 500 bodies without exception text (auth-07).

Hermetic: the allowlist roots are redirected at tmp_path. A swap after the check is simulated by
wrapping the resolver the route calls.
"""

from __future__ import annotations

import os
from zlib import adler32

import pytest

from app import utils
from app.blueprints import files as files_bp

SECRET = "SDT_SECRET_KEY=hunter2"
JPEG = b"\xff\xd8\xff\xe0fake-jpeg"


@pytest.fixture()
def roots(tmp_path, monkeypatch):
    data_root = tmp_path / "processed"
    night = data_root / "2025-01-01"
    night.mkdir(parents=True)
    log = tmp_path / "varlogpipeline"
    log.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.env").write_text(SECRET + "\n")
    (outside / "private_name.jpg").write_bytes(b"x")
    root = str(data_root) + os.sep
    monkeypatch.setattr(utils, "DATA_ROOTS", [root])
    monkeypatch.setattr(utils, "MASTERFRAME_ROOTS", [])
    monkeypatch.setattr(utils, "ALLOWED_READ_ROOTS", [root, str(log) + os.sep])
    return {"night": night, "log": log, "outside": outside}


def _swap_after_check(monkeypatch, name, target):
    """Make files.<name> replace the checked file with a symlink to ``target`` before it returns."""
    real = getattr(files_bp, name)

    def swapped(candidate):
        resolved = real(candidate)
        if resolved is not None:
            os.unlink(resolved)
            os.symlink(target, resolved)
        return resolved

    monkeypatch.setattr(files_bp, name, swapped)


# --- /api/image (files-01) -------------------------------------------------------


def test_image_does_not_follow_a_symlink_swapped_in_after_the_check(client, roots, monkeypatch):
    fig = roots["night"] / "fig.jpg"
    fig.write_bytes(JPEG)
    _swap_after_check(monkeypatch, "resolve_existing_path", roots["outside"] / "secret.env")
    resp = client.get("/api/image", query_string={"filename": str(fig)})
    body = resp.get_data(as_text=True)
    assert SECRET not in body
    assert str(roots["night"]) not in body


def test_image_in_the_log_root_is_refused(client, roots):
    fig = roots["log"] / "a.jpg"
    fig.write_bytes(JPEG)
    resp = client.get("/api/image", query_string={"filename": str(fig)})
    assert resp.status_code == 404


def test_image_keeps_the_send_file_headers(client, roots):
    fig = roots["night"] / "fig.jpg"
    fig.write_bytes(JPEG)
    st = os.stat(fig)
    resp = client.get("/api/image", query_string={"filename": str(fig)})
    assert resp.status_code == 200
    assert resp.data == JPEG
    assert resp.mimetype == "image/jpeg"
    assert resp.content_length == len(JPEG)
    assert resp.headers["Cache-Control"] == "private, max-age=86400"
    assert resp.headers["Content-Disposition"] == "inline; filename=fig.jpg"
    etag = f"{st.st_mtime}-{st.st_size}-{adler32(str(fig).encode('utf-8')) & 0xFFFFFFFF}"
    assert resp.get_etag() == (etag, False)
    again = client.get("/api/image", query_string={"filename": str(fig)},
                       headers={"If-None-Match": f'"{etag}"'})
    assert again.status_code == 304


def test_image_500_body_has_no_exception_text(client, roots, monkeypatch):
    fig = roots["night"] / "fig.jpg"
    fig.write_bytes(JPEG)

    def boom(*_a, **_k):
        raise OSError(13, "Permission denied", str(fig))

    monkeypatch.setattr(files_bp, "send_file", boom)
    resp = client.get("/api/image", query_string={"filename": str(fig)})
    assert resp.status_code == 500
    assert resp.get_json() == {"success": False, "error": "Internal error"}


# --- /api/images, config branch (O5) -----------------------------------------------


def test_images_config_in_a_data_root_does_not_list_through_a_figures_symlink(client, roots):
    cfg = roots["night"] / "x.yml"
    cfg.write_text("a: 1\n")
    (roots["night"] / "figures").symlink_to(roots["outside"])
    body = client.get("/api/images", query_string={"config": str(cfg)}).get_data(as_text=True)
    assert "private_name.jpg" not in body


def test_images_config_in_the_log_root_does_not_list_outside(client, roots):
    (roots["log"] / "figures").symlink_to(roots["outside"])
    body = client.get("/api/images", query_string={"config": str(roots["log"] / "x.yml")}).get_data(as_text=True)
    assert "private_name.jpg" not in body


def test_images_config_still_lists_its_own_figures(client, roots):
    cfg = roots["night"] / "x.yml"
    cfg.write_text("a: 1\n")
    (roots["night"] / "figures").mkdir()
    (roots["night"] / "figures" / "a.jpg").write_bytes(JPEG)
    body = client.get("/api/images", query_string={"config": str(cfg)}).get_json()
    assert body["success"] is True
    assert body["images"] == [str(roots["night"] / "figures" / "a.jpg")]


# --- /api/text (auth-07) ------------------------------------------------------------


def test_text_500_body_has_no_absolute_path(client, roots):
    f = roots["night"] / "locked.log"
    f.write_text("x\n")
    f.chmod(0)
    try:
        resp = client.get("/api/text", query_string={"file_path": str(f)})
    finally:
        f.chmod(0o644)
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Internal error"}


# --- POST /api/comments -------------------------------------------------------------


def test_comment_append_does_not_follow_a_symlink_swapped_in(auth_client, roots, monkeypatch):
    victim = roots["outside"] / "victim.txt"
    victim.write_text("orig\n")
    (roots["night"] / "c.yml").write_text("a: 1\n")
    target = roots["night"] / "c.txt"
    target.write_text("")
    _swap_after_check(monkeypatch, "resolve_comments_file", victim)
    resp = auth_client.post("/api/comments", query_string={"file_path": str(target)},
                            json={"author": "a", "comment": "INJECTED"})
    assert victim.read_text() == "orig\n"
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "Failed to write comment"}


def test_comment_append_still_creates_the_file(auth_client, roots):
    (roots["night"] / "c.yml").write_text("a: 1\n")
    target = roots["night"] / "c.txt"
    resp = auth_client.post("/api/comments", query_string={"file_path": str(target)},
                            json={"author": "a", "comment": "hello"})
    assert resp.status_code == 200
    assert target.read_text().startswith("a|") and target.read_text().endswith("|hello\n")
