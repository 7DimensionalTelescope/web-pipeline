"""Every path the site reads comes from PathHandler and pipeline.const (web-paths-spec items 1-5).

Hermetic: the stub pipeline's PathHandler fake and pipeline.const are rooted under tmp_path (pipeline_root).
"""

from __future__ import annotations

import json
import sqlite3

import pytest

from app import utils
from app.blueprints import scheduler as scheduler_bp

JPEG = b"\xff\xd8\xff\xe0fake-jpeg"


def _jpgs(directory, *names):
    directory.mkdir(parents=True, exist_ok=True)
    for name in names:
        (directory / name).write_bytes(JPEG)


def _images(client, config):
    resp = client.get("/api/images", query_string={"config": str(config)})
    assert resp.status_code == 200, resp.data
    return resp.get_json()


# --- /api/images: one way for every kind of config (items 2, 3) -----------------------------


@pytest.mark.parametrize("config, figures", [
    ("processed/2025-03-24/T00138/white/T00138_white_2025-03-24.yml", "processed/2025-03-24/T00138/white/figures"),
    ("processed/2025-03-24/T00138/m400/T00138_m400_2025-03-24.yml", "processed/2025-03-24/T00138/m400/figures"),
    ("processed/2026-04-18/2026-04-18_7DT13.yml", "master_frame/2026-04-18/7DT13/figures"),
    ("coadd/COSMOS_1/white/COSMOS_1_white.yml", "coadd/COSMOS_1/white/figures"),
    ("too/2026-04-12/T14042/m586/T14042_m586_2026-04-12_ToO.yml", "too/2026-04-12/T14042/m586/figures"),
])
def test_images_lists_the_figure_directory_pathhandler_names(client, pipeline_root, config, figures):
    _jpgs(pipeline_root / figures, "a.jpg")
    _jpgs(pipeline_root / figures / "sub", "b.jpg")
    _jpgs(pipeline_root / figures / "sub" / "deeper", "c.jpg")
    body = _images(client, pipeline_root / config)
    assert body["success"] is True
    assert sorted(body["images"]) == [str(pipeline_root / figures / "a.jpg"), str(pipeline_root / figures / "sub" / "b.jpg")]
    assert sorted(body["names"]) == ["a.jpg", "b.jpg"]


def test_images_says_the_figure_directory_does_not_exist_yet(client, pipeline_root):
    config = pipeline_root / "processed/2025-03-23/T00138/white/T00138_white_2025-03-23.yml"
    assert _images(client, config) == {
        "success": False, "images": [], "reason": "the figure directory does not exist yet",
        "figure_dir": str(pipeline_root / "processed/2025-03-23/T00138/white/figures"),
    }


def test_images_says_the_figure_directory_holds_no_jpg(client, pipeline_root):
    figures = pipeline_root / "processed/2025-03-23/T00138/m875/figures"
    figures.mkdir(parents=True)
    (figures / "notes.png").write_bytes(b"x")
    body = _images(client, pipeline_root / "processed/2025-03-23/T00138/m875/T00138_m875_2025-03-23.yml")
    assert body["reason"] == "the figure directory holds no jpg"
    assert body["figure_dir"] == str(figures)


@pytest.mark.parametrize("config", [
    "debug/2024-09-02/2024-09-02_7DT02.yml",          # a name PathHandler places, in a directory it does not
    "processed/2024-09-02/x/2024-09-02_7DT02.yml",
])
def test_images_refuses_a_config_not_where_pathhandler_puts_it(client, pipeline_root, config):
    """PathHandler raises for it (branch path-from-config); its text is the reason."""
    _jpgs(pipeline_root / "master_frame/2024-09-02/7DT02/figures", "a.jpg")
    assert _images(client, pipeline_root / config) == {
        "success": False, "images": [], "figure_dir": None,
        "reason": f"Misplaced config {pipeline_root / config}: predicted "
                  f"{pipeline_root}/processed/2024-09-02/2024-09-02_7DT02.yml"}


def test_images_refuses_a_misplaced_config_without_the_pathhandler_guard(client, pipeline_root, monkeypatch):
    """A PathHandler that places the config elsewhere without raising: the site's own comparison refuses it."""
    import pipeline.path

    monkeypatch.setattr(pipeline.path, "GUARD", False)
    _jpgs(pipeline_root / "master_frame/2024-09-02/7DT02/figures", "a.jpg")
    assert _images(client, pipeline_root / "debug/2024-09-02/2024-09-02_7DT02.yml") == {
        "success": False, "images": [], "reason": "outside the pipeline's directories", "figure_dir": None}


def test_images_gives_pathhandlers_valueerror_as_the_reason(client, pipeline_root):
    body = _images(client, pipeline_root / "processed/2027-01-10/T00138/m400/T00138_m400_2027-01-10.yml")
    assert body["success"] is False
    assert body["reason"].startswith("Nightdate cap (2027-01-10) reached")
    assert body["figure_dir"] is None


@pytest.mark.parametrize("query", [
    {"nightdate": "2025-03-24", "obj": "T00138", "filt": "m400"},
    {"masterframe": "true", "nightdate": "2026-04-18", "unit": "7DT13"},
    {"config": "T00138_m400_2025-03-24"},
])
def test_images_takes_only_a_config_yml(client, pipeline_root, query):
    resp = client.get("/api/images", query_string=query)
    assert resp.status_code == 400
    assert resp.get_json()["success"] is False


def test_images_answers_503_naming_the_missing_call(client, pipeline_root, monkeypatch):
    import pipeline.path

    monkeypatch.delattr(pipeline.path.PathHandler, "product_roots")
    resp = client.get("/api/images", query_string={
        "config": str(pipeline_root / "processed/2025-03-24/T00138/m400/T00138_m400_2025-03-24.yml")})
    assert resp.status_code == 503
    assert "PathHandler.product_roots" in resp.get_json()["error"]
    assert "path-from-config" in resp.get_json()["error"]


def test_masterframe_sub_button_filters_the_config_figures(client, pipeline_root):
    figures = pipeline_root / "master_frame/2026-04-18/7DT13/figures"
    _jpgs(figures, "bias_7DT13_x.jpg", "dark_7DT13_100s_x.jpg", "flat_7DT13_m400_x.jpg")
    resp = client.get("/api/image", query_string={
        "config": str(pipeline_root / "processed/2026-04-18/2026-04-18_7DT13.yml"), "dtype": "dark"})
    assert resp.status_code == 200, resp.data
    assert resp.data == JPEG


def test_masterframe_sub_button_gives_the_reason_of_an_empty_figure_directory(client, pipeline_root):
    resp = client.get("/api/image", query_string={
        "config": str(pipeline_root / "processed/2026-04-18/2026-04-18_7DT13.yml"), "dtype": "dark"})
    assert resp.status_code == 404
    assert resp.get_json() == {"success": False, "error": "No image found",
                               "reason": "the figure directory does not exist yet"}


# --- /api/text and /api/comments: absolute paths under the product, log and ref roots -----


def test_text_refuses_a_bare_stem(client, pipeline_root):
    night = pipeline_root / "processed/2025-03-24/T00138/m400"
    night.mkdir(parents=True)
    (night / "T00138_m400_2025-03-24.yml").write_text("a: 1\n")
    resp = client.get("/api/text", query_string={"file_path": "T00138_m400_2025-03-24"})
    assert resp.status_code == 400


@pytest.mark.parametrize("path", [
    "too/2026-04-12/T14042/m586/T14042_m586_2026-04-12_ToO.log",
    "coadd/COSMOS_1/white/COSMOS_1_white.log",
    "log/2026-12-08_monitor_1.log",
])
def test_text_reads_the_too_coadd_and_log_roots(client, pipeline_root, path):
    (pipeline_root / path).parent.mkdir(parents=True)
    (pipeline_root / path).write_text("line\n")
    resp = client.get("/api/text", query_string={"file_path": str(pipeline_root / path)})
    assert resp.status_code == 200, resp.data
    assert resp.get_json()["content"] == "line\n"


def test_comments_are_read_in_a_too_directory(client, pipeline_root):
    night = pipeline_root / "too/2026-04-12/T14042/m586"
    night.mkdir(parents=True)
    (night / "T14042_m586_2026-04-12_ToO.yml").write_text("a: 1\n")
    (night / "T14042_m586_2026-04-12_ToO.txt").write_text("me|2026-04-13T00:00:00.000Z|seen\n")
    resp = client.get("/api/comments", query_string={"file_path": str(night / "T14042_m586_2026-04-12_ToO.txt")})
    assert resp.get_json() == {"comments": [{"author": "me", "datetime": "2026-04-13T00:00:00.000Z", "text": "seen"}]}


# --- /api/single_image, /api/inst-log, /api/qa-config, logs (items 1, 5) -----------------------


def test_single_image_reads_the_figure_dir_of_the_image_name(client, pipeline_root):
    figures = pipeline_root / "processed/2025-03-24/T00138/m400/figures"
    _jpgs(figures, "T00138_m400_2025-03-24_coadd.jpg")
    resp = client.get("/api/single_image", query_string={"image_name": "T00138_m400_2025-03-24_coadd"})
    assert resp.status_code == 200, resp.data
    assert resp.get_json()["images"] == [str(figures / "T00138_m400_2025-03-24_coadd.jpg")]


def test_inst_log_reads_the_changelog_dir_of_pathhandler(client, pipeline_root):
    events = pipeline_root / "ref" / "InstrumEvent"
    events.mkdir(parents=True)
    (events / "changelog_unit3.txt").write_text("date\tparts\tcomment\n2026-01-02\tfilter\tswapped\n")
    every = client.get("/api/inst-log").get_json()
    one = client.get("/api/inst-log", query_string={"unit": "3"}).get_json()
    expected = [{"unit": "3", "date": "2026-01-02", "parts": "filter", "comment": "swapped"}]
    assert every == one == {"success": True, "events": expected}


def test_qa_config_reads_preprocess_json_under_ref_dir(client, pipeline_root):
    (pipeline_root / "ref" / "qa").mkdir(parents=True)
    (pipeline_root / "ref" / "qa" / "preprocess.json").write_text('{"bias": {"clipmed": [0, 1]}}')
    resp = client.get("/api/qa-config", query_string={"type": "preprocess"})
    assert resp.get_json() == {"success": True, "type": "preprocess", "data": {"bias": {"clipmed": [0, 1]}}}
    assert client.get("/api/qa-config", query_string={"type": "masterframe"}).status_code == 400


def test_pipeline_log_globs_the_pipeline_log_dir(client, pipeline_root):
    (pipeline_root / "log").mkdir()
    (pipeline_root / "log" / "2026-12-08_17-23-46_monitor_1.log").write_text("monitor line\n")
    assert client.get("/api/pipeline-log").get_json() == {"type": "log", "content": "monitor line\n"}


def test_service_log_reads_the_trigger_log_of_pipeline_const(client, pipeline_root):
    (pipeline_root / "pipeline-trigger.log").write_text("trigger line\n")
    assert client.get("/api/service-log").get_json() == {"type": "log", "content": "trigger line\n"}


# --- /api/scheduler rows: companion files and what a Pending row waits for (items 3, 4) -------

_SCHEMA = """
CREATE TABLE scheduler (
    "index" INTEGER PRIMARY KEY, config TEXT NOT NULL, "config_type" TEXT NOT NULL, input_type TEXT NOT NULL,
    is_ready INTEGER NOT NULL, priority INTEGER NOT NULL, readiness INTEGER NOT NULL, status TEXT NOT NULL,
    dependent_idx TEXT, pid INTEGER, "kwargs" TEXT, process_start TEXT, process_end TEXT, dispatch TEXT
);
"""
NIGHT = "/d/processed/2025-03-23/T00138"


@pytest.fixture()
def queue(pipeline_root, monkeypatch):
    path = pipeline_root / "scheduler.db"
    conn = sqlite3.connect(path)
    conn.executescript(_SCHEMA)
    rows = [
        (1089831, f"{NIGHT}/m875/T00138_m875_2025-03-23.yml", "science", "Failed", json.dumps([1089833])),
        (1089832, f"{NIGHT}/m400/T00138_m400_2025-03-23.yml", "science", "Completed", json.dumps([1089833, 7])),
        (1089833, f"{NIGHT}/white/T00138_white_2025-03-23.yml", "crossfilter", "Pending", "[]"),
        (7, f"{NIGHT}/white/T00138_white_2025-03-23.yml", "crossfilter", "Completed", None),
    ]
    conn.executemany(
        "INSERT INTO scheduler VALUES (?, ?, ?, 'Daily', 0, 0, 1, ?, ?, 0, '{}', '', '', '')", rows)
    conn.commit()
    conn.close()
    monkeypatch.setattr(scheduler_bp, "SCHEDULER_DB_PATH", str(path))
    return path


def _rows(client):
    resp = client.get("/api/scheduler", query_string={"order": "asc"})
    assert resp.status_code == 200, resp.data
    return {row["index"]: row for row in resp.get_json()["data"]}


def test_scheduler_rows_carry_the_companion_files_of_pathhandler(client, queue):
    row = _rows(client)[1089833]
    stem = f"{NIGHT}/white/T00138_white_2025-03-23"
    assert (row["log_file"], row["debug_log_file"], row["comments_file"]) == (
        stem + ".log", stem + "_debug.log", stem + ".txt")


def test_a_pending_row_names_the_rows_it_waits_for(client, queue):
    rows = _rows(client)
    assert rows[1089833]["waits_for"] == [
        {"index": 1089831, "name": "T00138_m875_2025-03-23", "status": "Failed"},
        {"index": 1089832, "name": "T00138_m400_2025-03-23", "status": "Completed"},
    ]
    assert rows[7]["waits_for"] == [] and rows[1089831]["waits_for"] == []


def test_a_malformed_dependent_idx_drops_waits_for_and_keeps_the_page(client, queue):
    conn = sqlite3.connect(queue)
    conn.execute("UPDATE scheduler SET dependent_idx = '[1,' WHERE \"index\" = 7")
    conn.commit()
    conn.close()
    rows = _rows(client)
    assert len(rows) == 4
    assert rows[1089833]["waits_for"] == []


def test_queue_counts_need_no_new_call_and_rows_answer_503(client, queue, monkeypatch):
    import pipeline.path

    monkeypatch.delattr(pipeline.path.PathHandler, "log_file")
    assert client.get("/api/scheduler", query_string={"limit": "0"}).status_code == 200
    resp = client.get("/api/scheduler")
    assert resp.status_code == 503
    assert "PathHandler.log_file" in resp.get_json()["error"]


def test_the_queue_database_is_pipeline_consts():
    import os

    import pipeline.const as pconst

    assert scheduler_bp.SCHEDULER_DB_PATH == os.path.join(pconst._ROOT, pconst.LAYOUT["SCHEDULER_DB_PATH"])
