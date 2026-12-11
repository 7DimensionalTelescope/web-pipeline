"""Tests that need the live PostgreSQL database and/or the /lyman + /balmer NFS
mounts.

These are skipped unless RUN_INTEGRATION=1, and CI additionally deselects them
with `-m "not integration"`. Run them on an observatory host with:

    cd backend && RUN_INTEGRATION=1 python -m pytest -m integration -q
"""

from __future__ import annotations

import os

import pytest

pytestmark = pytest.mark.integration


def test_pipeline_status_returns_a_list_from_the_real_database(client):
    resp = client.get("/api/pipeline-status?date=2025-01-01")
    assert resp.status_code == 200
    assert isinstance(resp.get_json(), list)


def test_masterframe_status_returns_a_list_from_the_real_database(client):
    resp = client.get("/api/masterframe-status?date=2025-01-01")
    assert resp.status_code == 200
    assert isinstance(resp.get_json(), list)


def test_plot_v1_against_the_real_database(client):
    """End-to-end version of the "unhashable type: list" regression."""
    resp = client.get("/api/plot?version=v1&param=seeing&type=science&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    body = resp.get_json()
    assert isinstance(body, list), body


def test_plot_v2_against_the_real_database(client):
    resp = client.get("/api/plot?param=seeing&type=science&dateMin=2025-01-01&dateMax=2025-01-05")
    assert resp.status_code == 200
    assert isinstance(resp.get_json(), list)


def test_filter_definitions_come_from_the_pipeline_package(client):
    resp = client.get("/api/filter-definitions")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["all_filters"]
    assert body["broad_filters"]
    assert set(body["broad_filters"]).issubset(set(body["all_filters"]))


def test_status_endpoint_reports_the_data_mounts(client):
    resp = client.get("/api/status")
    assert resp.status_code == 200
    assert isinstance(resp.get_json(), dict)


def test_monitored_disks_are_reachable():
    from app.const import MONITORED_DISKS
    from app.utils import read_monitored_disks

    partitions = read_monitored_disks(ttl=0)
    present = [d for d in MONITORED_DISKS if os.path.isdir(d["path"])]
    assert len(partitions) == len(present)
    for part in partitions:
        assert part["total"] > 0
        assert 0.0 <= part["percent"] <= 100.0
