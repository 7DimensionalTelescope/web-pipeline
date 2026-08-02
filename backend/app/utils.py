"""
Utility functions for the web pipeline backend.
Contains helper functions that were previously in monitor.py or routes.py.
"""

from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
import os
from .const import DATA_DIR

from collections import defaultdict
import datetime
import numpy as np
from typing import List, Dict, Any, Optional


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


def link_to_images(nightdate=None, obj=None, unit=None, filt=None, masterframe=False, config=None):
    import glob
    from .const import MASTERFRAME_DIR, DATA_DIR
    from pathlib import Path

    if config:
        path = os.path.dirname(config)
        image_path = os.path.join(path, "figures")
        if os.path.exists(image_path):
            images = glob.glob(image_path + "/*/*.jpg")
            images += glob.glob(image_path + "/*.jpg")
        else:
            base_folder = Path(MASTERFRAME_DIR)
            
            images = []
        return images

    
    if masterframe:
        base_folder = Path(MASTERFRAME_DIR)
    else:
        base_folder = Path(DATA_DIR)

    

    base_folder = os.path.join(base_folder, nightdate)

    if masterframe:
        if unit:
            base_folder = os.path.join(base_folder, unit)
    else:
        if obj and filt:
            base_folder = os.path.join(base_folder, obj, filt)

    images_path = os.path.join(base_folder, "figures")
    if os.path.exists(images_path):
        images = glob.glob(images_path + "/*/*.jpg")
        images += glob.glob(images_path + "/*.jpg")

    else:
        images = []
    return images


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

    # Convert to regular dict and sort by nightdate
    grouped_dict = dict(sorted(grouped.items(), key=lambda x: x[0][0] if x[0][0] else datetime.date.min))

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