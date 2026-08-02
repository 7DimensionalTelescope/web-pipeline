"""Backwards-compatible re-export of the API blueprint.

The 24 handlers that used to live here now sit in :mod:`app.blueprints`, split
by domain -- ``webapp`` (SPA + bundle), ``system`` (host/service telemetry),
``status`` (per-night processing status), ``files`` (path-checked filesystem
reads), ``qa`` (plots and QA configs), ``scheduler`` (the queue) -- plus
:mod:`app.auth` for the password/session endpoint. Every URL, method and
response body survived that move unchanged; see ``app/blueprints/__init__.py``
for why the split uses nested blueprints.

This module stays so that ``from .routes import api_bp`` keeps working.

Note for tests: the shared database accessor moved to
``app.blueprints.common.get_db``. Patch it there -- the route modules call
``common.get_db()`` rather than holding their own reference, so one patch
covers every endpoint. It is deliberately *not* re-exported here: a stale
``monkeypatch.setattr("app.routes.get_db", ...)`` should fail loudly rather
than silently let a test talk to the production database.
"""

from .blueprints import api_bp

__all__ = ["api_bp"]
