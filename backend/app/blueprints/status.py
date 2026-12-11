"""Per-night processing status, read from the pipeline database."""

import re

from flask import Blueprint, current_app, jsonify, request

from . import common
from ..utils import count_comments, image_config

bp = Blueprint('status', __name__)


def _with_comment_counts(rows):
    """Each row gains ``comments``, the count its comments popup shows, and ``image_config``, the yml its image buttons send."""
    for row in rows:
        row['comments'] = count_comments(row.get('comments_file'))
        row['image_config'] = image_config(row.get('config_file'), row.get('name'))
    return rows


@bp.route('/api/pipeline-status')
def get_pipeline_status():
    date = request.args.get('date')

    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])

    try:
        # One query for both kinds; get_process_status takes one kind and raises on a night with a single row.
        rows = common.get_db().process_status.read_data_by_params(return_pyTable=True, nightdate=date)
        # get_process_status returns None for a night with no data. Serialising
        # that as JSON null made the client blow up in .map() and keep the
        # previously viewed date on screen, which looked like the page had
        # silently snapped to the nearest date with data.
        if rows is None:
            return jsonify([])
        if not isinstance(rows, list):
            rows = [rows]
        # White (crossfilter) rows beside the science rows; each row's config_type tells them apart.
        return jsonify(_with_comment_counts(
            [row.to_dict() for row in rows if row.config_type in ('science', 'crossfilter')]))
    except Exception:
        current_app.logger.exception("get_pipeline_status")
        return jsonify({'error': 'Failed to load pipeline status'}), 503


@bp.route('/api/masterframe-status')
def get_masterframe_status():
    date = request.args.get('date')

    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])

    try:
        # DB stores masterframe (bias/dark/flat) jobs as config_type "preprocess", not "masterframe"
        # (see pipeline.path.name.NameHandler.config_properties)
        # get_process_status raises on a night with a single row; this is its query with the list wrap.
        db = common.get_db()
        rows = db.process_status.read_data_by_params(return_pyTable=True, nightdate=date, config_type="preprocess")
        if rows is None:
            return jsonify([])
        if not isinstance(rows, list):
            rows = [rows]
        masterframe_data = [
            {**row.to_dict(), **db.image_qa.classify_images(db.image_qa.get_by_process_status_id(row.id))}
            for row in rows
        ]
        return jsonify(_with_comment_counts(masterframe_data))
    except Exception:
        current_app.logger.exception("get_masterframe_status")
        # Fallback to original folder scanning
        return jsonify({'error': 'Failed to load masterframe status'}), 503
