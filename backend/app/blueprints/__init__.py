"""The public API blueprint.

``api_bp`` is the blueprint the application registers, exactly as before. The
handlers themselves now live in domain modules (``webapp``, ``system``,
``status``, ``files``, ``qa``, ``scheduler``, and ``..auth``) which are attached
as *nested* blueprints. Nesting matters: a nested blueprint inherits the
parent's ``before_request``/``after_request`` hooks, so the CSP nonce and the
cache/security headers below still apply to every route, and no URL changes.
"""

import base64
import gzip
import os

from flask import Blueprint, g, request

api_bp = Blueprint('pipeline', __name__)

# ---------------------------------------------------------------------------
# Response compression
# ---------------------------------------------------------------------------
# nginx.conf ships with `gzip` commented out, so every response left this host
# uncompressed - a single default QA plot is 2.5 MB of JSON on the wire. The
# payloads are extremely repetitive (RFC-2822 dates, a handful of distinct unit
# and filter names, one exptime repeated 10,739 times), so they compress 7.6x.
#
# Measured on a real /api/plot response (2,552,641 bytes, 10,739 rows):
#   level 1 -> 430,980 (5.9x, 13 ms)   level 6 -> 334,904 (7.6x, 36 ms)
#   level 4 -> 378,211 (6.7x, 24 ms)   level 9 -> 314,568 (8.1x, 80 ms)
# Level 6 is the knee of that curve and matches nginx's own default: 36 ms of
# CPU to avoid shipping 2.2 MB is a trade worth making on any real network.
#
# Doing this in Flask rather than nginx keeps it in this repo, so it deploys
# with the app and needs no root. If nginx gzip is ever switched on it will see
# Content-Encoding already set and leave the body alone.
COMPRESS_LEVEL = int(os.getenv("SDT_COMPRESS_LEVEL", "6"))
# Below ~1 KB the gzip header and the extra round of copying cost more than the
# bytes saved.
COMPRESS_MIN_BYTES = 1024
COMPRESSIBLE_TYPES = (
    "application/json",
    "application/javascript",
    "text/",
    "image/svg+xml",
)


def _should_compress(response):
    """Only compress bodies that are text-shaped, sizeable, and not already encoded."""
    if COMPRESS_LEVEL <= 0:
        return False
    if response.direct_passthrough:
        # A streamed/file response - touching .data here would buffer the whole
        # file into memory, which is exactly what send_file avoids.
        return False
    if response.status_code < 200 or response.status_code >= 300:
        return False
    if "Content-Encoding" in response.headers:
        return False
    mimetype = (response.mimetype or "").lower()
    if not mimetype.startswith(COMPRESSIBLE_TYPES):
        return False
    accepted = request.headers.get("Accept-Encoding", "")
    if "gzip" not in accepted.lower():
        return False
    return response.content_length is not None and response.content_length >= COMPRESS_MIN_BYTES


def compress_response(response):
    """Gzip the body in place. Safe to call unconditionally."""
    if not _should_compress(response):
        # Caches still have to know the body varies by encoding, otherwise a
        # shared cache can hand a gzipped body to a client that cannot read it.
        response.headers.setdefault("Vary", "Accept-Encoding")
        return response

    response.set_data(gzip.compress(response.get_data(), COMPRESS_LEVEL))
    response.headers["Content-Encoding"] = "gzip"
    response.headers["Content-Length"] = str(len(response.get_data()))
    response.headers["Vary"] = "Accept-Encoding"
    return response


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
    # These endpoints reason about their own freshness and ship an ETag, so a
    # blanket no-store would throw away the revalidation they set up. They only
    # keep a Cache-Control they set themselves; if they set none, the usual
    # no-store still applies.
    SELF_CACHED_API_PATHS = ("/api/plot",)
    # Only a successful figure response is cacheable. Without the status check a
    # 404 or a validation 400 from these endpoints would be cached for an hour,
    # so a transient miss would keep serving the error after the file appeared.
    is_immutable = (
        request.path.startswith(IMMUTABLE_API_PATHS)
        and 200 <= response.status_code < 300
    )
    self_cached = (
        request.path.startswith(SELF_CACHED_API_PATHS)
        and "Cache-Control" in response.headers
    )
    if request.path.startswith("/api/") and not is_immutable and not self_cached:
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

    # Last, so that it sees the final body and the headers above are already in
    # place. A 304 carries no body, so this is a no-op for conditional hits.
    return compress_response(response)


# Imported after api_bp exists: the children only need Flask and the utils
# module, so there is no import cycle back through this package.
from ..auth import auth_bp  # noqa: E402
from . import files, qa, scheduler, stale, status, system, webapp  # noqa: E402

for _child in (
    webapp.bp,
    system.bp,
    status.bp,
    files.bp,
    qa.bp,
    scheduler.bp,
    stale.bp,
    auth_bp,
):
    api_bp.register_blueprint(_child)

__all__ = ["api_bp"]
