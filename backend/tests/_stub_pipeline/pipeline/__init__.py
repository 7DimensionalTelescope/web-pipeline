"""Stand-in for the internal, unpublished ``pipeline`` package.

The real package lives at /home/7dt/pipeline on the observatory hosts and is
not on PyPI, so CI cannot install it. ``tests/conftest.py`` only puts this
stub on sys.path when the real package cannot be imported.

Everything here is deliberately inert: anything that would talk to the
production PostgreSQL database raises instead of returning fake data, so a
test that accidentally depends on the database fails loudly rather than
passing against a fabricated answer.
"""

STUB = True
