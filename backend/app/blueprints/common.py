"""Shared state for the API blueprints.

Everything here used to live at the top of ``routes.py``. It is kept in one
place so that the domain modules stay free of cross-imports and so that tests
have a single patch target for the database accessor
(``app.blueprints.common.get_db``).
"""

from datetime import timezone, timedelta

from ..database import get_database_handler, get_image_qa_grouped  # noqa: F401

# KST timezone (UTC+9)
KST = timezone(timedelta(hours=9))

GROUP_LIMIT = 14

# DatabaseHandler opens a connection pool on construction; building one per
# request was the single largest source of latency on the status endpoints.
get_db = get_database_handler

# Re-exported above rather than imported directly by ``qa`` so that every route
# reaches the database through this module. It is the single patch target the
# tests replace, and calling it directly would make an ordinary unit test open a
# connection to the production database.
__all__ = ["KST", "GROUP_LIMIT", "get_db", "get_image_qa_grouped"]
