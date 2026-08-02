"""Per-night processing status, read from the pipeline database."""

import re

from flask import Blueprint, jsonify, request

from . import common

bp = Blueprint('status', __name__)


@bp.route('/api/pipeline-status')
def get_pipeline_status():
    date = request.args.get('date')

    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])

    try:
        process_data = common.get_db().get_process_status(date, config_type='science')
        # get_process_status returns None for a night with no data. Serialising
        # that as JSON null made the client blow up in .map() and keep the
        # previously viewed date on screen, which looked like the page had
        # silently snapped to the nearest date with data.
        return jsonify(process_data if process_data is not None else [])
    except Exception as e:
        print(f"Error getting pipeline status: {e}")
        return jsonify([])


@bp.route('/api/masterframe-status')
def get_masterframe_status():
    date = request.args.get('date')

    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])

    try:
        # DB stores masterframe (bias/dark/flat) jobs as config_type "preprocess", not "masterframe"
        # (see pipeline.path.name.NameHandler.config_properties)
        masterframe_data = common.get_db().get_process_status(date, config_type="preprocess")
        return jsonify(masterframe_data if masterframe_data is not None else [])
    except Exception as e:
        print(f"Error getting masterframe status: {e}")
        # Fallback to original folder scanning
        return jsonify([])
