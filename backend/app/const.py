# Disks surfaced in the dashboard "Storage" panel. The system monitor that
# writes /tmp/system_status.json only knows about the lyman mounts, so anything
# listed here that is missing from its output is measured on demand.
MONITORED_DISKS = [
    {"name": "Lyman data1", "path": "/lyman/data1"},
    {"name": "Lyman data2", "path": "/lyman/data2"},
    {"name": "Balmer data1", "path": "/balmer/data1"},
]

# Directories the site may read files from.
DATA_ROOTS = [
    "/lyman/data2/processed",
    "/balmer/data1/processed",
    "/lyman/data2/too",
    "/balmer/data1/too",
    "/lyman/data2/master_frame",
    "/balmer/data1/master_frame",
    "/balmer/data1/coadd",
]

PROCEDURE = ['astrometry', 'single_photometry', 'combine', 'combined_photometry', 'subtraction']
FILTERS = [
    "m400", "m425", "m450", "m475", "m500", "m525", "m550", "m575", "m600", "m625",
    "m650", "m675", "m700", "m725", "m750", "m775", "m800", "m825", "m850", "m875",
    "u", "g", "r", "i", "z"]
