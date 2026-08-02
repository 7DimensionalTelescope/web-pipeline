"""Shared state for the API blueprints.

Everything here used to live at the top of ``routes.py``. It is kept in one
place so that the domain modules stay free of cross-imports and so that tests
have a single patch target for the database accessor
(``app.blueprints.common.get_db``).
"""

from datetime import timezone, timedelta

from ..database import get_database_handler

# KST timezone (UTC+9)
KST = timezone(timedelta(hours=9))

GROUP_LIMIT = 14

# DatabaseHandler opens a connection pool on construction; building one per
# request was the single largest source of latency on the status endpoints.
get_db = get_database_handler
