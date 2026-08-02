"""Security-critical: app.utils path allowlist.

``file_path``/``filename``/``config`` query parameters reach open(), send_file()
and makedirs() by way of these helpers. Anything that escapes ALLOWED_READ_ROOTS
is an arbitrary-file-read (or, for /api/comments, an arbitrary-file-append).

These tests are hermetic: the allowlist roots are redirected at tmp_path
wherever real files are needed, so nothing depends on the /lyman or /balmer NFS
mounts being present.
"""

from __future__ import annotations

import os

import pytest

from app import utils
from app.const import ALLOWED_READ_ROOTS, DATA_ROOTS, MASTERFRAME_ROOTS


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


@pytest.mark.parametrize("root", DATA_ROOTS + MASTERFRAME_ROOTS)
def test_absolute_path_under_a_data_root_is_accepted(root):
    """A well-formed absolute path is accepted whether or not it exists yet."""
    candidate = os.path.join(root, "2025-01-01", "T00139", "m650", "config.yml")
    resolved = utils.resolve_allowed_path(candidate)
    assert resolved is not None
    assert resolved == os.path.realpath(candidate)


@pytest.mark.parametrize("root", ALLOWED_READ_ROOTS)
def test_every_allowed_root_admits_a_child(root):
    resolved = utils.resolve_allowed_path(os.path.join(root, "some_file.log"))
    assert resolved is not None


def test_relative_path_is_anchored_to_a_data_root():
    resolved = utils.resolve_allowed_path("2025-01-01/T00139/m650/config.yml")
    assert resolved is not None
    assert any(
        resolved.startswith(os.path.realpath(r) + os.sep)
        for r in DATA_ROOTS + MASTERFRAME_ROOTS
    )


def test_relative_path_cannot_climb_out_of_its_root():
    """A relative path is joined onto a root, so it must still be re-checked."""
    assert utils.resolve_allowed_path("../../../etc/passwd") is None
    assert utils.resolve_allowed_path("2025-01-01/../../../../etc/passwd") is None


# --------------------------------------------------------------------------
# resolve_existing_path needs real files, so point the roots at tmp_path.
# --------------------------------------------------------------------------


@pytest.fixture()
def sandbox(tmp_path, monkeypatch):
    """Redirect the allowlist at a temporary directory tree.

    utils binds the constants at import time (``from .const import ...``), so
    the names must be patched on ``app.utils`` itself.
    """
    data_root = tmp_path / "data" / "processed"
    outside = tmp_path / "outside"
    (data_root / "2025-01-01").mkdir(parents=True)
    outside.mkdir()

    allowed_file = data_root / "2025-01-01" / "config.yml"
    allowed_file.write_text("obj: NGC1234\n")
    secret = outside / "secret.env"
    secret.write_text("SDT_PASSWORD=hunter2\n")

    roots = [str(data_root) + os.sep]
    monkeypatch.setattr(utils, "DATA_ROOTS", roots)
    monkeypatch.setattr(utils, "MASTERFRAME_ROOTS", [])
    monkeypatch.setattr(utils, "ALLOWED_READ_ROOTS", roots)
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


def test_existing_file_resolves_from_relative_path(sandbox):
    assert utils.resolve_existing_path("2025-01-01/config.yml") == str(
        sandbox["allowed_file"]
    )


def test_existing_file_outside_root_is_rejected(sandbox):
    assert sandbox["secret"].is_file()
    assert utils.resolve_existing_path(str(sandbox["secret"])) is None


def test_traversal_to_an_existing_file_outside_root_is_rejected(sandbox):
    traversal = os.path.join(
        str(sandbox["data_root"]), "..", "..", "outside", "secret.env"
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
# strip_data_root
# --------------------------------------------------------------------------


@pytest.mark.parametrize("root", DATA_ROOTS + MASTERFRAME_ROOTS)
def test_strip_data_root_round_trips(root):
    relative = os.path.join("2025-01-01", "T00139", "m650", "figures", "x.jpg")
    absolute = os.path.join(root, relative)

    stripped = utils.strip_data_root(absolute)
    assert stripped == relative
    assert not stripped.startswith(os.sep)
    # The relative form must resolve back to the same absolute path.
    assert utils.resolve_allowed_path(stripped) is not None


def test_strip_data_root_leaves_foreign_paths_alone():
    assert utils.strip_data_root("/etc/passwd") == "/etc/passwd"
    assert utils.strip_data_root("already/relative.jpg") == "already/relative.jpg"


def test_strip_data_root_does_not_strip_a_partial_prefix_match():
    """/balmer/data1/processed_backup must not be treated as being under
    /balmer/data1/processed."""
    sibling = DATA_ROOTS[0].rstrip(os.sep) + "_backup/x.jpg"
    assert utils.strip_data_root(sibling) == sibling
