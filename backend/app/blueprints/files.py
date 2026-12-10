"""Filesystem-backed endpoints: logs/configs, figures and comment threads.

Every user-supplied path in this module goes through
``resolve_allowed_path``/``resolve_existing_path`` before it reaches the
filesystem. Those two calls are what stops ``?file_path=/etc/passwd`` and
``../..`` traversal, so they must stay in front of every open()/makedirs().
"""

import json
import os

from flask import Blueprint, current_app, jsonify, request, send_file

from ..auth import login_required
from ..const import DATA_DIR
from ..utils import (
    get_request_params,
    link_to_images,
    resolve_comments_file,
    resolve_existing_path,
    strip_data_root,
)

bp = Blueprint('files', __name__)


@bp.route('/api/text', methods=['GET'])
def get_text():
    # Get file path from request
    file_path = request.args.get('file_path')

    if not file_path:
        return jsonify({'error': 'Missing file_path parameter'}), 400

    try:
        # Only ever read from the configured data/log roots; the raw query
        # parameter used to be handed straight to open().
        resolved = resolve_existing_path(file_path)

        if resolved is None:
            # Shorthand form: "<obj>_<filt>_<date>" or "<date>_<unit>" naming a
            # config next to the night's products.
            vals = file_path.split("_")
            candidates = []
            if len(vals) == 3:
                obj, filt, date = vals
                candidates = [os.path.join(date, obj, filt, f"{file_path}.yml")]
            elif len(vals) == 2:
                date = vals[0]
                candidates = [os.path.join(date, f"{file_path}.yml")]
            else:
                return jsonify({'error': 'Invalid file path'}), 400

            for candidate in candidates:
                resolved = resolve_existing_path(candidate)
                if resolved:
                    break

        if resolved is None:
            return jsonify({'error': 'File not found'}), 404

        file_path = resolved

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


@bp.route('/api/images')
def get_images():
    from ..const import DATA_DIR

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
            names.append(os.path.basename(strip_data_root(image)))
        return jsonify({
                "success": True,
                "images": images_list,
                "names": names
        })


@bp.route('/api/single_image')
def get_single_image():
    """Resolve a pipeline image name to its rendered figure paths."""
    image_name = request.args.get('image_name')

    if not image_name:
        return jsonify({
            "success": False,
            "error": "Missing 'image_name' query parameter",
        }), 400

    # This endpoint was the one filesystem route that never went through the
    # allowlist, and it had no try/except: an unrecognised image_name raised an
    # unhandled TypeError out of PathHandler and returned a non-JSON 500.
    try:
        from pipeline.path import PathHandler
        from pathlib import Path

        path = PathHandler(image_name, is_pipeline=True)
        image_fullpath = path.processed_images
        parent_path = Path(image_fullpath).parent.parent
        figure_path = parent_path / "figures" / f"{image_name}.jpg"
    except Exception as e:
        current_app.logger.warning("single_image: could not resolve %r: %s", image_name, e)
        return jsonify({
            "success": False,
            "error": "Image not found",
        }), 404

    # Confine the resolved path to the configured data roots, like every other
    # file endpoint. PathHandler derives it from user input, so it is untrusted.
    resolved = resolve_existing_path(str(figure_path))
    if resolved is None:
        return jsonify({
            "success": False,
            "error": "Image not found"
        }), 404

    raw_path = resolved.replace(".jpg", "_raw.jpg")
    images = [resolved]
    if os.path.isfile(raw_path):
        images.append(raw_path)

    names = [os.path.basename(strip_data_root(p)) for p in images]
    return jsonify({
        "success": True,
        "images": images,
        "names": names
    })


@bp.route('/api/image')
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
                filename = strip_data_root(images_list[0])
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
        # resolve_existing_path accepts an absolute path or one relative to any
        # data root, and rejects anything outside the allowlist.
        image_path = resolve_existing_path(filename)
        if image_path is None:
            return jsonify({
                "success": False,
                "error": "Image not found"
            }), 404

        response = send_file(image_path)
        # Rendered figures never change once written.
        response.headers["Cache-Control"] = "private, max-age=86400"
        return response
    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@bp.route('/api/comments', methods=["POST"])
@login_required
def add_comment():
    """Append a comment; needs the shared-password session."""
    return get_comments()


@bp.route('/api/comments', methods=["GET"])
def get_comments():
    """Handle GET and POST requests for comments.

    GET: Retrieve comments for a specific pipeline entry.
    POST: Add a new comment to the comments file.
    """
    # Get file path directly from request
    comments_file = request.args.get('file_path')

    if not comments_file:
        return jsonify({'error': 'Missing file_path parameter'}), 400

    # The path came straight from a query parameter and was passed to
    # makedirs()/open("a") — confine it to the data roots before touching disk.
    resolved = resolve_comments_file(comments_file)
    if resolved is None:
        return jsonify({'error': 'Invalid file path'}), 400
    comments_file = resolved

    if request.method == "POST":
        # Handle adding a new comment
        data = request.json
        if not data:
            return jsonify({"error": "No data provided"}), 400

        missing = [k for k in ("author", "datetime", "comment") if not data.get(k)]
        if missing:
            return jsonify({"error": f"Missing field(s): {', '.join(missing)}"}), 400

        # Newlines would forge extra comment records in the pipe-delimited file.
        def clean(value):
            return str(value).replace("\n", " ").replace("\r", " ").replace("|", "/")

        comment = {
            "author": clean(data["author"]),
            "datetime": clean(data["datetime"]),  # Keep consistent with frontend
            "text": clean(data["comment"]),
        }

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
