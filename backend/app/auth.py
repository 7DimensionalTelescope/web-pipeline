"""Personal accounts, sessions and roles.

Accounts live in one JSON file (``SDT_USERS_FILE``, default ``users.json``
beside ``.env``) written only by ``backend/manage_users.py``: user name ->
``{"hash": werkzeug password hash, "role": "member" | "operator"}``. The site
only reads it, again whenever its inode, mtime or ctime changes, so every worker sees
a removed account or a changed role from its next request.

* ``POST /api/validate-password`` takes ``{username, password}`` and writes
  ``user``, ``key`` (a short digest of the account's hash) and
  ``authenticated_at`` into the signed session cookie.
* ``GET /api/session`` tells the frontend who is logged in; ``POST
  /api/logout`` ends the session.
* ``@role_required('member' | 'operator')`` answers 401 without a session and
  403 when the account's role does not reach.
* The login endpoint is throttled per client address.

The signing key comes from ``SDT_SECRET_KEY`` in the environment (``.env`` is
loaded by ``config.py``). There is deliberately no default: a hard-coded or
generated-per-worker key would either be public or would log every user out
whenever uWSGI recycled a process.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from collections import deque
from functools import wraps
from urllib.parse import urlsplit

from flask import Blueprint, current_app, jsonify, request, session
from werkzeug.security import check_password_hash, generate_password_hash

auth_bp = Blueprint('auth', __name__)

#: In increasing order of what they may do.
ROLES = ('member', 'operator')
DEFAULT_USERS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'users.json')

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


_accounts_cache = (None, {})  # ((path, inode, mtime_ns, ctime_ns), accounts)

# An unknown name is checked against this so that it costs what a wrong password costs.
_DUMMY_HASH = generate_password_hash(secrets.token_urlsafe(16))


def load_accounts() -> dict:
    """Accounts of the user file; empty when it is missing, empty or unreadable."""
    global _accounts_cache
    path = os.getenv('SDT_USERS_FILE') or DEFAULT_USERS_FILE
    try:
        st = os.stat(path)
    except FileNotFoundError:
        return {}
    except OSError:
        current_app.logger.warning("cannot read the user file %s", path)
        return {}
    # ctime as well: a chmod or chgrp that makes the file readable changes neither inode nor mtime.
    key = (path, st.st_ino, st.st_mtime_ns, st.st_ctime_ns)
    if _accounts_cache[0] == key:
        return _accounts_cache[1]
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
        data = json.loads(text) if text.strip() else {}
    except (OSError, ValueError) as err:
        # Once per change of the file, not on every request.
        current_app.logger.warning("cannot read the user file %s: %s", path, type(err).__name__)
        data = {}
    accounts = {
        name: entry for name, entry in data.items()
        if isinstance(entry, dict) and isinstance(entry.get('hash'), str) and entry.get('role') in ROLES
    } if isinstance(data, dict) else {}
    _accounts_cache = (key, accounts)
    return accounts


def hash_digest(hash_: str) -> str:
    """Short digest of an account's hash for the session: a new password or a re-created account ends old sessions."""
    return hashlib.sha256(hash_.encode()).hexdigest()[:16]


def current_account():
    """``(user, role)`` of the session, or None."""
    user = session.get('user')
    # Absolute limit from login: Flask re-signs a permanent session on every response.
    at = session.get('authenticated_at')
    if not (isinstance(user, str) and isinstance(at, int)
            and 0 <= time.time() - at < current_app.permanent_session_lifetime.total_seconds()):
        return None
    account = load_accounts().get(user)
    if not account or not hmac.compare_digest(str(session.get('key', '')), hash_digest(account['hash'])):
        return None
    return user, account['role']


def _cross_origin() -> bool:
    """True when a browser says the request comes from another origin.

    Same-origin script (Wiki.js at /, ToO at /too) is not caught by this.
    """
    site = request.headers.get("Sec-Fetch-Site")
    if site is not None and site not in ("same-origin", "none"):
        return True
    origin = request.headers.get("Origin")
    return origin is not None and urlsplit(origin).netloc != request.host


def _cross_origin_refusal():
    if request.method not in ("GET", "HEAD", "OPTIONS") and _cross_origin():
        return jsonify({'success': False, 'error': 'Cross-origin request refused.'}), 403
    return None


def role_required(role):
    """401 without a session, 403 when the account's role is below ``role``; operator actions are logged."""

    def decorator(view):
        @wraps(view)
        def wrapped(*args, **kwargs):
            refusal = _cross_origin_refusal()
            if refusal:
                return refusal
            account = current_account()
            if account is None:
                return jsonify({
                    'success': False,
                    'authenticated': False,
                    'error': 'Log in to do this.',
                }), 401
            user, user_role = account
            if ROLES.index(user_role) < ROLES.index(role):
                return jsonify({
                    'success': False,
                    'authenticated': True,
                    'error': f'Your role ({user_role}) does not allow this.',
                }), 403
            if role != 'operator':
                return view(*args, **kwargs)
            status = 500
            try:
                response = current_app.make_response(view(*args, **kwargs))
                status = response.status_code
                return response
            finally:
                current_app.logger.info(
                    "operator action: user=%s action=%s index=%r status=%s",
                    user, request.path, request.args.get('index'), status,
                )

        return wrapped

    return decorator


@auth_bp.route('/api/validate-password', methods=['POST'])
def validate_password():
    refusal = _cross_origin_refusal()
    if refusal:
        return refusal
    client = _client_id()
    allowed, retry_after = _password_throttle.check(client)
    if not allowed:
        response = jsonify({
            'success': False,
            'error': 'Too many login attempts. Try again later.',
        })
        response.headers['Retry-After'] = str(retry_after)
        return response, 429

    accounts = load_accounts()
    if not accounts:
        return jsonify({
            'success': False,
            'error': 'No accounts are set up on this server. Create one on the host with backend/manage_users.py.',
        }), 503

    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        data = {}
    # Body only: a query-string password lands in the nginx and uWSGI request logs.
    username = data.get('username') if isinstance(data.get('username'), str) else ''
    password = data.get('password') if isinstance(data.get('password'), str) else ''
    account = accounts.get(username)
    try:
        matched = check_password_hash(account['hash'] if account else _DUMMY_HASH, password)
    except ValueError:
        current_app.logger.warning("the user file holds an unusable hash for %r", username[:64])
        matched = False
    if matched and account is not None:
        # Start from a clean session so nothing survives from a previous login.
        session.clear()
        session['user'] = username
        session['key'] = hash_digest(account['hash'])
        session['authenticated_at'] = int(time.time())
        session.permanent = True
        current_app.logger.info("login: user=%s from %s", username, client)
        return jsonify({'success': True, 'user': username, 'role': account['role']}), 200

    current_app.logger.info("failed login: user=%r from %s", username[:64], client)
    session.clear()
    return jsonify({'success': False, 'error': 'Wrong user name or password.'}), 401


@auth_bp.route('/api/session', methods=['GET'])
def get_session():
    account = current_account()
    return jsonify({
        'authenticated': account is not None,
        'user': account[0] if account else None,
        'role': account[1] if account else None,
    })


@auth_bp.route('/api/logout', methods=['POST'])
def logout():
    refusal = _cross_origin_refusal()
    if refusal:
        return refusal
    session.clear()
    return jsonify({'success': True})
