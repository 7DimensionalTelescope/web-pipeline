import os

# Processed data was migrated from lyman to balmer. Older nights still live on
# lyman, so both roots are searched (first match wins) instead of hard-coding one.
DATA_ROOTS = [
    "/balmer/data1/processed/",
    "/lyman/data2/processed/",
]

MASTERFRAME_ROOTS = [
    "/balmer/data1/master_frame",
    "/lyman/data2/master_frame",
]

# Kept for backwards compatibility with callers that expect a single root.
DATA_DIR = next((p for p in DATA_ROOTS if os.path.isdir(p)), DATA_ROOTS[0])
MASTERFRAME_DIR = next((p for p in MASTERFRAME_ROOTS if os.path.isdir(p)), MASTERFRAME_ROOTS[0])

# Every directory the API is allowed to read files out of. Requests for paths
# outside this set are rejected (see utils.resolve_allowed_path).
ALLOWED_READ_ROOTS = DATA_ROOTS + MASTERFRAME_ROOTS + [
    "/var/log/pipeline/",
    "/home/7dt/pipeline/ref/",
]

# Disks surfaced in the dashboard "Storage" panel. The system monitor that
# writes /tmp/system_status.json only knows about the lyman mounts, so anything
# listed here that is missing from its output is measured on demand.
MONITORED_DISKS = [
    {"name": "Lyman data1", "path": "/lyman/data1"},
    {"name": "Lyman data2", "path": "/lyman/data2"},
    {"name": "Balmer data1", "path": "/balmer/data1"},
]

PROCEDURE = ['astrometry', 'single_photometry', 'combine', 'combined_photometry', 'subtraction']
FILTERS = [
    "m400", "m425", "m450", "m475", "m500", "m525", "m550", "m575", "m600", "m625",
    "m650", "m675", "m700", "m725", "m750", "m775", "m800", "m825", "m850", "m875",
    "u", "g", "r", "i", "z"]
