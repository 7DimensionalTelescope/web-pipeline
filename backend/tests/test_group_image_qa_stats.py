"""app.utils.group_image_qa_with_stats -- the box-plot summary /api/plot returns
when a date range is wider than GROUP_LIMIT days."""

from __future__ import annotations

import pytest

from app.utils import group_image_qa_with_stats


def row(nightdate="2025-01-01", unit="7DT01", filt="m650", **extra):
    base = {"nightdate": nightdate, "unit": unit, "filter": filt}
    base.update(extra)
    return base


def test_returns_a_list_not_a_dict():
    """Callers (and jsonify) rely on this being a JSON array."""
    out = group_image_qa_with_stats([row(seeing=1.0)], "seeing")
    assert isinstance(out, list)


def test_quartiles_of_a_known_sample():
    data = [row(seeing=v) for v in (1.0, 2.0, 3.0, 4.0, 5.0)]
    (stats,) = group_image_qa_with_stats(data, "seeing")
    assert stats["min"] == 1.0
    assert stats["q1"] == 2.0
    assert stats["median"] == 3.0
    assert stats["q3"] == 4.0
    assert stats["max"] == 5.0


def test_quartiles_interpolate_like_numpy_percentile():
    data = [row(zp=v) for v in (10.0, 20.0, 30.0, 40.0)]
    (stats,) = group_image_qa_with_stats(data, "zp")
    assert stats["min"] == 10.0
    assert stats["q1"] == pytest.approx(17.5)
    assert stats["median"] == pytest.approx(25.0)
    assert stats["q3"] == pytest.approx(32.5)
    assert stats["max"] == 40.0


def test_single_value_group_collapses_to_that_value():
    (stats,) = group_image_qa_with_stats([row(seeing=2.5)], "seeing")
    assert set(stats[k] for k in ("min", "q1", "median", "q3", "max")) == {2.5}


def test_stats_are_plain_floats_so_they_are_json_serialisable():
    """np.float64 leaks through jsonify on some Flask versions; the function
    casts to float on purpose."""
    (stats,) = group_image_qa_with_stats([row(seeing=1.0), row(seeing=2.0)], "seeing")
    for key in ("min", "q1", "median", "q3", "max"):
        assert type(stats[key]) is float


def test_all_none_group_yields_none_stats_not_an_exception():
    data = [row(seeing=None), row(seeing=None)]
    (stats,) = group_image_qa_with_stats(data, "seeing")
    assert stats["min"] is None
    assert stats["q1"] is None
    assert stats["median"] is None
    assert stats["q3"] is None
    assert stats["max"] is None
    # Grouping keys survive even when every measurement is missing.
    assert stats["nightdate"] == "2025-01-01"
    assert stats["unit"] == "7DT01"
    assert stats["filter"] == "m650"


def test_none_values_are_ignored_but_the_group_survives():
    data = [row(seeing=None), row(seeing=4.0), row(seeing=None), row(seeing=6.0)]
    (stats,) = group_image_qa_with_stats(data, "seeing")
    assert stats["min"] == 4.0
    assert stats["max"] == 6.0
    assert stats["median"] == pytest.approx(5.0)


def test_missing_key_is_treated_as_missing_value():
    """item.get(param) is used for the value, so a row lacking the column is
    skipped rather than raising KeyError."""
    (stats,) = group_image_qa_with_stats([row(), row(seeing=3.0)], "seeing")
    assert stats["min"] == 3.0
    assert stats["max"] == 3.0


def test_groups_are_split_by_every_filter_key():
    data = [
        row(nightdate="2025-01-01", unit="7DT01", filt="m650", seeing=1.0),
        row(nightdate="2025-01-01", unit="7DT01", filt="m675", seeing=2.0),
        row(nightdate="2025-01-01", unit="7DT02", filt="m650", seeing=3.0),
        row(nightdate="2025-01-02", unit="7DT01", filt="m650", seeing=4.0),
    ]
    out = group_image_qa_with_stats(data, "seeing")
    assert len(out) == 4
    assert {(s["nightdate"], s["unit"], s["filter"]) for s in out} == {
        ("2025-01-01", "7DT01", "m650"),
        ("2025-01-01", "7DT01", "m675"),
        ("2025-01-01", "7DT02", "m650"),
        ("2025-01-02", "7DT01", "m650"),
    }


def test_groups_are_sorted_by_nightdate():
    data = [
        row(nightdate="2025-03-01", seeing=1.0),
        row(nightdate="2025-01-01", seeing=2.0),
        row(nightdate="2025-02-01", seeing=3.0),
    ]
    out = group_image_qa_with_stats(data, "seeing")
    assert [s["nightdate"] for s in out] == ["2025-01-01", "2025-02-01", "2025-03-01"]


def test_custom_filter_by_controls_the_grouping_keys():
    data = [
        row(nightdate="2025-01-01", unit="7DT01", seeing=1.0),
        row(nightdate="2025-01-01", unit="7DT02", seeing=3.0),
    ]
    out = group_image_qa_with_stats(data, "seeing", filter_by=["nightdate"])
    assert len(out) == 1
    assert out[0]["min"] == 1.0 and out[0]["max"] == 3.0
    assert "unit" not in out[0]


def test_empty_input_yields_empty_output():
    assert group_image_qa_with_stats([], "seeing") == []


def test_null_nightdate_mixed_with_real_ones():
    """Regression: the sort key used to fall back to datetime.date.min for a
    null nightdate, so mixing null and string nightdates raised
    "'<' not supported between instances of 'str' and 'datetime.date'", which
    /api/plot swallowed into a 500. Sorting now normalises to a string.
    """
    data = [
        row(nightdate=None, seeing=1.0),
        row(nightdate="2025-01-01", seeing=2.0),
    ]
    out = group_image_qa_with_stats(data, "seeing")
    assert len(out) == 2
