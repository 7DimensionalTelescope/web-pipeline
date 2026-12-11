"""Security-critical: app.utils path allowlist.

``file_path``/``filename``/``config`` query parameters reach open(), send_file()
and makedirs() by way of these helpers. Anything that escapes utils.allowed_read_roots()
is an arbitrary-file-read (or, for /api/comments, an arbitrary-file-append).

These tests are hermetic: the allowlist roots come from the stub pipeline
(PathHandler.product_roots, pipeline.const), moved under tmp_path by the
``pipeline_root`` fixture, so nothing depends on the /lyman or /balmer NFS
mounts being present.
"""

from __future__ import annotations

import os

import pytest

from app import utils

ROOT_NAMES = ["processed", "too", "master_frame", "coadd"]


# Paths that must never resolve, regardless of whether they exist on disk.
ESCAPES = [
    "/etc/passwd",
    "/etc/shadow",
    "../../../../etc/passwd",
    "../../etc/passwd",
    "/balmer/data1/processed/../../../etc/passwd",
    "/lyman/data2/processed/../../../../etc/passwd",
    "/balmer/data1/processed/../../etc/passwd",
    "/home/7dt/web-pipeline/backend/.env",
    "/home/7dt/web-pipeline/backend/config.py",
    "/home/7dt/.ssh/id_rsa",
    "/proc/self/environ",
    "/root/.bashrc",
]


@pytest.fixture(autouse=True)
def _roots(pipeline_root):
    return pipeline_root


@pytest.mark.parametrize("candidate", ESCAPES)
def test_resolve_allowed_path_rejects_escapes(candidate):
    assert utils.resolve_allowed_path(candidate) is None


@pytest.mark.parametrize("candidate", ESCAPES)
def test_resolve_existing_path_rejects_escapes(candidate):
    assert utils.resolve_existing_path(candidate) is None


@pytest.mark.parametrize("empty", ["", None])
def test_empty_candidate_is_rejected(empty):
    assert utils.resolve_allowed_path(empty) is None
    assert utils.resolve_existing_path(empty) is None


@pytest.mark.parametrize("root", ROOT_NAMES)
def test_absolute_path_under_a_data_root_is_accepted(root, pipeline_root):
    """A well-formed absolute path is accepted whether or not it exists yet."""
    candidate = os.path.join(pipeline_root, root, "2025-01-01", "T00139", "m650", "config.yml")
    resolved = utils.resolve_allowed_path(candidate)
    assert resolved is not None
    assert resolved == os.path.realpath(candidate)


@pytest.mark.parametrize("root", ROOT_NAMES + ["log", "ref"])
def test_every_allowed_root_admits_a_child(root, pipeline_root):
    resolved = utils.resolve_allowed_path(os.path.join(pipeline_root, root, "some_file.log"))
    assert resolved is not None


def test_allowed_roots_are_the_product_roots_plus_logs_and_ref(pipeline_root):
    import pipeline.const as pconst

    assert utils.allowed_read_roots() == [str(pipeline_root / r) for r in ROOT_NAMES] + [
        pconst.PIPELINE_LOG_DIR, pconst.REF_DIR]


@pytest.mark.parametrize("relative", [
    "2025-01-01/T00139/m650/config.yml", "../../../etc/passwd", "2025-01-01/../../../../etc/passwd"])
def test_relative_path_is_refused(relative):
    """The caller names the file; the site never anchors a relative path to a root of its own."""
    assert utils.resolve_allowed_path(relative) is None
    assert utils.resolve_existing_path(relative) is None


# --------------------------------------------------------------------------
# resolve_existing_path needs real files, so point the roots at tmp_path.
# --------------------------------------------------------------------------


@pytest.fixture()
def sandbox(pipeline_root):
    """A file under the processed root and a secret outside every root."""
    data_root = pipeline_root / "processed"
    outside = pipeline_root / "outside"
    (data_root / "2025-01-01").mkdir(parents=True)
    outside.mkdir()

    allowed_file = data_root / "2025-01-01" / "config.yml"
    allowed_file.write_text("obj: NGC1234\n")
    secret = outside / "secret.env"
    secret.write_text("SDT_PASSWORD=hunter2\n")
    return {
        "data_root": data_root,
        "allowed_file": allowed_file,
        "secret": secret,
        "outside": outside,
    }


def test_existing_file_inside_root_resolves(sandbox):
    assert utils.resolve_existing_path(str(sandbox["allowed_file"])) == str(
        sandbox["allowed_file"]
    )


def test_existing_file_outside_root_is_rejected(sandbox):
    assert sandbox["secret"].is_file()
    assert utils.resolve_existing_path(str(sandbox["secret"])) is None


def test_traversal_to_an_existing_file_outside_root_is_rejected(sandbox):
    traversal = os.path.join(
        str(sandbox["data_root"]), "..", "outside", "secret.env"
    )
    assert os.path.isfile(os.path.realpath(traversal))
    assert utils.resolve_existing_path(traversal) is None
    assert utils.resolve_allowed_path(traversal) is None


def test_symlink_out_of_the_root_is_rejected(sandbox):
    """realpath() resolution means a planted symlink must not widen the allowlist."""
    link = sandbox["data_root"] / "2025-01-01" / "escape.yml"
    link.symlink_to(sandbox["secret"])
    assert utils.resolve_existing_path(str(link)) is None


def test_missing_file_is_rejected_by_resolve_existing_path(sandbox):
    missing = sandbox["data_root"] / "2025-01-01" / "nope.yml"
    assert utils.resolve_existing_path(str(missing)) is None
    # ...but resolve_allowed_path does not require existence.
    assert utils.resolve_allowed_path(str(missing)) == str(missing)


def test_directory_is_rejected_by_resolve_existing_path(sandbox):
    assert utils.resolve_existing_path(str(sandbox["data_root"])) is None


# --------------------------------------------------------------------------
# a pipeline without the new PathHandler calls
# --------------------------------------------------------------------------


def test_a_missing_pathhandler_call_names_itself_and_the_branch(monkeypatch):
    import pipeline.path

    monkeypatch.delattr(pipeline.path.PathHandler, "product_roots")
    with pytest.raises(utils.MissingPipelineCall, match="PathHandler.product_roots.*path-from-config"):
        utils.allowed_read_roots()
