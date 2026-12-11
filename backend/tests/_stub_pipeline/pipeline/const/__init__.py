"""Deployment values of the real pipeline.const, rooted in a temp directory that nothing creates.

Tests that need files take the ``pipeline_root`` fixture, which moves every value into tmp_path.
"""

import os
import tempfile

STUB = True

LAYOUT = {
    "PROCESSED_DIR": "processed",
    "TOO_PROCESSED_DIR": "too",
    "MASTER_FRAME_DIR": "master_frame",
    "COADD_DIR": "coadd",
    "PIPELINE_LOG_DIR": "log",
    "PIPELINE_TRIGGER_LOG_FILE": "pipeline-trigger.log",
    "REF_DIR": "ref",
    "SCHEDULER_DB_PATH": "scheduler.db",
    "STALE_SWEEP_DIR": "stale_sweep",
}

_ROOT = os.path.join(tempfile.gettempdir(), "web-pipeline-stub")
globals().update({name: os.path.join(_ROOT, sub) for name, sub in LAYOUT.items()})
