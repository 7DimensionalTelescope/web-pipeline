"""The Stale tab: the stored result of the pipeline's hourly stale sweep.

``pipeline/cli/stale_sweep`` writes ``stale_sweep.db`` (replaced whole at the
end of every sweep that worked), ``status.json`` and takes request files from
``request/``, all under ``pipeline.const.STALE_SWEEP_DIR``. These endpoints
only read the first two and only create files in the third. The snapshot is
opened read-only per request; the one cache (the summary) is keyed on the
file's inode and mtime, so a replaced file is never answered from memory.
"""

import json
import math
import os
import re
import sqlite3
import time
from datetime import datetime, timezone

from flask import Blueprint, Response, current_app, jsonify, request

import pipeline.const

from ..auth import role_required

bp = Blueprint('stale', __name__)

SNAPSHOT_NAME = 'stale_sweep.db'
STATUS_NAME = 'status.json'
REQUEST_DIR = 'request'

DEFAULT_LIMIT = 50
MAX_LIMIT = 500
MAX_TXT_LINES = 5000
TOP_SOURCES = 15
MAX_TREND_SWEEPS = 200
MAX_FILTER_VALUES = 100

# Filters on a column of stale_products: equality (comma list allowed), or a
# prefix match when the value ends in '*'.
EXACT_FILTERS = ('reason', 'image_type', 'unit', 'filter', 'config_type')
PREFIX_FILTERS = ('object', 'science_config')
FILTER_PARAMS = frozenset(
    EXACT_FILTERS + PREFIX_FILTERS + ('source', 'sources', 'nightdate_from', 'nightdate_to')
)
PAGE_PARAMS = frozenset({'limit', 'offset', 'sort', 'order'})
MAX_OFFSET = 2**63 - 1  # sqlite's INTEGER
CONFIG_COLUMNS = ('science_config', 'object', 'filter', 'nightdate', 'config_type', 'n')

_summary_cache = (None, None)  # ((path, inode, mtime_ns), summary)


class _BadRequest(Exception):
    """A query parameter the caller has to fix; becomes a 400."""


class _NoSnapshot(Exception):
    """No directory configured, or no snapshot written yet; becomes a 503."""


def _sweep_dir():
    path = getattr(pipeline.const, 'STALE_SWEEP_DIR', None)
    if path and os.path.isdir(path):
        return path
    return None


def _read_status(directory):
    try:
        with open(os.path.join(directory, STATUS_NAME)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _connect(path):
    conn = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def _open_snapshot():
    """(connection, stat) of the current snapshot, or _NoSnapshot."""
    directory = _sweep_dir()
    if directory is None:
        raise _NoSnapshot('The stale sweep is not configured on this server.')
    path = os.path.join(directory, SNAPSHOT_NAME)
    try:
        st = os.stat(path)
    except FileNotFoundError:
        raise _NoSnapshot('No stale sweep has finished yet.')
    return _connect(path), (path, st.st_ino, st.st_mtime_ns)


def _process_exists(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:  # alive, owned by another user
        pass
    return True


def _run_state(status):
    """The service's state, with 'interrupted' for a 'running' sweep whose process is gone."""
    state = (status or {}).get('state')
    pid = (status or {}).get('pid')
    if state == 'running' and isinstance(pid, int) and not _process_exists(pid):
        return 'interrupted'
    return state


def _request_pending(directory):
    try:
        return bool(os.listdir(os.path.join(directory, REQUEST_DIR)))
    except OSError:
        return False


def _seconds_since(iso):
    return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds()


def _retry_after(directory, status):
    """Seconds until the service would take a request; it measures from the snapshot's mtime."""
    min_interval = (status or {}).get('min_interval') or 0
    try:
        mtime = os.stat(os.path.join(directory, SNAPSHOT_NAME)).st_mtime
    except FileNotFoundError:
        return 0
    return max(0, math.ceil(min_interval - (time.time() - mtime)))


def _latest_sweep(cur):
    row = cur.execute('SELECT * FROM sweep ORDER BY id DESC LIMIT 1').fetchone()
    return dict(row) if row else None


def _plan(cur):
    last = {
        row['unit']: dict(row)
        for row in cur.execute(
            'SELECT p.*, s.started_at FROM plan_refresh p JOIN sweep s ON s.id = p.sweep_id '
            'ORDER BY p.sweep_id'
        )
    }
    units = []
    for row in cur.execute('SELECT unit, refreshed_at, stale FROM plan_unit ORDER BY unit'):
        refresh = last.get(row['unit'])
        if refresh is not None:
            refresh.pop('unit')
        units.append({
            'unit': row['unit'],
            'refreshed_at': row['refreshed_at'],
            'stale': bool(row['stale']),
            'last_refresh': refresh,
        })
    return {
        'units': units,
        'n_stale': sum(u['stale'] for u in units),
        'n_units': len(units),
    }


def _counts(cur, sweep_id):
    by_reason = {}
    by_type = []
    rows = cur.execute(
        'SELECT image_type, reason, n FROM stale_counts WHERE sweep_id = ? '
        'ORDER BY image_type, reason',
        [sweep_id],
    )
    for row in rows:
        by_reason[row['reason']] = by_reason.get(row['reason'], 0) + row['n']
        by_type.append(dict(row))
    return {'total': sum(by_reason.values()), 'by_reason': by_reason, 'by_type': by_type}


@bp.route('/api/stale/status', methods=['GET'])
@role_required('member')
def get_stale_status():
    """Is the stored picture current: the run state, the plans, the counts. Polled."""
    directory = _sweep_dir()
    body = {
        'configured': directory is not None,
        'state': None,
        'status': None,
        'run': None,
        'snapshot': None,
        'plan': None,
        'counts': None,
        'can_request': False,
        'retry_after': 0,
    }
    if directory is None:
        return jsonify(body)

    status = _read_status(directory)
    if status is not None:
        body.update(state=_run_state(status), status=status.get('status'), run=status)
    body['retry_after'] = _retry_after(directory, status)
    body['request_pending'] = _request_pending(directory)
    body['can_request'] = (
        body['state'] != 'running' and body['retry_after'] == 0 and not body['request_pending']
    )

    try:
        conn, _ = _open_snapshot()
    except _NoSnapshot:
        return jsonify(body)
    try:
        cur = conn.cursor()
        sweep = _latest_sweep(cur)
        if sweep is not None:
            body['snapshot'] = {
                'sweep': sweep,
                'age_seconds': round(_seconds_since(sweep['ended_at'])),
            }
            body['counts'] = _counts(cur, sweep['id'])
        body['plan'] = _plan(cur)
    finally:
        conn.close()
    return jsonify(body)


def _top_sources(cur):
    rows = [
        dict(r) for r in cur.execute(
            'SELECT sources, COUNT(*) AS n FROM stale_products GROUP BY sources ORDER BY n DESC, sources'
        )
    ]
    rest = sum(r['n'] for r in rows[TOP_SOURCES:])
    return rows[:TOP_SOURCES] + ([{'sources': 'other', 'n': rest}] if rest else [])


def _trend(cur):
    sweeps = all_sweeps = [r['id'] for r in cur.execute('SELECT id FROM sweep ORDER BY id')]
    if len(sweeps) > MAX_TREND_SWEEPS:
        step = (len(sweeps) - 1) / (MAX_TREND_SWEEPS - 1)
        sweeps = [sweeps[round(i * step)] for i in range(MAX_TREND_SWEEPS)]
    keep = set(sweeps) | set(all_sweeps[-2:])  # the tiles compare the last two sweeps
    # A sweep with no stale product has no stale_counts row: one row with reason NULL and n 0.
    rows = cur.execute(
        'SELECT s.id AS sweep_id, s.started_at, c.reason, COALESCE(SUM(c.n), 0) AS n '
        'FROM sweep s LEFT JOIN stale_counts c ON c.sweep_id = s.id '
        'GROUP BY s.id, c.reason ORDER BY s.id, c.reason'
    )
    return [dict(r) for r in rows if r['sweep_id'] in keep]


def _summary(cur):
    sweep = _latest_sweep(cur)
    return {
        'sweep_id': sweep['id'] if sweep else None,
        'by_sources': _top_sources(cur),
        'by_unit': [dict(r) for r in cur.execute(
            'SELECT unit, reason, COUNT(*) AS n FROM stale_products GROUP BY unit, reason ORDER BY unit, reason'
        )],
        'by_month': [dict(r) for r in cur.execute(
            "SELECT COALESCE(substr(nightdate, 1, 7), 'multi-epoch') AS month, reason, COUNT(*) AS n "
            'FROM stale_products GROUP BY month, reason ORDER BY month, reason'
        )],
        'by_config_type': [dict(r) for r in cur.execute(
            'SELECT config_type, COUNT(*) AS n FROM stale_products GROUP BY config_type ORDER BY n DESC'
        )],
        'trend': _trend(cur),
        'configs': dict(cur.execute(
            'SELECT COUNT(DISTINCT science_config) AS n, COUNT(science_config) AS products, '
            'COUNT(*) - COUNT(science_config) AS no_config FROM stale_products'
        ).fetchone()),
    }


@bp.route('/api/stale/summary', methods=['GET'])
@role_required('member')
def get_stale_summary():
    """Aggregates of the latest snapshot, computed once per snapshot file."""
    global _summary_cache
    try:
        conn, key = _open_snapshot()
    except _NoSnapshot as e:
        return jsonify({'success': False, 'error': str(e)}), 503
    try:
        cached_key, summary = _summary_cache
        if cached_key != key:
            summary = _summary(conn.cursor())
            _summary_cache = (key, summary)
    finally:
        conn.close()
    return jsonify(summary)


def _columns(cur):
    return [r['name'] for r in cur.execute('PRAGMA table_info(stale_products)')]


def _check_params(allowed):
    unknown = sorted(set(request.args) - allowed)
    if unknown:
        raise _BadRequest(f"unknown parameter(s): {', '.join(unknown)}")
    repeated = sorted(k for k in request.args if len(request.args.getlist(k)) > 1)
    if repeated:
        raise _BadRequest(f"parameter(s) given more than once: {', '.join(repeated)}; use one comma list")


def _int_arg(name, default, maximum=None):
    raw = request.args.get(name, '').strip()
    if raw == '':
        return default
    try:
        value = int(raw)
    except ValueError:
        raise _BadRequest(f"'{name}' must be an integer, got {raw!r}")
    if value < 0 or (maximum is not None and value > maximum):
        bound = f'between 0 and {maximum}' if maximum is not None else '>= 0'
        raise _BadRequest(f"'{name}' must be {bound}, got {value}")
    return value


def _ident(name):
    return '"' + name.replace('"', '""') + '"'


def _date_arg(name):
    raw = request.args.get(name)
    if raw is None:
        return None
    try:
        return datetime.strptime(raw, '%Y-%m-%d').date().isoformat()
    except ValueError:
        raise _BadRequest(f"'{name}' must be a date YYYY-MM-DD, got {raw!r}")


def _glob_literal(text):
    return re.sub(r'([*?\[])', r'[\1]', text)


def _filters(columns):
    """(where_sql, params) of the filter parameters; values are always bound."""
    where, params = [], []
    for name in EXACT_FILTERS + PREFIX_FILTERS:
        raw = request.args.get(name)
        if raw is None:
            continue
        if name not in columns:
            raise _BadRequest(f"the snapshot has no column '{name}'")
        if name in PREFIX_FILTERS and raw.endswith('*'):
            where.append(f'{_ident(name)} GLOB ?')
            params.append(_glob_literal(raw[:-1]) + '*')
            continue
        values = raw.split(',') if name in EXACT_FILTERS else [raw]
        if '' in values:
            raise _BadRequest(f"'{name}' has an empty value; leave the parameter out to match everything")
        if len(values) > MAX_FILTER_VALUES:
            raise _BadRequest(f"'{name}' takes at most {MAX_FILTER_VALUES} values, got {len(values)}")
        where.append(f"{_ident(name)} IN ({','.join('?' * len(values))})")
        params.extend(values)

    source = request.args.get('source')
    if source is not None:
        if not source or ',' in source:
            raise _BadRequest("'source' must be one token, such as 'flat'")
        where.append("instr(',' || sources || ',', ?) > 0")
        params.append(f',{source},')

    # The exact set, as a bar of the sources chart counts it; empty is the set of none.
    sources = request.args.get('sources')
    if sources is not None:
        where.append("COALESCE(sources, '') = ?")
        params.append(sources)

    # Bounds on the bare column so that its index serves them; NULL (multi-epoch) never matches.
    start, end = _date_arg('nightdate_from'), _date_arg('nightdate_to')
    if start is not None:
        where.append('nightdate >= ?')
        params.append(start)
    if end is not None:
        where.append('nightdate <= ?')
        params.append(end)

    return (' WHERE ' + ' AND '.join(where)) if where else '', params


def _sort(allowed, default_sort, default_order):
    sort = request.args.get('sort') or default_sort
    if sort not in allowed:
        raise _BadRequest(f"'sort' must be one of {', '.join(allowed)}, got {sort!r}")
    order = (request.args.get('order') or default_order).lower()
    if order not in ('asc', 'desc'):
        raise _BadRequest(f"'order' must be 'asc' or 'desc', got {order!r}")
    return sort, order


def _query(handler):
    """Run handler(cur, columns) on the snapshot; bad parameters are a 400."""
    try:
        conn, _ = _open_snapshot()
    except _NoSnapshot as e:
        return jsonify({'success': False, 'error': str(e)}), 503
    try:
        cur = conn.cursor()
        return handler(cur, _columns(cur))
    except _BadRequest as e:
        return jsonify({'success': False, 'error': str(e)}), 400
    except sqlite3.Error:
        current_app.logger.exception("stale query")
        return jsonify({'success': False, 'error': 'Database error'}), 500
    finally:
        conn.close()


@bp.route('/api/stale/products', methods=['GET'])
@role_required('member')
def get_stale_products():
    """A page of stale products under the filters."""

    def handler(cur, columns):
        _check_params(FILTER_PARAMS | PAGE_PARAMS)
        where, params = _filters(columns)
        sort, order = _sort(columns, 'id', 'asc')
        limit = _int_arg('limit', DEFAULT_LIMIT, MAX_LIMIT)
        offset = _int_arg('offset', 0, MAX_OFFSET)
        total, n_configs = cur.execute(
            'SELECT COUNT(*), COUNT(DISTINCT science_config) FROM stale_products' + where, params
        ).fetchone()
        # A tie-break on id keeps pages disjoint; on id itself it would cost a sort.
        tie = '' if sort == 'id' else ', id'
        rows = cur.execute(
            f'SELECT * FROM stale_products{where} ORDER BY {_ident(sort)} {order}{tie} LIMIT ? OFFSET ?',
            params + [limit, offset],
        ).fetchall()
        return jsonify({
            'rows': [dict(r) for r in rows],
            'total': total,
            'limit': limit,
            'offset': offset,
            'columns': columns,
            'n_configs': n_configs,
        })

    return _query(handler)


def _config_page(cur, where, params, sort, order, limit, offset):
    where = (where + ' AND' if where else ' WHERE') + ' science_config IS NOT NULL'
    # One config can span several objects, filters, nights and types: the counts say so.
    return cur.execute(
        'SELECT science_config, MIN(object) AS object, MIN(filter) AS filter, '
        'MIN(nightdate) AS nightdate, MIN(config_type) AS config_type, COUNT(*) AS n, '
        'COUNT(DISTINCT object) AS n_objects, COUNT(DISTINCT filter) AS n_filters, '
        'COUNT(DISTINCT nightdate) AS n_nights, MAX(nightdate) AS nightdate_last, '
        'GROUP_CONCAT(DISTINCT config_type) AS config_types '
        f'FROM stale_products{where} GROUP BY science_config '
        f'ORDER BY {_ident(sort)} {order}, science_config LIMIT ? OFFSET ?',
        params + [limit, offset],
    ).fetchall(), where


@bp.route('/api/stale/configs', methods=['GET'])
@role_required('member')
def get_stale_configs():
    """A page of the configs a rerun starts from, with their stale products counted."""

    def handler(cur, columns):
        _check_params(FILTER_PARAMS | PAGE_PARAMS)
        where, params = _filters(columns)
        sort, order = _sort(CONFIG_COLUMNS, 'n', 'desc')
        limit = _int_arg('limit', DEFAULT_LIMIT, MAX_LIMIT)
        offset = _int_arg('offset', 0, MAX_OFFSET)
        no_config_where = (where + ' AND' if where else ' WHERE') + ' science_config IS NULL'
        no_config = cur.execute(
            f'SELECT COUNT(*) FROM stale_products{no_config_where}', params
        ).fetchone()[0]
        page, where = _config_page(cur, where, params, sort, order, limit, offset)
        total = cur.execute(
            f'SELECT COUNT(DISTINCT science_config) FROM stale_products{where}', params
        ).fetchone()[0]

        rows = {
            r['science_config']: {
                **dict(r),
                'config_types': sorted((r['config_types'] or '').split(',')) if r['config_types'] else [],
                'reasons': {},
                'sources': set(),
            }
            for r in page
        }
        if rows:
            detail = cur.execute(
                'SELECT science_config, reason, sources, COUNT(*) AS n FROM stale_products'
                f"{where} AND science_config IN ({','.join('?' * len(rows))}) "
                'GROUP BY science_config, reason, sources',
                params + list(rows),
            )
            for r in detail:
                row = rows[r['science_config']]
                row['reasons'][r['reason']] = row['reasons'].get(r['reason'], 0) + r['n']
                row['sources'].update(t for t in (r['sources'] or '').split(',') if t)
        for row in rows.values():
            row['sources'] = sorted(row['sources'])

        return jsonify({
            'rows': list(rows.values()),
            'total': total,
            'limit': limit,
            'offset': offset,
            'columns': list(CONFIG_COLUMNS) + ['reasons', 'sources'],
            'no_config': no_config,
        })

    return _query(handler)


@bp.route('/api/stale/configs.txt', methods=['GET'])
@role_required('member')
def get_stale_configs_txt():
    """The science_config names of the selection, one per line, for a rerun cell."""

    def handler(cur, columns):
        _check_params(FILTER_PARAMS | {'sort', 'order'})
        where, params = _filters(columns)
        sort, order = _sort(CONFIG_COLUMNS, 'n', 'desc')
        page, _ = _config_page(cur, where, params, sort, order, MAX_TXT_LINES, 0)
        text = ''.join(r['science_config'] + '\n' for r in page)
        return Response(text, mimetype='text/plain')

    return _query(handler)


@bp.route('/api/stale/refresh', methods=['POST'])
@role_required('operator')
def request_stale_refresh():
    """Leave a request file for the sweep service."""
    directory = _sweep_dir()
    if directory is None:
        return jsonify({'success': False, 'error': 'The stale sweep is not configured on this server.'}), 503
    status = _read_status(directory)
    if _run_state(status) == 'running':
        return jsonify({'success': False, 'error': 'A sweep is running now.'}), 409
    if _request_pending(directory):
        return jsonify({'success': False, 'error': 'A sweep has already been requested.'}), 409
    retry_after = _retry_after(directory, status)
    if retry_after:
        response = jsonify({
            'success': False,
            'error': f'The last sweep ended too recently; try again in {retry_after} s.',
            'retry_after': retry_after,
        })
        response.headers['Retry-After'] = str(retry_after)
        return response, 429

    try:
        open(os.path.join(directory, REQUEST_DIR, f'request-{time.time_ns()}'), 'x').close()
    except FileExistsError:
        pass
    except OSError:
        current_app.logger.exception("request_stale_refresh")
        return jsonify({'success': False, 'error': 'The request could not be written.'}), 500
    return jsonify({'success': True}), 202
