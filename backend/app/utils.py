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
from .const import DATA_DIR, DATA_ROOTS, MASTERFRAME_ROOTS, ALLOWED_READ_ROOTS, MONITORED_DISKS

from collections import defaultdict
import datetime
import numpy as np
from typing import List, Dict, Any, Optional


def _norm_root(root: str) -> str:
    """Absolute, symlink-free root with exactly one trailing separator."""
    return os.path.realpath(root) + os.sep


def resolve_allowed_path(candidate: str) -> Optional[str]:
    """Resolve ``candidate`` to a real path inside one of ALLOWED_READ_ROOTS.

    ``candidate`` may be absolute, or relative to any of the data roots. Returns
    the resolved absolute path, or None when it escapes the allowlist (which is
    what stops ``../../etc/passwd`` style query parameters).
    """
    if not candidate:
        return None

    roots = [_norm_root(r) for r in ALLOWED_READ_ROOTS]

    if os.path.isabs(candidate):
        # An absolute path is taken at face value; it either lands inside an
        # allowed root or it is rejected. Never silently re-anchor it.
        candidates = [candidate]
    else:
        candidates = [
            os.path.join(root, candidate)
            for root in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS)
        ]

    for path in candidates:
        real = os.path.realpath(path)
        if any(real == root.rstrip(os.sep) or real.startswith(root) for root in roots):
            return real
    return None


def resolve_existing_path(candidate: str) -> Optional[str]:
    """Like resolve_allowed_path but also requires the file to exist."""
    if not candidate:
        return None

    roots = [_norm_root(r) for r in ALLOWED_READ_ROOTS]

    if os.path.isabs(candidate):
        # An absolute path is taken at face value; it either lands inside an
        # allowed root or it is rejected. Never silently re-anchor it.
        candidates = [candidate]
    else:
        candidates = [
            os.path.join(root, candidate)
            for root in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS)
        ]

    for path in candidates:
        real = os.path.realpath(path)
        if not os.path.isfile(real):
            continue
        if any(real.startswith(root) for root in roots):
            return real
    return None


def resolve_comments_file(candidate: str) -> Optional[str]:
    """Comments file of an existing config: <config>.txt beside <config>.yml under a data root."""
    resolved = resolve_allowed_path(candidate)
    if resolved is None or not resolved.endswith(".txt"):
        return None
    data_roots = tuple(_norm_root(r) for r in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS))
    if not resolved.startswith(data_roots):
        return None
    if not os.path.isfile(resolved[:-len(".txt")] + ".yml"):
        return None
    return resolved


def in_data_roots(path: str) -> bool:
    """True under DATA_ROOTS/MASTERFRAME_ROOTS; the log and ref roots hold no figures."""
    return path.startswith(tuple(_norm_root(r) for r in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS)))


def strip_data_root(path: str) -> str:
    """Drop whichever data root ``path`` sits under, leaving a relative path."""
    for root in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS):
        root = root if root.endswith(os.sep) else root + os.sep
        if path.startswith(root):
            return path[len(root):]
    return path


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
            "percent": round(usage.used / usage.total * 100, 1) if usage.total else 0.0,
        })

    with _disk_lock:
        _disk_cache["at"] = now
        _disk_cache["value"] = partitions
    return partitions


def get_request_params(request):
    """Extract parameters from request - replaces param_set from monitor.py"""
    nightdate = request.args.get("nightdate")
    
    masterframe = request.args.get("masterframe")
    if isinstance(masterframe, str):
        masterframe = masterframe.lower() == 'true'
    elif not isinstance(masterframe, bool):
        masterframe = False

    gain = request.args.get("gain")
    if gain == "undefined" or gain is None:
        gain = None
    n_binning = request.args.get("n_binning")
    if n_binning == "undefined" or n_binning is None:
        n_binning = None
    target = request.args.get("target")
    if target == "undefined" or target == "" or target is None:
        target = None
    dtype = request.args.get("dtype")
    if dtype == "undefined" or dtype == "" or dtype is None:
        dtype = None
        
    if masterframe:
        unit = request.args.get("unit")
        return nightdate, unit, None, None, gain, n_binning, masterframe, target, dtype
    else:
        obj = request.args.get("obj")
        if obj == "undefined":
            obj = None
        filt = request.args.get("filt")
        if filt == "undefined":
            filt = None
        return nightdate, None, obj, filt, gain, n_binning, masterframe, target, dtype


def _glob_figures(images_path):
    import glob

    if not os.path.isdir(images_path):
        return []
    return glob.glob(images_path + "/*/*.jpg") + glob.glob(images_path + "/*.jpg")


def link_to_images(nightdate=None, obj=None, unit=None, filt=None, masterframe=False, config=None):
    if config:
        resolved = resolve_allowed_path(os.path.dirname(config))
        if resolved is None:
            return []
        figures = os.path.join(resolved, "figures")
        if not in_data_roots(os.path.realpath(figures)):
            return []
        return _glob_figures(figures)

    if not nightdate:
        return []

    # A night can live on either storage server, so try each root in turn.
    roots = MASTERFRAME_ROOTS if masterframe else DATA_ROOTS
    data_roots = tuple(_norm_root(r) for r in list(DATA_ROOTS) + list(MASTERFRAME_ROOTS))
    for root in roots:
        base_folder = os.path.join(root, nightdate)
        if masterframe:
            if unit:
                base_folder = os.path.join(base_folder, unit)
        elif obj and filt:
            base_folder = os.path.join(base_folder, obj, filt)

        # The parts are request values: an absolute or ../ part must not leave the data roots.
        figures = os.path.join(base_folder, "figures")
        if not os.path.realpath(figures).startswith(data_roots):
            continue
        images = _glob_figures(figures)
        if images:
            return images
    return []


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