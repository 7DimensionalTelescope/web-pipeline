"""Quality-assurance endpoints: the plot series and the QA reference configs."""

import hashlib
import json
import os
import threading
import time
from collections import OrderedDict
from datetime import date, datetime, timedelta

from flask import Blueprint, Response, current_app, jsonify, request

from ..database import DatabaseV1Handler, is_groupable_qa_param, is_qa_column
from . import common
from .common import GROUP_LIMIT

bp = Blueprint('qa', __name__)


# ---------------------------------------------------------------------------
# /api/plot response cache
# ---------------------------------------------------------------------------
# A QA series is derived from frames that were observed and reduced hours ago;
# for any date range that already ended it can never change. Re-running a
# 200,000-row scan because the operator switched tabs and came back is pure
# waste, and the endpoint is `no-store` so the browser could not help either.
#
# The serialised body is cached rather than the row dicts: a hit then skips the
# database, the grouping and json.dumps, and only pays for gzip.
#
# Entries are bounded by total bytes, not count, because payload sizes here
# span three orders of magnitude (320 B to 2.5 MB). Each uWSGI worker keeps its
# own cache; with 5 workers the ceiling below is ~160 MB worst case, which in
# practice is far lower since the workers see overlapping queries.
PLOT_CACHE_MAX_BYTES = 32 * 1024 * 1024
# A range that ends today can still gain frames as the night is reduced.
PLOT_CACHE_TTL_LIVE = 60.0
# A range that ended before today is settled; an hour is just a memory bound.
PLOT_CACHE_TTL_SETTLED = 3600.0

_plot_cache = OrderedDict()  # key -> (expires_at, etag, body: bytes)
_plot_cache_bytes = 0
_plot_cache_lock = threading.Lock()


def clear_plot_cache():
    """Drop every cached body. Tests call this between cases; without it a
    request served from a previous test's stub database would leak forward."""
    global _plot_cache_bytes
    with _plot_cache_lock:
        _plot_cache.clear()
        _plot_cache_bytes = 0


def _cache_ttl_for(date_max):
    """Settled ranges may be held far longer than ones still being written to."""
    if not date_max:
        return PLOT_CACHE_TTL_LIVE
    try:
        if datetime.strptime(date_max, '%Y-%m-%d').date() < date.today():
            return PLOT_CACHE_TTL_SETTLED
    except ValueError:
        pass
    return PLOT_CACHE_TTL_LIVE


def _plot_cache_get(key):
    global _plot_cache_bytes
    with _plot_cache_lock:
        entry = _plot_cache.get(key)
        if entry is None:
            return None
        expires_at, etag, body = entry
        if expires_at < time.monotonic():
            del _plot_cache[key]
            _plot_cache_bytes -= len(body)
            return None
        _plot_cache.move_to_end(key)  # LRU
        return etag, body


def _plot_cache_put(key, etag, body, ttl):
    global _plot_cache_bytes
    if len(body) > PLOT_CACHE_MAX_BYTES:
        return
    with _plot_cache_lock:
        old = _plot_cache.pop(key, None)
        if old is not None:
            _plot_cache_bytes -= len(old[2])
        _plot_cache[key] = (time.monotonic() + ttl, etag, body)
        _plot_cache_bytes += len(body)
        while _plot_cache_bytes > PLOT_CACHE_MAX_BYTES and len(_plot_cache) > 1:
            _, evicted = _plot_cache.popitem(last=False)
            _plot_cache_bytes -= len(evicted[2])


def _should_group(date_min, date_max):
    """True when the range is wide enough that the API returns boxes, not points.

    Unparseable dates fall through to False, matching the original behaviour of
    returning ungrouped rows rather than erroring.
    """
    if not (date_min and date_max):
        return False
    try:
        span = datetime.strptime(date_max, '%Y-%m-%d') - datetime.strptime(date_min, '%Y-%m-%d')
    except ValueError:
        return False
    return span.days > GROUP_LIMIT


def _serialise(payload):
    """Serialise exactly as ``jsonify`` would.

    This must go through Flask's own JSON provider, not a plain ``json.dumps``.
    Flask renders ``datetime``/``date`` as RFC 2822 ("Thu, 25 Dec 2025 03:46:26
    GMT"), and the QA rows carry raw ``date_obs``/``nightdate`` objects. Writing
    ISO-8601 instead would parse in the browser but change meaning: an RFC 2822
    string is explicitly GMT, whereas a bare ISO timestamp with no offset is
    read by ``new Date()`` as *local* time, shifting every point on the chart by
    the viewer's UTC offset.
    """
    return current_app.json.dumps(payload, separators=(',', ':')).encode('utf-8')


def _qa_response(body, etag, ttl):
    """Serve ``body``, or a bodiless 304 when the client already has this ETag."""
    if request.if_none_match and etag in request.if_none_match:
        response = Response(status=304)
    else:
        response = Response(body, mimetype='application/json')
    response.set_etag(etag)
    # Explicitly set here so the blueprint's blanket API `no-store` steps aside
    # (see SELF_CACHED_API_PATHS). `private` because a QA series is only ever
    # served to authenticated operators; must-revalidate keeps the ETag in play
    # once the entry goes stale.
    response.headers['Cache-Control'] = f'private, max-age={int(ttl)}, must-revalidate'
    return response


@bp.route('/api/plot', methods=['GET'])
def get_plot():
    image_type = request.args.get('type')
    raw_param = request.args.get('param')
    version = request.args.get('version')  # Optional version filter (e.g., 'v1.0')
    date_min = request.args.get('dateMin') or None  # Optional minimum date filter (YYYY-MM-DD)
    date_max = request.args.get('dateMax') or None  # Optional maximum date filter (YYYY-MM-DD)

    # Used to raise AttributeError on None and 500 the request.
    if not raw_param:
        return jsonify({'error': 'Missing "param" query parameter'}), 400

    param = [p for p in raw_param.split(',') if p]
    if not param:
        return jsonify({'error': 'Empty "param" query parameter'}), 400

    # Postgres would also cast forms such as 1900-01-01T00:00, which _should_group does not read as a range.
    for value in (date_min, date_max):
        if value is not None:
            try:
                datetime.strptime(value, '%Y-%m-%d')
            except ValueError:
                return jsonify({'error': 'dateMin/dateMax must be YYYY-MM-DD'}), 400

    # The v2 reader joins these names into its SELECT list unquoted; v1 maps
    # them through its own table.
    if version == 'v1':
        if not (date_min and date_max):
            return jsonify({'error': 'version=v1 needs both dateMin and dateMax'}), 400
    else:
        if len(param) > 4:
            return jsonify({'error': 'At most 4 values in "param"'}), 400
        unknown = [p for p in param if not is_qa_column(p)]
        if unknown:
            current_app.logger.warning("Rejected invalid QA param from %s: %r", request.remote_addr, unknown)
            return jsonify({'error': f'Invalid QA parameter(s): {", ".join(unknown)}'}), 400
        if not (date_min and date_max) and image_type not in ('bias', 'dark', 'flat'):
            return jsonify({'error': 'dateMin and dateMax are required unless type is bias, dark or flat'}), 400
        if _should_group(date_min, date_max) and not is_groupable_qa_param(param[0]):
            return jsonify({'error': f'{param[0]} cannot be plotted over more than {GROUP_LIMIT} days'}), 400

    # Serving a hit skips the scan, the grouping and the serialisation.
    if version == 'v1':
        # v1 reads only param[0] and ignores type, so neither may split the cache.
        cache_key = ('v1', '', param[0], date_min, date_max)
    else:
        cache_key = (version or 'v2', image_type or '', ','.join(param), date_min or '', date_max or '')
    ttl = _cache_ttl_for(date_max)
    cached = _plot_cache_get(cache_key)
    if cached is not None:
        etag, body = cached
        return _qa_response(body, etag, ttl)

    try:
        # For science type with v1.0 version, use v1.0 science frame data
        if version == 'v1':
            # DatabaseV1Handler.get_image_qa takes a single column name, not a
            # list. Passing the split list made an unhashable-type TypeError
            # surface as "no data available" for every v1 plot.
            qa_data = DatabaseV1Handler().get_image_qa(
                param=param[0], date_min=date_min, date_max=date_max
            )
        else:
            # Use regular QA data (v2 pipeline)
            # The v2 readers compare a timestamp with BETWEEN, so the end must be the next midnight to include dateMax.
            query_max = (datetime.strptime(date_max, '%Y-%m-%d') + timedelta(days=1)).strftime('%Y-%m-%d') if date_max else None
            if _should_group(date_min, date_max) and is_groupable_qa_param(param[0]):
                # Aggregate in Postgres. The Python path below would have to
                # fetch every matching row to collapse it to the same boxes -
                # 214,689 rows for a 7-month range that returns 2,649 of them.
                qa_data = common.get_image_qa_grouped(
                    param[0],
                    image_type=image_type or 'single',
                    date_min=date_min,
                    date_max=query_max,
                )
            else:
                qa_data = common.get_db().get_image_qa(
                    param, image_type=image_type, date_min=date_min, date_max=query_max
                )

                if image_type == "dark":
                    qa_data = [item for item in qa_data if item["exptime"] == 100]

        # An empty result is a valid answer ("this date has no data"), not an
        # error. Returning 404 made the client discard the response and keep
        # rendering whatever was previously loaded.
        body = _serialise(qa_data or [])
        etag = hashlib.blake2b(body, digest_size=16).hexdigest()
        _plot_cache_put(cache_key, etag, body, ttl)
        return _qa_response(body, etag, ttl)

    except Exception:
        current_app.logger.exception("get_plot")
        return jsonify({'error': 'Internal error'}), 500


@bp.route('/api/qa-config', methods=['GET'])
def get_qa_config():
    """
    Get QA reference configuration files (preprocess.json or science.json)

    Query parameter:
    - type: 'preprocess' or 'science'

    Example:
    GET /api/qa-config?type=preprocess
    """
    try:
        config_type = request.args.get('type')

        if not config_type:
            return jsonify({'error': 'Missing "type" query parameter (must be "preprocess" or "science")'}), 400

        if config_type not in ['preprocess', 'science']:
            return jsonify({'error': f'Invalid type "{config_type}". Must be "preprocess" or "science"'}), 400

        from pipeline.const import REF_DIR

        # Define the file path
        filename = f'{config_type}.json'
        file_path = os.path.join(REF_DIR, 'qa', filename)

        # Read the configuration file
        try:
            if not os.path.exists(file_path):
                return jsonify({'error': f'Configuration file {filename} not found'}), 404

            with open(file_path, 'r') as f:
                config_data = json.load(f)

            return jsonify({
                'success': True,
                'type': config_type,
                'data': config_data
            })
        except IOError:
            current_app.logger.exception("get_qa_config")
            return jsonify({'error': f'Failed to read file {filename}'}), 500
        except json.JSONDecodeError:
            current_app.logger.exception("get_qa_config")
            return jsonify({'error': f'Invalid JSON in file {filename}'}), 500

    except Exception:
        current_app.logger.exception("get_qa_config")
        return jsonify({'error': 'Internal error'}), 500
