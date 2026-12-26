"""Host / service telemetry: disks, systemd unit state and log tails."""

import glob
import os
import re
import subprocess
import time

from flask import Blueprint, current_app, jsonify, request

from .. import metrics_history
from ..utils import path_handler, read_monitored_disks, resolve_existing_path

bp = Blueprint('system', __name__)


@bp.route('/api/status', methods=['GET'])
def get_status():
    """System status from the host monitor, with the data mounts merged in.

    /opt/system-monitor only tracks the lyman mounts; balmer (where processed
    data now lives) is measured here so the dashboard shows all of them.
    """
    status = metrics_history.read_status_file()

    # Append this snapshot to the history the /api/status-history charts read.
    # Deliberately after the read and before the merge: the merged disk numbers
    # are not recorded (see metrics_history for why storage is excluded), and a
    # failure here must not cost the caller their status. `offer` swallows its
    # own errors and no-ops if this slot is already written.
    metrics_history.offer(status)

    monitored = read_monitored_disks()
    if monitored:
        disk = status.get('disk') or {}
        by_name = {p.get('name'): p for p in disk.get('partitions', []) if isinstance(p, dict)}
        # One definition for every bar: the numbers measured here win over the monitor's.
        merged = []
        for part in monitored:
            existing = by_name.get(part['name'])
            merged.append({**(existing or {}), **part})
        disk['partitions'] = merged
        status['disk'] = disk

    return jsonify(status)


#: Ranges the dashboard offers, and the widest one anybody may ask for. Bounded
#: so a hand-typed `hours=100000` cannot ask SQLite to bucket the whole table.
MAX_HISTORY_HOURS = 24 * 90
MAX_HISTORY_POINTS = 2000


@bp.route('/api/status-history', methods=['GET'])
def get_status_history():
    """Time history of the host metrics, bucketed for plotting.

    Query parameters:
      - ``hours``  how far back to look (default 6, max 90 days)
      - ``points`` how many buckets to return (default 300, max 2000)

    Each point is ``[timestamp_ms, mean, peak]``. Buckets with no samples are
    omitted rather than zero-filled, so a gap in the chart means the host
    monitor was not reporting -- not that the machine was idle.

    Storage is not included: see :mod:`app.metrics_history`.
    """
    try:
        hours = float(request.args.get('hours', 6))
        points = int(request.args.get('points', 300))
    except (TypeError, ValueError):
        return jsonify({'error': 'hours and points must be numbers'}), 400

    if not 0 < hours <= MAX_HISTORY_HOURS:
        return jsonify({'error': f'hours must be between 0 and {MAX_HISTORY_HOURS}'}), 400
    points = max(10, min(MAX_HISTORY_POINTS, points))

    now = time.time()
    try:
        payload = metrics_history.history(now - hours * 3600, now, points=points)
    except Exception:
        current_app.logger.exception("get_status_history")
        return jsonify({'error': 'Internal error'}), 500

    payload['hours'] = hours
    return jsonify(payload)


@bp.route('/api/filter-definitions', methods=['GET'])
def get_filter_definitions():
    """Imaging filter names from pipeline.const.observation (single source of truth for UI)."""
    try:
        from pipeline.const.observation import ALL_FILTERS, BROAD_FILTERS

        broad = list(BROAD_FILTERS)
        all_f = list(ALL_FILTERS)
        narrow = all_f[: -len(broad)] if len(broad) > 0 else all_f
        return jsonify(
            {
                "all_filters": all_f,
                "broad_filters": broad,
                "narrow_and_wide": narrow,
            }
        )
    except Exception:
        current_app.logger.exception("get_filter_definitions")
        return jsonify({"error": "Internal error"}), 500


_service_status_cache = {"at": 0.0, "value": None}


@bp.route('/api/service-status')
def get_service_status():
    """
    Returns the raw status string (e.g. "active", "inactive", "failed", etc.).

    Result is cached briefly so a page full of clients does not fork a
    systemctl process on every poll.
    """
    now = time.monotonic()
    if _service_status_cache["value"] is not None and now - _service_status_cache["at"] < 5.0:
        return _service_status_cache["value"]

    status = _probe_service_status()
    _service_status_cache["at"] = now
    _service_status_cache["value"] = status
    return status


def _probe_service_status():
    try:
        out = subprocess.check_output(
            ["systemctl", "is-active", 'pipeline-trigger.service'],
            text=True,
            timeout=5,
        ).strip()
        return out
    except subprocess.CalledProcessError as e:
        # Handle different exit codes
        if e.returncode == 3:
            return "inactive"  # Service is not running
        elif e.returncode == 4:
            return "failed"    # Service failed to start
        else:
            return f"unknown ({e.returncode})"
    except FileNotFoundError:
        return "systemctl_not_found"
    except Exception as e:
        return f"error: {str(e)}"


LOG_TAIL_BYTES = 1024 * 1024


def _read_tail(file):
    """Last LOG_TAIL_BYTES of a binary file, from the first whole line."""
    size = os.fstat(file.fileno()).st_size
    if size > LOG_TAIL_BYTES:
        file.seek(size - LOG_TAIL_BYTES)
        file.readline()
    return file.read().decode('utf-8', errors='replace')


@bp.route('/api/service-log')
def get_service_log():
    try:
        from pipeline.const import PIPELINE_TRIGGER_LOG_FILE as log_file

        with open(log_file, 'rb') as file:
            lines = _read_tail(file).splitlines(keepends=True)
            # Get only the last 1000 lines
            content = ''.join(lines[-1000:]) if len(lines) > 1000 else ''.join(lines)

        return jsonify({'type': 'log', 'content': content})  # Return log as plain text

    except Exception:
        current_app.logger.exception("get_service_log")
        return jsonify({'error': 'Internal error'}), 500


@bp.route('/api/pipeline-log')
def get_pipeline_log():
    from pipeline.const import PIPELINE_LOG_DIR

    glob_pattern = os.path.join(glob.escape(PIPELINE_LOG_DIR), '*_monitor_*')
    # The directory is world-writable: drop links that leave it.
    log_files = [p for p in (resolve_existing_path(f, [PIPELINE_LOG_DIR]) for f in glob.glob(glob_pattern)) if p]

    if not log_files:
        return jsonify({'log_data': []})

    # Filter out debug logs, only keep base logs
    base_logs = [f for f in log_files if '_debug' not in f]

    if not base_logs:
        return jsonify({'log_data': []})

    # Get the latest file by modification time
    latest_file = max(base_logs, key=os.path.getmtime)

    try:
        # O_NOFOLLOW: a symlink swapped in after the check above is refused, not followed.
        with os.fdopen(os.open(latest_file, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as file:
            content = _read_tail(file)

        return jsonify({'type': 'log', 'content': content})  # Return log as plain text

    except Exception:
        current_app.logger.exception("get_pipeline_log")
        return jsonify({'error': 'Internal error'}), 500


@bp.route('/api/inst-log', methods=['GET'])
def get_instrum_event():
    """Get changelog events from InstrumEvent directory

    Optional parameter:
    - unit: Unit number (e.g., '1', '2', etc.). If not provided, returns all units.

    Returns JSON with events containing: unit, date, parts, comment
    """
    unit = request.args.get('unit')

    def parse_changelog_file(file_path, unit_num):
        """Parse a changelog file and return list of events with unit info"""
        events = []
        try:
            with open(file_path, 'r') as f:
                lines = f.readlines()
                if len(lines) > 0:
                    # Skip header line (first line: "date\tparts\tcomment")
                    for line in lines[1:]:
                        line = line.strip()
                        if not line:
                            continue
                        parts = line.split('\t')
                        if len(parts) >= 3:
                            events.append({
                                'unit': unit_num,
                                'date': parts[0],
                                'parts': parts[1],
                                'comment': parts[2]
                            })
                        elif len(parts) == 2:
                            events.append({
                                'unit': unit_num,
                                'date': parts[0],
                                'parts': parts[1],
                                'comment': ''
                            })
        except Exception as e:
            print(f"Error parsing file {file_path}: {e}")

        return events

    try:
        handler = path_handler()()
        instrum_event_dir = handler.changelog_dir
        all_events = []

        if unit:
            # Return only specified unit
            file_path = handler.get_changelog(unit)

            if not os.path.exists(file_path):
                return jsonify({'error': f'Changelog for unit {unit} not found'}), 404

            events = parse_changelog_file(file_path, unit)
            all_events.extend(events)
        else:
            # Return all units
            changelog_files = glob.glob(os.path.join(instrum_event_dir, 'changelog_unit*.txt'))

            for file_path in sorted(changelog_files):
                # Extract unit number from filename (e.g., "changelog_unit1.txt" -> "1")
                filename = os.path.basename(file_path)
                # Match pattern: changelog_unit(\d+).txt
                match = re.match(r'changelog_unit(\d+)\.txt', filename)
                if match:
                    unit_num = match.group(1)
                    events = parse_changelog_file(file_path, unit_num)
                    all_events.extend(events)

        return jsonify({
            'success': True,
            'events': all_events
        })

    except Exception:
        current_app.logger.exception("get_instrum_event")
        return jsonify({'error': 'Internal error'}), 500
