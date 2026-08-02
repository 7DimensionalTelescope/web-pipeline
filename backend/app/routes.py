from flask import g, Blueprint, send_from_directory, jsonify, current_app, request, send_file, make_response, session

import os
import base64
from dotenv import load_dotenv
import json
import re
import time
import glob
import sqlite3
# Import all used functions at the top
# Import utility functions
from .utils import get_request_params, link_to_images
from .const import DATA_DIR
from .database import DatabaseV1Handler
import subprocess
from datetime import datetime, timezone, timedelta
from functools import wraps

# KST timezone (UTC+9)
KST = timezone(timedelta(hours=9))

from .utils import read_proc_status
from .utils import group_image_qa_with_stats
from pipeline.services.database import DatabaseHandler
from pipeline.services.scheduler import Scheduler

load_dotenv()

api_bp = Blueprint('pipeline', __name__)

GROUP_LIMIT = 14

def generate_nonce():
    g.nonce = base64.b64encode(os.urandom(16)).decode("ascii")

@api_bp.before_request
def set_nonce():
    generate_nonce()

@api_bp.route('/')
def serve():
    nonce = getattr(g, "nonce", None)

    index_path = os.path.join(current_app.static_folder, "index.html")
    with open(index_path, "r", encoding="utf-8") as f:
        html = f.read()

    # index.html 안에 meta placeholder가 있다고 가정:
    # <meta name="csp-nonce" content="__CSP_NONCE__" />
    if nonce:
        html = html.replace("__CSP_NONCE__", nonce)

    resp = make_response(html)
    resp.headers["Content-Type"] = "text/html; charset=utf-8"
    return resp

@api_bp.route('/static/<path:filename>')
def static_files(filename):
    return send_from_directory(os.path.join(current_app.static_folder, "static"), filename)

@api_bp.after_request
def add_header(response):
    nonce = getattr(g, "nonce", None)

    response.set_cookie(
        "key",
        "value",
        secure=True,
        httponly=True,
        samesite="Lax",
        max_age=3600
    )

    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    response.headers['Content-Security-Policy'] = ( 
        f"default-src 'self'; "
        f"script-src 'self'; "
        f"style-src 'self' 'unsafe-inline'; " 
        f"img-src 'self' data: blob:; "
        f"connect-src 'self'; "
        f"font-src 'self' data:; "
        f"object-src 'none'; "
        f"base-uri 'self'; "
        f"frame-ancestors 'none'; "
    )
    #'nonce-{nonce}' 
    return response

@api_bp.route('/api/status', methods=['GET'])
def get_status():
    """Get system status - returns cached values"""
    try:
        with open('/tmp/system_status.json', 'r') as f:
            status=json.load(f)
    except FileNotFoundError:
        status ={}
    return jsonify(status)


@api_bp.route('/api/pipeline-status')
def get_pipeline_status():
    date = request.args.get('date')
    obj = request.args.get('obj', None)  # Optional obj filter
    filt = request.args.get('filt', None)  # Optional filt filter
    
    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])
    
    try:
        process_data = DatabaseHandler().get_process_status(date, config_type='science')
            
        return jsonify(process_data)
    except Exception as e:
        print(f"Error getting pipeline status: {e}")
        return jsonify([])

@api_bp.route('/api/filter-definitions', methods=['GET'])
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
    except Exception as e:
        current_app.logger.exception("get_filter_definitions")
        return jsonify({"error": str(e)}), 500


@api_bp.route('/api/masterframe-status')
def get_masterframe_status():
    date = request.args.get('date')
    
    if not date or not re.match(r'^\d{4}-\d{2}-\d{2}$', date):
        return jsonify([])
    
    try:
        # DB stores masterframe (bias/dark/flat) jobs as config_type "preprocess", not "masterframe"
        # (see pipeline.path.name.NameHandler.config_properties)
        masterframe_data = DatabaseHandler().get_process_status(date, config_type="preprocess")
        return jsonify(masterframe_data if masterframe_data is not None else [])
    except Exception as e:
        print(f"Error getting masterframe status: {e}")
        # Fallback to original folder scanning
        return jsonify([])

@api_bp.route('/api/text', methods=['GET'])
def get_text():
    # Get file path from request
    file_path = request.args.get('file_path')
    
    if not file_path:
        return jsonify({'error': 'Missing file_path parameter'}), 400
    
    try:
        # Check if file exists
        if not os.path.exists(file_path):
            vals = file_path.split("_")
            if len(vals) == 3:
                obj = vals[0]
                filt = vals[1]
                date = vals[2]
                file_path = "/lyman/data2/processed/" + date + "/" + obj + "/" + filt + "/" + f"{file_path}.yml"           
            elif len(vals) == 2:
                date = vals[0]
                unit = vals[1]     
                file_path = "/lyman/data2/processed/" + date + "/" +f"{file_path}.yml"           
            else:
                return jsonify({'error': 'Invalid file path'}), 400
            
            if not os.path.exists(file_path):
                return jsonify({'error': 'File not found'}), 404
        
        # Read file content
        with open(file_path, 'r') as file:
            content = file.read()
            
        # Detect file type and format response accordingly
        if file_path.endswith(".json"):
            try:
                json_content = json.loads(content)  # Parse JSON
                return jsonify({'type': 'config', 'content': json_content})  # Return structured JSON
            except json.JSONDecodeError:
                return jsonify({'error': 'Invalid JSON format'}), 400
        else:
            return jsonify({'type': 'log', 'content': content})  # Return log as plain text

    except Exception as e:
        return jsonify({'error': str(e)}), 500

@api_bp.route('/api/images')
def get_images():
    from .const import DATA_DIR

    config = request.args.get('config')

    if config:
        images_list = link_to_images(config = config)

    else:
        nightdate, unit, obj, filt, gain, n_binning, masterframe, target, dtype = get_request_params(request)
        

        images_list = link_to_images(nightdate=nightdate, unit=unit, obj=obj, filt=filt, masterframe=masterframe)

    if len(images_list) == 0:
        return jsonify({
                "success": False,
                "images": [],
                "error": "No images found"
        })
    else:
        names = []
        for image in images_list:
            image = image.replace(DATA_DIR, "")
            names.append(os.path.basename(image))
        return jsonify({
                "success": True,
                "images": images_list,
                "names": names
        })

@api_bp.route('/api/single_image')
def get_single_image():
    image_name = request.args.get('image_name')
    from pipeline.path import PathHandler
    from pathlib import Path

    path = PathHandler(image_name, is_pipeline=True)
    
    image_fullpath = path.processed_images

    parent_path = Path(image_fullpath).parent.parent

    figure_path = parent_path / "figures" / f"{image_name}.jpg"
    print(figure_path)

    if not os.path.exists(figure_path):
        return jsonify({
            "success": False,
            "error": "Image not found"
        }), 404
    else:
        figure_path = str(figure_path)
        images = [figure_path, figure_path.replace(".jpg", "_raw.jpg")]
        image = figure_path.replace(DATA_DIR, "")

        names = [os.path.basename(image), os.path.basename(image).replace(".jpg", "_raw.jpg")]
        return jsonify({
            "success": True,
            "images": images,
            "names": names
        })
    

@api_bp.route('/api/image')
def get_image():
    """Get image file by filename - simplified without monitor.py dependencies"""
    
    try:
        filename = request.args.get("filename")
        if not filename:
            nightdate, unit, obj, filt, gain, n_binning, masterframe, target, dtype = get_request_params(request)
            images_list = link_to_images(nightdate=nightdate, unit=unit, obj=obj, filt=filt, masterframe=masterframe)

            if len(images_list) > 1:
                # Filter by dtype if provided (e.g., "dark", "bias", "flat")
                if dtype is not None:
                    images_list = [img for img in images_list if f"{dtype}_" in os.path.basename(img)]
                # Filter by gain if provided
                if gain is not None:
                    images_list = [img for img in images_list if str(gain) in img]
                # Filter by n_binning if provided
                if n_binning is not None:
                    binning_str = str(n_binning) + "x" + str(n_binning)
                    images_list = [img for img in images_list if binning_str in img]
                # Filter by target if provided
                if target is not None:
                    target = target.replace("0.0", "0")
                    images_list = [img for img in images_list if "_" + str(target) + "_" in img]

            # If still multiple matches, prefer contrast > base 
            if len(images_list) > 1:
                # Prioritize: contrast > hist > base (no suffix)
                contrast_images = [img for img in images_list if "_contrast.jpg" in img]
                if len(contrast_images) == 1:
                    images_list = contrast_images
                elif len(contrast_images) == 0:
                    base_images = [img for img in images_list if "_hist.jpg" not in img and "_contrast.jpg" not in img]
                    if len(base_images) == 1:
                        images_list = base_images
                    
            if len(images_list) == 1:
                filename = images_list[0]
                filename = filename.replace(DATA_DIR, "")
            elif len(images_list) == 0:
                return jsonify({
                    "success": False,
                    "error": "No image found"
                }), 404
            else:
                return jsonify({
                    "success": False,
                    "error": f"Multiple images found ({len(images_list)}), unable to determine which one to return"
                }), 400   
        if os.path.exists(filename):
            print(filename)
            return send_file(filename)
        else:    
            image_path = os.path.join(DATA_DIR, filename)
            if os.path.exists(image_path) and os.path.isfile(image_path):
                return send_file(image_path)
            else:
                return jsonify({
                    "success": False,
                    "error": "Image not found"
                }), 404
    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500
    
@api_bp.route('/api/comments', methods=["GET", "POST"])
def get_comments():
    """Handle GET and POST requests for comments.
    
    GET: Retrieve comments for a specific pipeline entry.
    POST: Add a new comment to the comments file.
    """
    # Get file path directly from request
    comments_file = request.args.get('file_path')
    
    if not comments_file:
        return jsonify({'error': 'Missing file_path parameter'}), 400
    
    if request.method == "POST":
        # Handle adding a new comment
        data = request.json
        if not data:
            return jsonify({"error": "No data provided"}), 400

        comment = {
            "author": data["author"],
            "datetime": data["datetime"],  # Keep consistent with frontend
            "text": data["comment"]
        }

        # Ensure the directory exists
        os.makedirs(os.path.dirname(comments_file), exist_ok=True)

        # Append the comment to the file
        try:
            with open(comments_file, "a") as f:
                f.write(f"{comment['author']}|{comment['datetime']}|{comment['text']}\n")
            return jsonify({"success": True})
        except Exception as e:
            return jsonify({"error": f"Failed to write comment: {str(e)}"}), 500

    else:  # GET request
        # Retrieve existing comments
        comments = []
        try:
            with open(comments_file, "r") as f:
                for line in f:
                    # Split the line, ensuring it has exactly 3 parts
                    parts = line.strip().split("|", 2)
                    if len(parts) != 3:
                        continue  # Skip malformed lines
                    author, datetime, text = parts
                    comments.append({"author": author, "datetime": datetime, "text": text})
        except FileNotFoundError:
            pass  # Return empty list if file doesn't exist
        
        return jsonify({'comments': comments})
    

@api_bp.route('/api/validate-password', methods=['POST'])
def validate_password():
    data = request.get_json(silent=True) or {}
    password = data.get('password') or request.args.get('password')
    valid_password = os.getenv("SDT_ACCESS_PASSWORD")

    if password == valid_password:
        return jsonify({'valid': True}), 200
    else:
        return jsonify({'valid': False}), 401

@api_bp.route('/api/rerun', methods=["POST"])
def rerun_pipeline():
    try:
        date, unit, obj, filt, gain, n_binning, masterframe, target, dtype = get_request_params(request)
        obs_params = {
            'date': date,
            'obj': obj,
            'unit': unit,
            'filter': filt,
            'masterframe': bool(masterframe)
        }
        #np.save(f"/tmp/pipeline/request_{np.random.randint(0, 1000000)}.npy", obs_params)
        return jsonify({
            "success": True, 
            "message": "Pipeline rerun completed successfully"
        })
    except Exception as e:
        return jsonify({
            "success": False, 
            "error": str(e)
        }), 500


@api_bp.route('/api/service-status')
def get_service_status():
    """
    Returns the raw status string (e.g. "active", "inactive", "failed", etc.).
    """
    try:
        out = subprocess.check_output(
            ["systemctl", "is-active", 'pipeline-trigger.service'],
            text=True,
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

@api_bp.route('/api/service-log')
def get_service_log():
    log_file = '/var/log/pipeline-trigger.log'
    try:   
        with open(log_file, 'r') as file:
            lines = file.readlines()
            # Get only the last 1000 lines
            content = ''.join(lines[-1000:]) if len(lines) > 1000 else ''.join(lines)
            
        return jsonify({'type': 'log', 'content': content})  # Return log as plain text

    except Exception as e:
        return jsonify({'error': str(e)}), 500

@api_bp.route('/api/pipeline-log')
def get_pipeline_log():
    glob_pattern = '/var/log/pipeline/*_monitor_*'
    log_files = glob.glob(glob_pattern)

    if not log_files:
        return jsonify({'log_data': []})

    # Filter out debug logs, only keep base logs
    base_logs = [f for f in log_files if '_debug' not in f]

    if not base_logs:
        return jsonify({'log_data': []})

    # Get the latest file by modification time
    latest_file = max(base_logs, key=os.path.getmtime)

    try:   
        with open(latest_file, 'r') as file:
            content = file.read()
            
        return jsonify({'type': 'log', 'content': content})  # Return log as plain text

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@api_bp.route('/api/plot', methods=['GET'])
def get_plot():
    image_type = request.args.get('type')
    param = request.args.get('param').split(',')  # Required parameter filter
    version = request.args.get('version')  # Optional version filter (e.g., 'v1.0')
    date_min = request.args.get('dateMin') or None  # Optional minimum date filter (YYYY-MM-DD)
    date_max = request.args.get('dateMax') or None  # Optional maximum date filter (YYYY-MM-DD)

    try:
        # For science type with v1.0 version, use v1.0 science frame data
        if version == 'v1':
            qa_data = DatabaseV1Handler().get_image_qa(param=param, date_min=date_min, date_max=date_max)
        else:
            # Use regular QA data (v2 pipeline)
            
            qa_data = DatabaseHandler().get_image_qa(param, image_type=image_type, date_min=date_min, date_max=date_max)
            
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
            
        # Convert datetime values to KST (assume incoming data is in KST)
        #qa_data = convert_datetime_to_kst(qa_data)
        
        
        if not qa_data:
            return jsonify({'error': f'No {image_type} data available in database'}), 404
        
        return jsonify(qa_data)
        
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@api_bp.route('/api/inst-log', methods=['GET'])
def get_instrum_event():
    """Get changelog events from InstrumEvent directory
    
    Optional parameter:
    - unit: Unit number (e.g., '1', '2', etc.). If not provided, returns all units.
    
    Returns JSON with events containing: unit, date, parts, comment
    """
    instrum_event_dir = '/home/7dt/pipeline/pipeline/ref/InstrumEvent'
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
        all_events = []
        
        if unit:
            # Return only specified unit
            filename = f'changelog_unit{unit}.txt'
            file_path = os.path.join(instrum_event_dir, filename)
            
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
    
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@api_bp.route('/api/qa-config', methods=['GET'])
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

@api_bp.route('/api/scheduler', methods=['GET'])
def get_scheduler_data():
    """
    Get scheduler data from /var/db/scheduler.db
    
    Optional query parameters:
    - status: Filter by status (e.g., 'Processing', 'Pending', etc.)
    - type: Filter by type (e.g., 'masterframe', 'science', etc.)
    - is_ready: Filter by is_ready (0 or 1)
    
    Returns JSON with all scheduler entries or filtered results
    """
    scheduler_db_path = '/var/db/scheduler.db'
    
    try:
        # Get optional filters from query parameters
        status_filter = request.args.get('status')
        type_filter = request.args.get('config_type')
        is_ready_filter = request.args.get('is_ready')
        
        # Connect to SQLite database
        conn = sqlite3.connect(scheduler_db_path)
        conn.row_factory = sqlite3.Row  # Return rows as dictionaries
        cur = conn.cursor()
        
        # Build query with optional filters
        query = "SELECT * FROM scheduler WHERE 1=1"
        params = []
        
        if status_filter:
            query += " AND status = ?"
            params.append(status_filter)
        
        if type_filter:
            query += " AND config_type = ?"
            params.append(type_filter)
        
        if is_ready_filter is not None:
            query += " AND is_ready = ?"
            params.append(int(is_ready_filter))
        
        query += " ORDER BY \"index\""
        
        # Execute query
        cur.execute(query, params)
        rows = cur.fetchall()
        
        # Convert rows to list of dictionaries
        scheduler_data = []
        for row in rows:
            if row["process_end"] != "" and row["process_start"] != "":
                duration = (datetime.fromisoformat(row["process_end"]) - datetime.fromisoformat(row["process_start"])).total_seconds()
            else:
                duration = None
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
                'duration': duration
            }
            if row['pid'] != 0 and row['pid'] is not None:
                st = read_proc_status(int(row['pid']))
                if st is not None:
                    entry['state'] = st.state
                    entry['threads'] = st.threads
                    entry['vmrss_kb'] = st.vmrss_kb
                else:
                    entry['state'] = None
                    entry['threads'] = None
                    entry['vmrss_kb'] = None
            else:
                entry['state'] = None
                entry['threads'] = None
                entry['vmrss_kb'] = None

            scheduler_data.append(entry)
        
        conn.close()
        
        return jsonify({
            'success': True,
            'data': scheduler_data,
            'count': len(scheduler_data)
        })
        
    except sqlite3.Error as e:
        return jsonify({'error': f'Database error: {str(e)}'}), 500
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@api_bp.route('/api/rerun-task', methods=['GET', 'POST'])
def rerun_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')
    
    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    scheduler = Scheduler(use_system_queue=True)
    scheduler.rerun_task(index)
    return jsonify({'success': True})


@api_bp.route('/api/stash-task', methods=['GET', 'POST'])
def stash_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')
    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    scheduler = Scheduler(use_system_queue=True)
    val = scheduler.stash_task(index)
    print(f"Stashed task {index}")
    return jsonify({'success': val})


@api_bp.route('/api/remove-task', methods=['GET', 'POST'])
def remove_task():
    """
    Rerun a task by index
    """
    index = request.args.get('index')
    if not index:
        return jsonify({'error': 'Missing "index" query parameter'}), 400
    scheduler = Scheduler(use_system_queue=True)
    scheduler.remove_task(index)
    return jsonify({'success': True})

