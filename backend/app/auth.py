"""Session authentication for the destructive scheduler endpoints.

Until now the shared password was checked *in the browser*: ``PasswordForm``
POSTed to ``/api/validate-password``, the server answered ``{"valid": true}``
and then threw the result away. Nothing was issued, and nothing was required
afterwards, so ``curl -X POST .../api/remove-task?index=42`` deleted a queue
entry for anybody who knew the URL.

What happens now:

* ``/api/validate-password`` still takes the same body and still answers with
  the same ``{"valid": ...}`` shape, but a successful check now writes a signed
  Flask session cookie.
* ``@login_required`` rejects a request without that cookie with ``401``.
* The password endpoint is throttled per client so the shared secret cannot be
  brute-forced at wire speed.

The signing key comes from ``SDT_SECRET_KEY`` in the environment (``.env`` is
loaded by ``config.py``). There is deliberately no default: a hard-coded or
generated-per-worker key would either be public or would log every user out
whenever uWSGI recycled a process.
"""

from __future__ import annotations

import hmac
import os
import threading
import time
from collections import deque
from functools import wraps
from urllib.parse import urlsplit

from flask import Blueprint, current_app, jsonify, request, session

auth_bp = Blueprint('auth', __name__)

#: Marker written into the signed session cookie once the password is accepted.
SESSION_AUTH_KEY = "sdt_authenticated"

#: Sliding window for the password endpoint, per client address.
PASSWORD_ATTEMPT_WINDOW = 300.0  # seconds
PASSWORD_ATTEMPT_LIMIT = 10      # attempts per window


class _SecretKeyMissing(RuntimeError):
    """Raised at startup when SDT_SECRET_KEY is not configured."""


def load_secret_key() -> str:
    """Return the Flask signing key, or explain loudly why we cannot start.

    Called from :func:`app.create_app`. Failing here is intentional: booting
    without a key would silently hand out sessions that anybody could forge.
    """
    key = os.getenv("SDT_SECRET_KEY") or ""
    if not key.strip():
        raise _SecretKeyMissing(
            "SDT_SECRET_KEY is not set. The API signs its session cookies with "
            "it, so the server refuses to start without one. Add a random value "
            "to backend/.env, e.g.\n"
            "    SDT_SECRET_KEY=$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')\n"
            "Keep it out of version control; changing it logs everybody out."
        )
    return key


def _client_id() -> str:
    """Client identity for throttling.

    nginx passes the real peer as REMOTE_ADDR (uwsgi_params) and nothing sits in
    front of it; X-Forwarded-For is whatever the client chose to send.
    """
    return request.remote_addr or "unknown"


class _AttemptThrottle:
    """In-process sliding-window counter.

    uWSGI runs several worker processes, so the effective limit is this value
    times the worker count. That is fine for the purpose here (turning an
    offline-speed brute force into a pointless one); it is not a distributed
    rate limiter.
    """

    def __init__(self, limit: int, window: float):
        self.limit = limit
        self.window = window
        self._hits: dict[str, deque] = {}
        self._lock = threading.Lock()

    def check(self, key: str):
        """Record an attempt. Returns ``(allowed, retry_after_seconds)``."""
        now = time.monotonic()
        with self._lock:
            hits = self._hits.get(key)
            if hits is None:
                hits = self._hits[key] = deque()
            while hits and now - hits[0] > self.window:
                hits.popleft()

            # Drop windows that have gone quiet so a long-lived worker does not
            # accumulate an entry per address it has ever seen.
            if len(self._hits) > 1024:
                for stale_key in [
                    k for k, v in self._hits.items() if not v or now - v[-1] > self.window
                ]:
                    if stale_key != key:
                        del self._hits[stale_key]

            if len(hits) >= self.limit:
                return False, max(1, int(self.window - (now - hits[0])))

            hits.append(now)
            return True, 0

    def reset(self, key: str) -> None:
        with self._lock:
            self._hits.pop(key, None)


_password_throttle = _AttemptThrottle(PASSWORD_ATTEMPT_LIMIT, PASSWORD_ATTEMPT_WINDOW)


def is_authenticated() -> bool:
    if not session.get(SESSION_AUTH_KEY):
        return False
    # Absolute limit from login: Flask re-signs a permanent session on every response.
    at = session.get('authenticated_at')
    return isinstance(at, int) and (
        0 <= time.time() - at < current_app.permanent_session_lifetime.total_seconds()
    )


def _cross_origin() -> bool:
    """True when a browser says the request comes from another origin.

    Same-origin script (Wiki.js at /, ToO at /too) is not caught by this.
    """
    site = request.headers.get("Sec-Fetch-Site")
    if site is not None and site not in ("same-origin", "none"):
        return True
    origin = request.headers.get("Origin")
    return origin is not None and urlsplit(origin).netloc != request.host


def login_required(view):
    """Reject unauthenticated callers with a 401 and a JSON body.

    A JSON 401 (rather than Flask's HTML error page) so the React client can
    react to it, and so a stale tab can tell "log in again" apart from a real
    failure.
    """

    @wraps(view)
    def wrapped(*args, **kwargs):
        if request.method not in ("GET", "HEAD", "OPTIONS") and _cross_origin():
            return jsonify({'success': False, 'error': 'Cross-origin request refused.'}), 403
        if not is_authenticated():
            return jsonify({
                'success': False,
                'authenticated': False,
                'error': 'Authentication required. POST the shared password to '
                         '/api/validate-password first.',
            }), 401
        return view(*args, **kwargs)

    return wrapped


@auth_bp.route('/api/validate-password', methods=['POST'])
def validate_password():
    client = _client_id()
    allowed, retry_after = _password_throttle.check(client)
    if not allowed:
        response = jsonify({
            'valid': False,
            'error': 'Too many password attempts. Try again later.',
        })
        response.headers['Retry-After'] = str(retry_after)
        return response, 429

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        data = {}
    # Body only: a query-string password lands in the nginx and uWSGI request logs.
    password = data.get('password')
    valid_password = os.getenv("SDT_ACCESS_PASSWORD")

    if not valid_password:
        # Previously an unset SDT_ACCESS_PASSWORD compared equal to a missing
        # "password" field (None == None), which authenticated everyone.
        return jsonify({
            'valid': False,
            'error': 'Server access password is not configured.',
        }), 500

    if isinstance(password, str) and hmac.compare_digest(password, valid_password):
        # Start from a clean session so nothing survives from a previous login.
        session.clear()
        session[SESSION_AUTH_KEY] = True
        session['authenticated_at'] = int(time.time())
        session.permanent = True
        _password_throttle.reset(client)
        return jsonify({'valid': True}), 200

    session.pop(SESSION_AUTH_KEY, None)
    return jsonify({'valid': False}), 401
