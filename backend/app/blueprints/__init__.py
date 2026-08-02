"""The public API blueprint.

``api_bp`` is the blueprint the application registers, exactly as before. The
handlers themselves now live in domain modules (``webapp``, ``system``,
``status``, ``files``, ``qa``, ``scheduler``, and ``..auth``) which are attached
as *nested* blueprints. Nesting matters: a nested blueprint inherits the
parent's ``before_request``/``after_request`` hooks, so the CSP nonce and the
cache/security headers below still apply to every route, and no URL changes.
"""

import base64
import os

from flask import Blueprint, g, request

api_bp = Blueprint('pipeline', __name__)


def generate_nonce():
    g.nonce = base64.b64encode(os.urandom(16)).decode("ascii")


@api_bp.before_request
def set_nonce():
    generate_nonce()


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

    # Only API responses must never be cached. Hashed static bundles and the
    # image endpoint are immutable, so no-store there just re-downloads
    # megabytes on every navigation.
    IMMUTABLE_API_PATHS = ("/api/image", "/api/single_image")
    # Only a successful figure response is cacheable. Without the status check a
    # 404 or a validation 400 from these endpoints would be cached for an hour,
    # so a transient miss would keep serving the error after the file appeared.
    is_immutable = (
        request.path.startswith(IMMUTABLE_API_PATHS)
        and 200 <= response.status_code < 300
    )
    if request.path.startswith("/api/") and not is_immutable:
        response.headers["Cache-Control"] = "no-store"
    elif "Cache-Control" not in response.headers:
        response.headers["Cache-Control"] = "public, max-age=3600"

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


# Imported after api_bp exists: the children only need Flask and the utils
# module, so there is no import cycle back through this package.
from ..auth import auth_bp  # noqa: E402
from . import files, qa, scheduler, status, system, webapp  # noqa: E402

for _child in (
    webapp.bp,
    system.bp,
    status.bp,
    files.bp,
    qa.bp,
    scheduler.bp,
    auth_bp,
):
    api_bp.register_blueprint(_child)

__all__ = ["api_bp"]
