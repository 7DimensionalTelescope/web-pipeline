"""Serving the built React app: the SPA entry point and its static bundle."""

import os

from flask import Blueprint, current_app, g, make_response, send_from_directory

bp = Blueprint('webapp', __name__)


@bp.route('/')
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


@bp.route('/static/<path:filename>')
def static_files(filename):
    return send_from_directory(os.path.join(current_app.static_folder, "static"), filename)
