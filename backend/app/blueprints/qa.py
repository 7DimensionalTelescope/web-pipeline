"""Quality-assurance endpoints: the plot series and the QA reference configs."""

import json
import os
from datetime import datetime

from flask import Blueprint, current_app, jsonify, request

from ..database import DatabaseV1Handler
from ..utils import group_image_qa_with_stats
from . import common
from .common import GROUP_LIMIT

bp = Blueprint('qa', __name__)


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
            qa_data = common.get_db().get_image_qa(param, image_type=image_type, date_min=date_min, date_max=date_max)

            if image_type == "dark":
                qa_data = [item for item in qa_data if item["exptime"] == 100]

            if date_min and date_max:
                try:
                    min_date = datetime.strptime(date_min, '%Y-%m-%d')
                    max_date = datetime.strptime(date_max, '%Y-%m-%d')
                    days_diff = (max_date - min_date).days
                    if days_diff > GROUP_LIMIT:
                        qa_data = group_image_qa_with_stats(qa_data, param[0])
                except ValueError:
                    pass

        # An empty result is a valid answer ("this date has no data"), not an
        # error. Returning 404 made the client discard the response and keep
        # rendering whatever was previously loaded.
        return jsonify(qa_data or [])

    except Exception as e:
        current_app.logger.exception("get_plot")
        return jsonify({'error': str(e)}), 500


@bp.route('/api/qa-config', methods=['GET'])
def get_qa_config():
    """
    Get QA reference configuration files (masterframe.json or science.json)

    Query parameter:
    - type: 'masterframe' or 'science'

    Example:
    GET /api/qa-config?type=masterframe
    """
    try:
        config_type = request.args.get('type')

        if not config_type:
            return jsonify({'error': 'Missing "type" query parameter (must be "masterframe" or "science")'}), 400

        if config_type not in ['masterframe', 'science']:
            return jsonify({'error': f'Invalid type "{config_type}". Must be "masterframe" or "science"'}), 400

        # Define the file path
        qa_ref_dir = '/home/7dt/pipeline/ref/qa/'
        filename = f'{config_type}.json'
        file_path = os.path.join(qa_ref_dir, filename)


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
        except IOError as e:
            return jsonify({'error': f'Failed to read file: {str(e)}'}), 500
        except json.JSONDecodeError as e:
            return jsonify({'error': f'Invalid JSON in file: {str(e)}'}), 500

    except Exception as e:
        return jsonify({'error': str(e)}), 500
