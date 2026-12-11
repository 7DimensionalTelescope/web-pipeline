"""Functional defects of the audit: white rows in the Pipeline tab (item 6), known-03, known-07 and known-09."""

import pytest


class _Row:
    def __init__(self, name, config_type):
        self.name = name
        self.config_type = config_type

    def to_dict(self):
        return {"name": self.name, "config_type": self.config_type}


class _ProcessStatusDB:
    """Answers like the stable reader: None, one bare row, or a list."""

    def __init__(self, result):
        self.calls = []
        db = self

        class process_status:
            @staticmethod
            def read_data_by_params(**kwargs):
                db.calls.append(kwargs)
                return result

        self.process_status = process_status


# Item 6: the Pipeline tab lists the white (crossfilter) configs beside the science configs

def test_pipeline_status_lists_science_and_white_rows_of_the_night(client, patch_get_db):
    db = _ProcessStatusDB([
        _Row("T00138_m875_2025-03-24", "science"),
        _Row("T00138_white_2025-03-24", "crossfilter"),
        _Row("2025-03-24_7DT01", "preprocess"),
    ])
    patch_get_db(db)

    resp = client.get("/api/pipeline-status?date=2025-03-24")
    assert resp.status_code == 200
    assert resp.get_json() == [
        {"name": "T00138_m875_2025-03-24", "config_type": "science", "comments": 0, "image_config": None},
        {"name": "T00138_white_2025-03-24", "config_type": "crossfilter", "comments": 0, "image_config": None},
    ]
    assert db.calls == [{"return_pyTable": True, "nightdate": "2025-03-24"}]


@pytest.mark.parametrize("config_type", ["science", "crossfilter"])
def test_pipeline_status_lists_the_only_row_of_a_night(client, patch_get_db, config_type):
    """The stable reader returns a bare row, not a list, when one row matches."""
    patch_get_db(_ProcessStatusDB(_Row("UDS_white_2026-11-14", config_type)))

    resp = client.get("/api/pipeline-status?date=2026-11-14")
    assert resp.status_code == 200
    assert resp.get_json() == [
        {"name": "UDS_white_2026-11-14", "config_type": config_type, "comments": 0, "image_config": None}]


# known-03: the v2 range includes the whole dateMax day

def test_plot_v2_one_day_range_reads_up_to_the_next_midnight(client, fake_db):
    resp = client.get("/api/plot?param=seeing&type=single&dateMin=2025-01-01&dateMax=2025-01-01")
    assert resp.status_code == 200
    ((_, _, kwargs),) = fake_db.calls
    assert kwargs["date_min"] == "2025-01-01"
    assert kwargs["date_max"] == "2025-01-02"


def test_plot_v2_shift_does_not_widen_the_grouping_decision(client, fake_db, monkeypatch):
    """A 14-day range stays on the ungrouped reader; only the query end moves."""

    def grouped(*args, **kwargs):
        raise AssertionError("a 14-day range must not be grouped")

    monkeypatch.setattr("app.blueprints.common.get_image_qa_grouped", grouped)
    resp = client.get("/api/plot?param=seeing&type=single&dateMin=2025-01-01&dateMax=2025-01-15")
    assert resp.status_code == 200
    ((_, _, kwargs),) = fake_db.calls
    assert kwargs["date_max"] == "2025-01-16"


# known-09: each row carries the number of comments its popup shows

class _CommentedRow(_Row):
    def __init__(self, name, config_type, comments_file):
        super().__init__(name, config_type)
        self.comments_file = comments_file

    def to_dict(self):
        return {**super().to_dict(), "comments_file": self.comments_file}


def _commented_config(root, stem, text):
    directory = root / "processed/2025-03-24/T00138/m400"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{stem}.yml").write_text("a: 1\n")
    comments = directory / f"{stem}.txt"
    if text is not None:
        comments.write_text(text)
    return comments


def test_pipeline_status_rows_carry_their_comment_count(client, patch_get_db, pipeline_root):
    two = _commented_config(pipeline_root, "T00138_m400_2025-03-24", "a|t|one\nmalformed\nb|t|two|with pipe\n")
    none = _commented_config(pipeline_root, "T00138_m425_2025-03-24", None)
    patch_get_db(_ProcessStatusDB([
        _CommentedRow("T00138_m400_2025-03-24", "science", str(two)),
        _CommentedRow("T00138_m425_2025-03-24", "science", str(none)),
        _CommentedRow("T00138_white_2025-03-24", "crossfilter", None),
    ]))

    rows = client.get("/api/pipeline-status?date=2025-03-24").get_json()
    assert [row["comments"] for row in rows] == [2, 0, 0]
    popup = client.get("/api/comments", query_string={"file_path": str(two)}).get_json()["comments"]
    assert len(popup) == rows[0]["comments"]


def test_masterframe_status_rows_carry_their_comment_count(client, patch_get_db, pipeline_root):
    comments = _commented_config(pipeline_root, "T00138_m400_2025-03-24", "a|t|one\n")
    row = _CommentedRow("2025-03-24_7DT01", "preprocess", str(comments))
    row.id = 1
    patch_get_db(_MasterframeDB(row, {1: []}))

    rows = client.get("/api/masterframe-status?date=2025-03-24").get_json()
    assert [(r["name"], r["comments"]) for r in rows] == [("2025-03-24_7DT01", 1)]


def test_an_unreadable_comments_file_counts_zero_and_keeps_the_night(client, patch_get_db, pipeline_root):
    comments = _commented_config(pipeline_root, "T00138_m400_2025-03-24", "a|t|one\n")
    comments.chmod(0)
    patch_get_db(_ProcessStatusDB([_CommentedRow("T00138_m400_2025-03-24", "science", str(comments))]))

    resp = client.get("/api/pipeline-status?date=2025-03-24")
    assert resp.status_code == 200
    assert resp.get_json()[0]["comments"] == 0


def test_comment_counts_need_no_new_pipeline_call(client, patch_get_db, pipeline_root, monkeypatch):
    """Against the stable pipeline (no product_roots) the night is listed and the counts are 0."""
    import pipeline.path

    comments = _commented_config(pipeline_root, "T00138_m400_2025-03-24", "a|t|one\n")
    monkeypatch.delattr(pipeline.path.PathHandler, "product_roots")
    patch_get_db(_ProcessStatusDB([_CommentedRow("T00138_m400_2025-03-24", "science", str(comments))]))

    resp = client.get("/api/pipeline-status?date=2025-03-24")
    assert resp.status_code == 200
    assert resp.get_json()[0]["comments"] == 0


# The image button of a status row asks with the yml PathHandler places: 437 rows hold config_file twice ("A A")

class _NamedRow(_Row):
    def __init__(self, name, config_type, config_file, id=1):
        super().__init__(name, config_type)
        self.config_file = config_file
        self.id = id

    def to_dict(self):
        return {**super().to_dict(), "config_file": self.config_file}


def _yml(root, relative):
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("a: 1\n")
    return str(path)


def test_a_doubled_config_file_gets_the_yml_pathhandler_places_for_its_name(client, patch_get_db, pipeline_root):
    config = _yml(pipeline_root, "processed/2024-08-10/LDS749B/m775/LDS749B_m775_2024-08-10.yml")
    figures = pipeline_root / "processed/2024-08-10/LDS749B/m775/figures"
    figures.mkdir()
    (figures / "a.jpg").write_bytes(b"\xff\xd8")
    patch_get_db(_ProcessStatusDB(_NamedRow("LDS749B_m775_2024-08-10", "science", f"{config} {config}")))

    (row,) = client.get("/api/pipeline-status?date=2024-08-10").get_json()
    assert row["config_file"] == f"{config} {config}"
    assert row["image_config"] == config
    assert client.get("/api/images", query_string={"config": row["image_config"]}).get_json()["images"] == [
        str(figures / "a.jpg")]


def test_a_config_where_pathhandler_puts_it_is_kept_whatever_the_name_says(client, patch_get_db, pipeline_root):
    """id 136658: name of the next night, config_file of its own night; the next night's yml exists."""
    config = _yml(pipeline_root, "processed/2023-10-25/UDS/m675/UDS_m675_2023-10-25.yml")
    _yml(pipeline_root, "processed/2023-10-26/UDS/m675/UDS_m675_2023-10-26.yml")
    patch_get_db(_ProcessStatusDB(_NamedRow("UDS_m675_2023-10-26", "science", config)))

    (row,) = client.get("/api/pipeline-status?date=2023-10-25").get_json()
    assert row["image_config"] == config


def test_a_misplaced_config_keeps_its_path_when_no_yml_has_its_name(client, patch_get_db, pipeline_root):
    """The image button then shows PathHandler's refusal."""
    config = _yml(pipeline_root, "debug/2024-09-02/2024-09-02_7DT02.yml")
    patch_get_db(_MasterframeDB(_NamedRow("2024-09-02_7DT02", "preprocess", config), {1: []}))

    (row,) = client.get("/api/masterframe-status?date=2024-09-02").get_json()
    assert row["image_config"] == config
    assert client.get("/api/images", query_string={"config": config}).get_json()["reason"] == (
        f"Misplaced config {config}: predicted {pipeline_root}/processed/2024-09-02/2024-09-02_7DT02.yml")


def test_image_config_needs_no_new_pipeline_call(client, patch_get_db, pipeline_root, monkeypatch):
    import pipeline.path

    config = _yml(pipeline_root, "processed/2024-08-10/LDS749B/m775/LDS749B_m775_2024-08-10.yml")
    monkeypatch.delattr(pipeline.path.PathHandler, "product_roots")
    patch_get_db(_ProcessStatusDB(_NamedRow("LDS749B_m775_2024-08-10", "science", f"{config} {config}")))

    resp = client.get("/api/pipeline-status?date=2024-08-10")
    assert resp.status_code == 200
    assert resp.get_json()[0]["image_config"] == f"{config} {config}"


# masterframe-status on a night with one preprocess row (the reader returns a bare row)

class _Image:
    def __init__(self, image_type, exptime=None, filter=None):
        self.image_type, self.exptime, self.filter = image_type, exptime, filter


class _MasterframeDB(_ProcessStatusDB):
    def __init__(self, result, images):
        super().__init__(result)
        db = self

        class image_qa:
            @staticmethod
            def get_by_process_status_id(process_status_id):
                return images[process_status_id]

            @staticmethod
            def classify_images(found):
                return {
                    "bias": any(i.image_type == "bias" for i in found),
                    "dark": [i.exptime for i in found if i.image_type == "dark"],
                    "flat": [i.filter for i in found if i.image_type == "flat"],
                }

        self.image_qa = image_qa


def test_masterframe_status_lists_the_only_preprocess_row_of_a_night(client, patch_get_db, pipeline_root):
    config = _yml(pipeline_root, "processed/2023-10-08/2023-10-08_7DT01.yml")
    db = _MasterframeDB(_NamedRow("2023-10-08_7DT01", "preprocess", config, id=136442),
                        {136442: [_Image("bias"), _Image("dark", exptime=100.0), _Image("flat", filter="m400")]})
    patch_get_db(db)

    resp = client.get("/api/masterframe-status?date=2023-10-08")
    assert resp.status_code == 200, resp.data
    assert resp.get_json() == [{
        "name": "2023-10-08_7DT01", "config_type": "preprocess", "config_file": config, "image_config": config,
        "bias": True, "dark": [100.0], "flat": ["m400"], "comments": 0,
    }]
    assert db.calls == [{"return_pyTable": True, "nightdate": "2023-10-08", "config_type": "preprocess"}]
