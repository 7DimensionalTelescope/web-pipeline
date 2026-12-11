"""The processing queue: reading it, and the three mutating actions on it.

``rerun``/``stash``/``remove`` change what the observatory pipeline will do, so
they are POST-only and require a session established through
``/api/validate-password``. They previously accepted GET as well and had no
server-side check at all, which meant a bare URL in a browser tab (or a
crawler, or a prefetch) could drop a queue entry.

``GET /api/scheduler`` used to return the entire table. Measured against the
live database on 2026-08-02 that is 162,034 rows / 51.5 MB of JSON, which the
dashboard re-fetched every 20 seconds from two different tabs. It is now
paginated in SQL (LIMIT/OFFSET) and ships aggregate counts in the envelope, so
a caller that only wants totals (the Overview tab) can ask for ``limit=0`` and
download no rows at all.
"""

import os
import sqlite3
import threading
import time
from datetime import datetime

from flask import Blueprint, current_app, jsonify, request

from pipeline.const import SCHEDULER_DB_PATH
from pipeline.services.scheduler import Scheduler

from ..auth import role_required
from ..utils import MissingPipelineCall, path_handler, read_proc_status

bp = Blueprint('scheduler', __name__)

# SCHEDULER_DB_PATH is module-level so tests can point the endpoint at a temporary database.

# Pagination contract. See get_scheduler_data.__doc__ for the full story.
DEFAULT_LIMIT = 500
MAX_LIMIT = 5000

# A pid recorded against a task that has already finished refers to a process
# that exited (or, worse, to a pid the kernel has since recycled), so reading
# /proc for it is both meaningless and a syscall per row.
TERMINAL_STATUSES = frozenset({'Completed', 'Failed', 'Rejected', 'Stashed'})

# Statuses each queue action may touch (pipeline/services/scheduler.py): rerun on a
# Processing row starts a second run and on a Pending one skips its parents; stash
# takes what Scheduler._stash_where takes; remove never drops a running task's row.
RERUN_STATUSES = ('Ready', 'Completed', 'Failed', 'Rejected', 'Paused', 'Stashed')
STASH_STATUSES = ('Ready', 'Pending', 'Failed')
REMOVE_STATUSES = ('Ready', 'Pending', 'Completed', 'Failed', 'Rejected', 'Paused', 'Stashed')

# Explicit column list rather than SELECT *: `kwargs` and `readiness` are read
# from disk and then thrown away, and `kwargs` averages 90 bytes per row.
_ROW_COLUMNS = (
    '"index"', 'config', 'config_type', 'input_type', 'priority',
    'status', 'dependent_idx', 'pid', 'process_start', 'process_end',
    'dispatch',
)


class _BadRequest(Exception):
    """A query parameter the caller has to fix; becomes a 400."""


def _parse_offset(raw):
    if raw is None or str(raw).strip() == '':
        return 0
    text = str(raw).strip()
    try:
        value = int(text)
    except (TypeError, ValueError):
        raise _BadRequest(f"'offset' must be an integer, got {raw!r}")
    if value < 0:
        raise _BadRequest(f"'offset' must be >= 0, got {value}")
    return value


# Ordering that puts what is running now on top. Ordering by `index` is useless
# for the queue view: the highest indices are freshly *Completed* jobs, while
# the running ones sit wherever the scheduler's cursor has reached. Measured on
# the live table, Processing spans index 395,171-506,764 while the newest 1,000
# rows all start above 511,250 - so a newest-first page contained none of the
# 21 running jobs.
#
# The ranking mirrors STATUS_RANK in frontend/src/components/statusColors.js;
# keep the two in step. Within a status, lowest index first = longest queued
# first, which is the order the scheduler will work through them.
_ACTIVE_ORDER_SQL = (
    "CASE LOWER(status)"
    " WHEN 'processing' THEN 0"
    " WHEN 'ready'      THEN 1"
    " WHEN 'pending'    THEN 2"
    " WHEN 'completed'  THEN 3"
    " WHEN 'failed'     THEN 4"
    " WHEN 'stashed'    THEN 5"
    " WHEN 'rejected'   THEN 6"
    " ELSE 7 END, \"index\" ASC"
)


def _parse_order(raw):
    """How to order the page.

    - ``active`` (default): running jobs first, then the rest by status
      priority. This is what the queue UI wants.
    - ``asc`` / ``desc``: by ``index``, for callers paging the raw table.

    Returns a literal SQL fragment chosen here, never caller-controlled text.
    """
    if raw is None or raw == '':
        return _ACTIVE_ORDER_SQL
    value = str(raw).strip().lower()
    if value == 'active':
        return _ACTIVE_ORDER_SQL
    if value == 'asc':
        return '"index" ASC'
    if value == 'desc':
        return '"index" DESC'
    raise _BadRequest(f"'order' must be 'active', 'asc' or 'desc', got {raw!r}")


def _parse_limit(raw):
    """Return the SQL LIMIT to use.

    ``0`` means "no rows, counts only".
    """
    if raw is None or str(raw).strip() == '':
        return DEFAULT_LIMIT
    text = str(raw).strip()
    try:
        value = int(text)
    except (TypeError, ValueError):
        raise _BadRequest(
            f"'limit' must be an integer, got {raw!r}"
        )
    if value < 0:
        raise _BadRequest(f"'limit' must be >= 0, got {value}")
    if value > MAX_LIMIT:
        raise _BadRequest(
            f"'limit' must be <= {MAX_LIMIT}, got {value}"
        )
    return value


def _parse_is_ready(raw):
    if raw is None or str(raw).strip() == '':
        return None
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        raise _BadRequest(f"'is_ready' must be 0 or 1, got {raw!r}")


MAX_FILTER_VALUES = 50


def _parse_list(raw, name):
    """A repeatable / comma-separated filter value.

    The UI filters are checkbox groups, so a single exact match could not
    express them: selecting Failed *and* Stashed was impossible, and any status
    the client did not ask for was simply unreachable. Accepts both
    ``?status=a&status=b`` and ``?status=a,b``.

    An absent parameter returns ``None`` ("no constraint"); a parameter that is
    present but empty returns ``[]`` ("match nothing"). The distinction matters
    because the UI groups are checkboxes: unticking every box asks to see no
    rows, which is not the same as not filtering at all. Collapsing the two
    made an empty selection show the entire table - the exact opposite.
    """
    chunks = request.args.getlist(name) if raw is None else [raw]
    if not chunks:
        return None
    values = []
    for chunk in chunks:
        values.extend(v.strip() for v in str(chunk).split(',') if v.strip())
    if len(values) > MAX_FILTER_VALUES:
        raise _BadRequest(
            f"too many '{name}' values ({len(values)}); maximum {MAX_FILTER_VALUES}"
        )
    return values


def _in_clause(column, values):
    """SQL for ``column IN values``, handling the empty selection."""
    if not values:
        return ' AND 1 = 0', []  # present but empty: match nothing
    placeholders = ','.join('?' * len(values))
    return f' AND LOWER({column}) IN ({placeholders})', [v.lower() for v in values]


# Empty / NULL ``dispatch`` means the local host. The UI and the filter query
# param both use this sentinel so a checkbox can select those rows.
LOCAL_HOST = 'proton'

# SQL expression that turns empty dispatch into the LOCAL_HOST label used by
# counts and the Host filter checkboxes.
_HOST_SQL = (
    "CASE WHEN dispatch IS NULL OR dispatch = '' THEN '"
    + LOCAL_HOST
    + "' ELSE dispatch END"
)


def _dispatch_clause(values):
    """Filter on worker host. ``proton`` matches empty/NULL dispatch and literal proton."""
    if not values:
        return ' AND 1 = 0', []
    lowered = [v.lower() for v in values]
    placeholders = ','.join('?' * len(lowered))
    parts = [f'LOWER(dispatch) IN ({placeholders})']
    if LOCAL_HOST in lowered:
        parts.append("(dispatch IS NULL OR dispatch = '')")
    return ' AND (' + ' OR '.join(parts) + ')', lowered


def _build_filters():
    """Return (where_sql, params) shared by the page query and the counts."""
    where = ''
    params = []

    # Matched case-insensitively: the UI normalises status keys to lower case
    # while the table stores them capitalised ("Processing").
    statuses = _parse_list(None, 'status')
    if statuses is not None:
        sql, args = _in_clause('status', statuses)
        where += sql
        params.extend(args)

    config_types = _parse_list(None, 'config_type')
    if config_types is not None:
        sql, args = _in_clause('config_type', config_types)
        where += sql
        params.extend(args)

    # The "Run" checkbox group. This was not filterable server-side at all, so
    # the client could only narrow it within whatever page it happened to hold.
    input_types = _parse_list(None, 'input_type')
    if input_types is not None:
        sql, args = _in_clause('input_type', input_types)
        where += sql
        params.extend(args)

    # Host checkbox group (``dispatch`` column; empty = local / proton).
    hosts = _parse_list(None, 'dispatch')
    if hosts is not None:
        sql, args = _dispatch_clause(hosts)
        where += sql
        params.extend(args)

    # Config-name search. Client-side it could only ever match the current
    # page, which made it look broken on a table this size.
    search = (request.args.get('search') or '').strip()
    if search:
        where += " AND config LIKE ? ESCAPE '\\'"
        escaped = search.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        params.append(f'%{escaped}%')

    is_ready_filter = _parse_is_ready(request.args.get('is_ready'))
    if is_ready_filter is not None:
        where += ' AND is_ready = ?'
        params.append(is_ready_filter)

    return where, params


def _duration(process_start, process_end):
    """Seconds between start and end, or None if either is missing/unparseable.

    Unchanged in meaning from the original: a row is only given a duration once
    it has both timestamps. NULL and malformed timestamps used to raise and be
    turned into a 500 for the whole request; they now just leave duration None.
    """
    if not process_end or not process_start:
        return None
    try:
        return (
            datetime.fromisoformat(process_end)
            - datetime.fromisoformat(process_start)
        ).total_seconds()
    except (TypeError, ValueError):
        return None


def _aggregate_counts(cur, where, params):
    """Per-status / per-input_type / per-config_type / per-host totals.

    Grouping on all four at once keeps this to a single pass; the distinct
    combinations number in the low tens, so the regrouping below is free. The
    filters are the same ones applied to the page, so with ``?status=Ready``
    the ``counts`` map contains only that key. Empty ``dispatch`` is reported
    as ``proton`` so the Host filter can tick it.
    """
    cur.execute(
        'SELECT status, input_type, config_type, ' + _HOST_SQL + ' AS host, '
        'COUNT(*) AS n '
        'FROM scheduler WHERE 1=1' + where +
        ' GROUP BY status, input_type, config_type, host',
        params,
    )

    by_status = {}
    by_input_type = {}
    by_config_type = {}
    by_dispatch = {}
    total = 0
    for row in cur.fetchall():
        n = row['n']
        total += n
        by_status[row['status']] = by_status.get(row['status'], 0) + n
        by_input_type[row['input_type']] = by_input_type.get(row['input_type'], 0) + n
        by_config_type[row['config_type']] = by_config_type.get(row['config_type'], 0) + n
        by_dispatch[row['host']] = by_dispatch.get(row['host'], 0) + n

    return total, by_status, by_input_type, by_config_type, by_dispatch


# Keyed by database path, not a single global slot. Production only ever has
# one scheduler.db so an unkeyed cache looked harmless, but it meant the counts
# were attributed to whichever database happened to populate it first - which
# is wrong the moment there is more than one (tests, a copied database, a
# future second instance) and is silently wrong rather than loudly so.
_all_counts_cache = {}  # db_path -> {"at": float, "value": dict}
_all_counts_lock = threading.Lock()
ALL_COUNTS_TTL = 10.0


def clear_counts_cache():
    """Drop memoised whole-table counts (used by tests between databases)."""
    with _all_counts_lock:
        _all_counts_cache.clear()


def _unfiltered_counts(cur):
    """Whole-table status counts, ignoring the row filters.

    The filter checkboxes need to show how many Failed rows exist *before* you
    tick Failed; using the filtered counts there would collapse every other
    option to zero the moment you selected one. Cached briefly because it is a
    full scan and the totals move slowly.
    """
    now = time.monotonic()
    db_path = SCHEDULER_DB_PATH
    with _all_counts_lock:
        entry = _all_counts_cache.get(db_path)
        if entry is not None and now - entry["at"] < ALL_COUNTS_TTL:
            return entry["value"]

    cur.execute(
        'SELECT status, input_type, config_type, ' + _HOST_SQL + ' AS host, '
        'COUNT(*) AS n '
        'FROM scheduler GROUP BY status, input_type, config_type, host'
    )
    by_status, by_input_type, by_config_type, by_dispatch = {}, {}, {}, {}
    total = 0
    for row in cur.fetchall():
        n = row['n']
        total += n
        by_status[row['status']] = by_status.get(row['status'], 0) + n
        by_input_type[row['input_type']] = by_input_type.get(row['input_type'], 0) + n
        by_config_type[row['config_type']] = by_config_type.get(row['config_type'], 0) + n
        by_dispatch[row['host']] = by_dispatch.get(row['host'], 0) + n

    value = {
        'total': total,
        'status': by_status,
        'input_type': by_input_type,
        'config_type': by_config_type,
        'dispatch': by_dispatch,
    }
    with _all_counts_lock:
        _all_counts_cache[db_path] = {"at": now, "value": value}
    return value


def _connect(mode):
    """Queue database in sqlite open mode 'ro' or 'rw'; never creates the file."""
    # Writers wait for the daemon's lock as long as the pipeline's Scheduler does (DB_BUSY_TIMEOUT).
    return sqlite3.connect(f"file:{SCHEDULER_DB_PATH}?mode={mode}", uri=True, timeout=30 if mode == 'rw' else 5)


def _refusal(conn, index, verb):
    """404 for a missing row, else 409 naming the status that forbids the action."""
    row = conn.execute('SELECT status FROM scheduler WHERE "index" = ?', (index,)).fetchone()
    if row is None:
        return jsonify({'success': False, 'error': f'Task {index} not found'}), 404
    return jsonify({
        'success': False,
        'error': f'Cannot {verb} task {index}: its status is {row[0]}',
    }), 409


def _waits_for(cur, children):
    """Index, name and status of the rows each of ``children`` waits for: those whose dependent_idx lists it."""
    if not children:
        return {}
    try:
        cur.execute(
            'SELECT p."index", p.config, p.status, j.value AS child FROM scheduler p, json_each(p.dependent_idx) j '
            "WHERE p.dependent_idx IS NOT NULL AND p.dependent_idx != '[]' AND j.value IN ("
            + ','.join('?' * len(children)) + ') ORDER BY p."index"',
            children,
        )
    except sqlite3.Error:
        # One malformed dependent_idx anywhere fails json_each; the page still lists its rows.
        current_app.logger.exception("_waits_for")
        return {}
    parents = {}
    for row in cur.fetchall():
        parents.setdefault(row['child'], []).append({
            'index': row['index'],
            'name': os.path.splitext(os.path.basename(row['config'] or ''))[0],
            'status': row['status'],
        })
    return parents


def _status_in(statuses):
    return 'status IN (' + ','.join('?' * len(statuses)) + ')'


@bp.route('/api/scheduler', methods=['GET'])
def get_scheduler_data():
    """Get a page of the scheduler queue from pipeline.const.SCHEDULER_DB_PATH.

    Query parameters (all optional):

    - ``status``      exact match on the status column ('Ready', 'Processing', ...)
    - ``config_type`` exact match on config_type ('science', ...)
    - ``input_type``  exact match on input_type ('Daily', ...)
    - ``dispatch``    worker host; empty DB values are selected as ``proton``
    - ``is_ready``    0 or 1
    - ``limit``       rows to return. Default 500, maximum 5000.
                      ``limit=0``   -> no rows at all, aggregates only.
    - ``offset``      rows to skip, default 0. Requires nothing else; paging is
                      stable because the ORDER BY is on the unique ``index``
                      primary key.

    Response envelope::

        {
          "success": true,
          "data": [ ...rows... ],      # unchanged per-row shape
          "count": 500,                # rows in *this* response (unchanged)
          "total": 162034,             # rows matching the filters
          "limit": 500,
          "offset": 0,
          "has_more": true,
          "counts": {"Ready": 109510, ...},        # GROUP BY status
          "counts_by_input_type": {"Daily": ...},
          "counts_by_config_type": {"science": ...}
        }

    Bad ``limit``/``offset``/``is_ready`` values are a 400 with an ``error``
    string, never a silently clamped page.
    """
    try:
        limit = _parse_limit(request.args.get('limit'))
        offset = _parse_offset(request.args.get('offset'))
        order = _parse_order(request.args.get('order'))
        where, params = _build_filters()
    except _BadRequest as e:
        return jsonify({'success': False, 'error': str(e)}), 400

    conn = None
    try:
        conn = _connect('ro')
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()

        total, by_status, by_input_type, by_config_type, by_dispatch = (
            _aggregate_counts(cur, where, params)
        )
        all_counts = _unfiltered_counts(cur)

        # LIMIT/OFFSET go into SQL: fetching everything and slicing in Python
        # would keep both the database and the memory cost of the old
        # behaviour, which is the whole point of this endpoint changing.
        rows = []
        if limit != 0:
            query = (
                'SELECT ' + ', '.join(_ROW_COLUMNS) +
                ' FROM scheduler WHERE 1=1' + where +
                ' ORDER BY ' + order
            )
            query += ' LIMIT ? OFFSET ?'
            cur.execute(query, list(params) + [limit, offset])
            rows = cur.fetchall()

        PathHandler = path_handler('log_file') if rows else None
        waits_for = _waits_for(cur, [row['index'] for row in rows if row['status'] == 'Pending'])

        # /proc is only read for the rows actually being returned, and only
        # for rows that could still have a live process. Results are memoised
        # per pid so a pid appearing on several rows costs one read.
        proc_cache = {}
        scheduler_data = []
        for row in rows:
            entry = {
                'index': row['index'],
                'config': row['config'],
                'config_type': row['config_type'],
                'input_type': row['input_type'],
                'priority': row['priority'],
                'status': row['status'],
                'dependent_idx': row['dependent_idx'],
                'pid': row['pid'],
                'process_start': row['process_start'],
                'process_end': row['process_end'],
                # Formerly ``external``; empty means the local host (proton).
                'dispatch': row['dispatch'] or '',
                'duration': _duration(row['process_start'], row['process_end']),
                'state': None,
                'threads': None,
                'vmrss_kb': None,
                'log_file': PathHandler.log_file(row['config']),
                'debug_log_file': PathHandler.debug_log_file(row['config']),
                'comments_file': PathHandler.comments_file(row['config']),
                'waits_for': waits_for.get(row['index'], []),
            }

            pid = row['pid']
            if pid and row['status'] not in TERMINAL_STATUSES:
                if pid in proc_cache:
                    st = proc_cache[pid]
                else:
                    st = read_proc_status(int(pid))
                    proc_cache[pid] = st
                if st is not None:
                    entry['state'] = st.state
                    entry['threads'] = st.threads
                    entry['vmrss_kb'] = st.vmrss_kb

            scheduler_data.append(entry)

        return jsonify({
            'success': True,
            'data': scheduler_data,
            'count': len(scheduler_data),
            'total': total,
            'limit': limit,
            'offset': offset,
            'has_more': offset + len(scheduler_data) < total,
            'counts': by_status,
            'counts_by_input_type': by_input_type,
            'counts_by_config_type': by_config_type,
            'counts_by_dispatch': by_dispatch,
            # Whole-table totals, ignoring the filters above, so the filter UI
            # can show what selecting an option would yield.
            'total_all': all_counts['total'],
            'counts_all': all_counts['status'],
            'counts_all_by_input_type': all_counts['input_type'],
            'counts_all_by_config_type': all_counts['config_type'],
            'counts_all_by_dispatch': all_counts['dispatch'],
        })

    except sqlite3.Error:
        current_app.logger.exception("get_scheduler_data")
        return jsonify({'error': 'Database error'}), 500
    except MissingPipelineCall as e:
        return jsonify({'success': False, 'error': str(e)}), 503
    except Exception:
        current_app.logger.exception("get_scheduler_data")
        return jsonify({'error': 'Internal error'}), 500
    finally:
        if conn is not None:
            conn.close()


@bp.route('/api/rerun', methods=["POST"])
@role_required('operator')
def rerun_pipeline():
    # The body of this endpoint was commented out, but it still answered with
    # "rerun completed successfully" so the UI reported success for a request
    # that did nothing. Reruns go through /api/rerun-task (scheduler) instead.
    return jsonify({
        "success": False,
        "error": "Direct rerun is not implemented; use the Queue tab to rerun a scheduled task.",
    }), 501


@bp.route('/api/rerun-task', methods=['POST'])
@role_required('operator')
def rerun_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')

    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    # Scheduler.rerun_task's UPDATE with the status guard in the same statement,
    # so the daemon cannot claim the row between a check and the write.
    conn = _connect('rw')
    try:
        cur = conn.execute(
            'UPDATE scheduler SET status = ?, readiness = ?, is_ready = ?, pid = 0, '
            'process_start = ?, process_end = ?, kwargs = ? '
            'WHERE "index" = ? AND ' + _status_in(RERUN_STATUSES),
            ('Ready', 100, 1, '', '', "['-overwrite']", index, *RERUN_STATUSES),
        )
        if cur.rowcount != 1:
            return _refusal(conn, index, 'rerun')
        conn.commit()
    finally:
        conn.close()
    return jsonify({'success': True})


@bp.route('/api/stash-task', methods=['POST'])
@role_required('operator')
def stash_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')
    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    conn = _connect('ro')
    try:
        row = conn.execute(
            'SELECT config FROM scheduler WHERE "index" = ? AND ' + _status_in(STASH_STATUSES),
            (index, *STASH_STATUSES),
        ).fetchone()
        if row is None:
            return _refusal(conn, index, 'stash')
    finally:
        conn.close()
    scheduler = Scheduler(use_system_queue=True)
    # stash_tasks re-checks the status in its own UPDATE and records stashed_from.
    val = scheduler.stash_tasks(configs=[row[0]])
    if not val:
        return jsonify({
            'success': False,
            'error': f'Cannot stash task {index}: its status changed; reload the queue',
        }), 409
    print(f"Stashed task {index}")
    return jsonify({'success': True})


@bp.route('/api/remove-task', methods=['POST'])
@role_required('operator')
def remove_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')
    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    conn = _connect('rw')
    try:
        cur = conn.execute(
            'DELETE FROM scheduler WHERE "index" = ? AND ' + _status_in(REMOVE_STATUSES),
            (index, *REMOVE_STATUSES),
        )
        if cur.rowcount != 1:
            return _refusal(conn, index, 'remove')
        conn.commit()
    finally:
        conn.close()
    return jsonify({'success': True})
