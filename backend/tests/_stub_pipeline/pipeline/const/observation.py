"""Filter names. Mirrors the shape (not necessarily the exact contents) of the
real pipeline.const.observation, which /api/filter-definitions reads."""

BROAD_FILTERS = ["u", "g", "r", "i", "z"]

ALL_FILTERS = [
    "m400", "m425", "m450", "m475", "m500", "m525", "m550", "m575",
    "m600", "m625", "m650", "m675", "m700", "m725", "m750", "m775",
    "m800", "m825", "m850", "m875",
] + BROAD_FILTERS
