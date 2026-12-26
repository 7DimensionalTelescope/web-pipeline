"""
Utility functions for the web pipeline backend.
Contains helper functions that were previously in monitor.py or routes.py.
"""

from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
import os
import shutil
import threading
import time
from .const import MONITORED_DISKS

from collections import defaultdict
import datetime
import glob
import numpy as np
from typing import List, Dict, Any, Optional, Tuple

OUTSIDE = "outside the pipeline's directories"


class MissingPipelineCall(Exception):
    """The imported pipeline lacks a PathHandler call; the route answers 503 with this text."""


def path_handler(call: Optional[str] = None):
    """PathHandler, imported when needed; MissingPipelineCall when it has no ``call``."""
    from pipeline.path import PathHandler

    if call and not hasattr(PathHandler, call):
        raise MissingPipelineCall(
            f"The pipeline this site imports has no PathHandler.{call}; it comes with the pipeline "
            "branch path-from-config, which is not released yet."
        )
    return PathHandler


def data_roots() -> List[str]:
    """Product roots of every disk, from PathHandler.product_roots()."""
    return [root for root in path_handler("product_roots").product_roots() if root]


def allowed_read_roots() -> List[str]:
    """Every directory the API may read files out of: the product roots, the pipeline logs and ref/."""
    import pipeline.const as pconst

    return data_roots() + [pconst.PIPELINE_LOG_DIR, pconst.REF_DIR]


def _norm_root(root: str) -> str:
    """Absolute, symlink-free root with exactly one trailing separator."""
    return os.path.realpath(root) + os.sep


def _under(real: str, roots: List[str]) -> bool:
    return any(real == r.rstrip(os.sep) or real.startswith(r) for r in map(_norm_root, roots))


def resolve_allowed_path(candidate: str, roots: Optional[List[str]] = None) -> Optional[str]:
    """Real path of an absolute ``candidate`` inside ``roots`` (default allowed_read_roots()), else None.

    A relative path is refused: the caller names the file, the site never guesses where it lives.
    """
    if not candidate or not os.path.isabs(candidate):
        return None
    real = os.path.realpath(candidate)
    return real if _under(real, allowed_read_roots() if roots is None else roots) else None


def resolve_existing_path(candidate: str, roots: Optional[List[str]] = None) -> Optional[str]:
    """Like resolve_allowed_path but also requires the file to exist."""
    resolved = resolve_allowed_path(candidate, roots)
    return resolved if resolved is not None and os.path.isfile(resolved) else None


def resolve_comments_file(candidate: str) -> Optional[str]:
    """Comments file of an existing config: <config>.txt beside <config>.yml under a data root."""
    resolved = resolve_allowed_path(candidate, data_roots())
    if resolved is None or not resolved.endswith(".txt"):
        return None
    if not os.path.isfile(resolved[:-len(".txt")] + ".yml"):
        return None
    return resolved


def count_comments(candidate: Optional[str]) -> int:
    """Number of comments GET /api/comments lists for a comments file; 0 when it cannot be read."""
    try:
        if not candidate or not os.path.isfile(candidate):
            return 0
        resolved = resolve_comments_file(candidate)
        if resolved is None:
            return 0
        with open(resolved, "r") as f:
            return sum(1 for line in f if len(line.strip().split("|", 2)) == 3)
    except (OSError, MissingPipelineCall):
        return 0


def in_data_roots(path: str) -> bool:
    """True under the product roots; the log and ref roots hold no figures."""
    return _under(path, data_roots())


_disk_cache: Dict[str, Any] = {"at": 0.0, "value": []}
_disk_lock = threading.Lock()
DISK_CACHE_TTL = 60.0


def read_monitored_disks(ttl: float = DISK_CACHE_TTL) -> List[Dict[str, Any]]:
    """Disk usage for every mount in MONITORED_DISKS.

    These are NFS mounts, so the result is cached: statvfs on an unreachable
    server blocks, and the dashboard polls this on a timer.
    """
    now = time.monotonic()
    with _disk_lock:
        if now - _disk_cache["at"] < ttl and _disk_cache["value"]:
            return _disk_cache["value"]

    partitions = []
    for disk in MONITORED_DISKS:
        try:
            usage = shutil.disk_usage(disk["path"])
        except OSError:
            continue  # mount is down or not present on this host
        partitions.append({
            "name": disk["name"],
            "path": disk["path"],
            "total": usage.total,
            "used": usage.used,
            "free": usage.free,
            "usable": usage.used + usage.free,
            "percent": round(usage.used / (usage.used + usage.free) * 100, 1) if usage.used + usage.free else 0.0,
        })

    with _disk_lock:
        _disk_cache["at"] = now
        _disk_cache["value"] = partitions
    return partitions


def get_figure_filters(request):
    """gain, n_binning, target and dtype of a masterframe sub-button; "undefined" or empty is None."""
    def arg(name):
        value = request.args.get(name)
        return None if value in (None, "", "undefined") else value

    return arg("gain"), arg("n_binning"), arg("target"), arg("dtype")


def config_figures(config: str) -> Tuple[List[str], Optional[str], Optional[str]]:
    """(jpgs, reason, figure_dir) of a config yml: PathHandler's figure directory and its sub-directories one level down."""
    PathHandler = path_handler("product_roots")
    try:
        ph = PathHandler(config)
        figure_dir = ph._figure_dir[0]
        canonical = ph._resolved_files[0]
    except ValueError as e:
        return [], str(e), None
    if canonical != config or not in_data_roots(os.path.realpath(figure_dir)):
        return [], OUTSIDE, None
    if not os.path.isdir(figure_dir):
        return [], "the figure directory does not exist yet", figure_dir
    pattern = glob.escape(figure_dir)
    images = glob.glob(pattern + "/*/*.jpg") + glob.glob(pattern + "/*.jpg")
    if not images:
        return [], "the figure directory holds no jpg", figure_dir
    return images, None, figure_dir


def image_config(config: Optional[str], name: Optional[str]) -> Optional[str]:
    """Yml a status row's image button asks with: ``config``, or the existing yml PathHandler places for ``name`` when it refuses ``config``."""
    if not config or not name:
        return config
    try:
        PathHandler = path_handler("product_roots")
        try:
            if PathHandler(config)._resolved_files[0] == config:
                return config
        except ValueError:
            pass
        named = PathHandler(f"{name}.yml")._resolved_files[0]
        return named if os.path.isfile(named) else config
    except (MissingPipelineCall, ValueError, TypeError):
        return config


@dataclass(frozen=True)
class ProcStatus:
    pid: int
    state: str | None      # e.g. "S (sleeping)"
    threads: int | None
    vmrss_kb: int | None   # RSS in kB

def read_proc_status(pid: int) -> ProcStatus | None:
    """
    Returns ProcStatus if /proc/<pid>/status exists, else None (process ended).
    """
    p = Path(f"/proc/{pid}/status")
    if not p.exists():
        return None

    state = None
    threads = None
    vmrss_kb = None

    try:
        with p.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.startswith("State:"):
                    # "State:\tS (sleeping)"
                    state = line.split(":", 1)[1].strip()
                elif line.startswith("Threads:"):
                    threads = int(line.split(":", 1)[1].strip())
                elif line.startswith("VmRSS:"):
                    # "VmRSS:\t  824312 kB"
                    parts = line.split()
                    # parts like ["VmRSS:", "824312", "kB"]
                    if len(parts) >= 2:
                        vmrss_kb = int(parts[1])
    except FileNotFoundError:
        # Race: process may exit between exists() and open()
        return None
    except PermissionError:
        # Usually not an issue for same-user processes, but be safe
        return ProcStatus(pid=pid, state=None, threads=None, vmrss_kb=None)

    return ProcStatus(pid=pid, state=state, threads=threads, vmrss_kb=vmrss_kb)




def group_image_qa_with_stats(
    data: List[Dict[str, Any]],
    param: str,
    filter_by=["nightdate", "unit", "filter"],
) -> Dict[tuple, Dict[str, Any]]:

    # Group by nightdate, unit, and filter
    grouped = defaultdict(list)

    for item in data:
        key = [item[filt] for filt in filter_by]
        grouped[tuple(key)].append(item)

    # Convert to regular dict and sort by nightdate.
    #
    # nightdate arrives as either a date or a string depending on the query, and
    # may be None. Comparing those directly raises
    # "'<' not supported between instances of 'str' and 'datetime.date'" as soon
    # as a null nightdate is mixed with real ones, which /api/plot then swallows
    # into a 500. Sort on a normalised string instead, with missing values first.
    def _sort_key(item):
        nightdate = item[0][0]
        if nightdate is None or nightdate == "":
            return ""
        if isinstance(nightdate, (datetime.date, datetime.datetime)):
            return nightdate.isoformat()
        return str(nightdate)

    grouped_dict = dict(sorted(grouped.items(), key=_sort_key))

    # Calculate statistics for each group
    result = []
    for key, items in grouped_dict.items():
        # Extract stat_field values, filtering out None
        stat_values = [item[param] for item in items if item.get(param) is not None]

        if stat_values:
            stat_array = np.array(stat_values)
            stats = {
                "min": float(np.min(stat_array)),
                "q1": float(np.percentile(stat_array, 25)),
                "median": float(np.median(stat_array)),
                "q3": float(np.percentile(stat_array, 75)),
                "max": float(np.max(stat_array)),
            }

        else:
            stats = {
                "min": None,
                "q1": None,
                "median": None,
                "q3": None,
                "max": None,
            }
        for k, v in zip(filter_by, key):
            stats[k] = v
        result.append(stats)

    return result