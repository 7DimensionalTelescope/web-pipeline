"""Time history for the host metrics shown by the System Status Monitor.

``/opt/system-monitor`` refreshes ``/tmp/system_status.json`` every few seconds
but keeps no past values, so the dashboard could only ever answer "what is the
machine doing right now?".  Questions an operator actually has -- did memory
climb through last night's reduction run, was the network saturated while that
batch was slow, how hot did the GPUs get -- need the series, not the sample.

This module keeps that series in a small SQLite file.

**Storage is deliberately not recorded.**  Disk *occupancy* is a slow, mostly
monotonic number that the host monitor already refreshes only once a minute; a
chart of it would be a flat line that says less than the bar already on screen.
Disk *throughput* (the ``io`` block) is a rate and is recorded.

Who writes it
-------------
uWSGI runs five worker processes, so "sample every 10 seconds" cannot simply be
a thread in each of them.  Two mechanisms cooperate:

* A background sampler thread runs in every worker, but only the one that wins
  an ``flock`` on ``<db>.lock`` actually samples.  The lock is held for the
  process's lifetime and released by the kernel when that worker exits, so
  worker recycling (``max-requests``/``reload-on-rss`` in wsgi.ini) hands the
  job to another worker within one poll rather than stopping history.
  This needs ``enable-threads = true`` in wsgi.ini.
* Every ``/api/status`` request also offers a sample.  That alone would only
  produce history while somebody has the dashboard open, so it is a fallback,
  not the design -- but it means the feature still degrades to something useful
  if the thread cannot run.

Both paths write the same row: samples are keyed by a timestamp floored to
``SAMPLE_INTERVAL`` and inserted with ``INSERT OR IGNORE``, so concurrent
writers collapse into one row per slot instead of racing or double-counting.
"""

from __future__ import annotations

import errno
import fcntl
import logging
import os
import sqlite3
import threading
import time
from datetime import datetime
from pathlib import Path

log = logging.getLogger(__name__)

BACKEND_DIR = Path(__file__).resolve().parent.parent

#: Where the history lives.  Kept beside the app rather than in /var/db because
#: uWSGI runs as www-data, which cannot write there.
DB_PATH = os.getenv("SDT_METRICS_DB") or str(BACKEND_DIR / "metrics.sqlite3")

#: One row per this many seconds.  The host monitor refreshes every 5s, so 10s
#: keeps most of the detail.
SAMPLE_INTERVAL = max(1, int(os.getenv("SDT_METRICS_INTERVAL", "10")))

#: How long history is kept.  Measured at the defaults: 30 days is 259k sample
#: rows plus 518k GPU rows, 83 MB on disk including the WAL, and a full 30-day
#: aggregate takes ~490 ms (an hour takes 3.5 ms).  /home has terabytes free,
#: so the cost here is the query, which :data:`CACHE_TTL_MAX` covers.
RETENTION_DAYS = float(os.getenv("SDT_METRICS_RETENTION_DAYS", "30"))

#: A block in system_status.json older than this is stale -- the host monitor
#: has died or wedged -- and is stored as NULL rather than recorded as if it
#: were current.  Generous next to the monitor's 5s cadence.
MAX_BLOCK_AGE = float(os.getenv("SDT_METRICS_MAX_BLOCK_AGE", "120"))

STATUS_FILE = os.getenv("SDT_STATUS_FILE", "/tmp/system_status.json")


def sampler_enabled():
    """Whether to run the background sampler. Set ``SDT_METRICS_SAMPLER=0`` off.

    Read here rather than captured at import: this module is imported during
    test collection, before the suite has had a chance to set the variable, and
    a module constant would have pinned the wrong answer.
    """
    return os.getenv("SDT_METRICS_SAMPLER", "1").lower() not in ("0", "false", "no")


# Guards against every request re-opening the database to discover it has
# nothing to do; the sampler slot has not moved on since the last attempt.
_last_offer_slot = -1
_offer_lock = threading.Lock()

# Which database files have had their schema applied. Keyed by path, not a
# single boolean: DB_PATH is a variable, and a process-wide "yes, done" flag
# would skip the CREATE TABLEs after it changed and then fail every query.
_schema_ready = set()
_schema_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Schema
# ---------------------------------------------------------------------------

_SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS samples (
        ts           INTEGER PRIMARY KEY,
        cpu_percent  REAL,
        mem_percent  REAL,
        mem_used     INTEGER,
        mem_total    INTEGER,
        net_down     REAL,
        net_up       REAL,
        io_read      REAL,
        io_write     REAL
    )
    """,
    # WITHOUT ROWID: the (ts, gpu_index) key *is* the row, and this table is
    # written once per GPU per slot.
    """
    CREATE TABLE IF NOT EXISTS gpu_samples (
        ts           INTEGER NOT NULL,
        gpu_index    INTEGER NOT NULL,
        mem_percent  REAL,
        mem_used     REAL,
        mem_total    REAL,
        temperature  REAL,
        utilization  REAL,
        PRIMARY KEY (ts, gpu_index)
    ) WITHOUT ROWID
    """,
)


def _connect():
    conn = sqlite3.connect(DB_PATH, timeout=5.0)
    # WAL lets the dashboard read while the sampler writes, instead of one
    # blocking the other for the duration of the transaction.
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


def _ensure_schema(conn, path=None):
    path = path or DB_PATH
    if path in _schema_ready:
        return
    with _schema_lock:
        for statement in _SCHEMA:
            conn.execute(statement)
        conn.commit()
        _schema_ready.add(path)


def _reset_schema_cache():
    """Tests point :data:`DB_PATH` at a fresh file between cases.

    Also clears the two rate-limit guards, so a case does not silently skip its
    write or its sweep because an earlier one happened to land in the same
    slot / hour.
    """
    global _last_offer_slot, _prune_due
    _schema_ready.clear()
    _last_offer_slot = -1
    _prune_due = 0.0
    clear_history_cache()


# ---------------------------------------------------------------------------
# Reading the host monitor's file
# ---------------------------------------------------------------------------


def read_status_file(path=None):
    """The host monitor's latest snapshot, or ``{}`` if it is missing/corrupt."""
    import json

    try:
        with open(path or STATUS_FILE, "r") as handle:
            return json.load(handle)
    except (FileNotFoundError, PermissionError, json.JSONDecodeError, OSError):
        return {}


def _block_age(block, now):
    """Seconds since ``block`` was measured, or None if it carries no timestamp.

    The monitor writes local wall-clock strings ("2026-08-23 18:31:19"), which
    is what ``datetime.strptime`` + ``.timestamp()`` interprets them as.
    """
    stamp = (block or {}).get("timestamp")
    if not stamp:
        return None
    try:
        measured = datetime.strptime(str(stamp), "%Y-%m-%d %H:%M:%S").timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return now - measured


def _fresh(status, key, now):
    """The named block if it was measured recently enough to be worth storing.

    A block with no usable timestamp is taken at face value: the alternative is
    discarding a metric because the monitor's format changed, which would look
    identical to the machine being idle.
    """
    block = (status or {}).get(key)
    if not isinstance(block, dict):
        return None
    age = _block_age(block, now)
    if age is not None and age > MAX_BLOCK_AGE:
        return None
    return block


def _number(value):
    """A float, or None for anything that is not a finite number.

    ``bool`` is excluded on purpose -- ``isinstance(True, int)`` is True, and
    storing 1.0 for a metric that came back as ``True`` would be a silent lie.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if value != value or value in (float("inf"), float("-inf")):  # NaN / inf
        return None
    return float(value)


def sample_from_status(status, now=None):
    """Turn a monitor snapshot into ``(ts, row, gpu_rows)``.

    ``ts`` is floored to :data:`SAMPLE_INTERVAL` so that concurrent writers
    produce the same key and collapse into one row.  Returns ``None`` when the
    snapshot has nothing recordable -- an empty file, or every block stale.
    """
    now = time.time() if now is None else now
    ts = int(now) // SAMPLE_INTERVAL * SAMPLE_INTERVAL

    cpu = _fresh(status, "cpu", now) or {}
    memory = _fresh(status, "memory", now) or {}
    network = _fresh(status, "network", now) or {}
    io = _fresh(status, "io", now) or {}
    gpu = _fresh(status, "gpu", now) or {}

    row = {
        "cpu_percent": _number(cpu.get("percent")),
        "mem_percent": _number(memory.get("percent")),
        "mem_used": _number(memory.get("used")),
        "mem_total": _number(memory.get("total")),
        "net_down": _number(network.get("download_speed")),
        "net_up": _number(network.get("upload_speed")),
        "io_read": _number(io.get("read_speed")),
        "io_write": _number(io.get("write_speed")),
    }

    gpu_rows = []
    for position, card in enumerate(gpu.get("info") or []):
        if not isinstance(card, dict):
            continue
        index = card.get("index")
        index = int(index) if isinstance(index, int) and not isinstance(index, bool) else position
        used = _number(card.get("used"))
        total = _number(card.get("total"))
        gpu_rows.append(
            {
                "gpu_index": index,
                "mem_used": used,
                "mem_total": total,
                "mem_percent": (used / total * 100.0) if used is not None and total else None,
                "temperature": _number(card.get("temperature")),
                "utilization": _number(card.get("utilization")),
            }
        )

    if not gpu_rows and all(value is None for value in row.values()):
        return None
    return ts, row, gpu_rows


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def record(status, now=None):
    """Store one sample.  Returns the slot timestamp, or None if nothing was
    recordable.  Never raises -- history is a nicety, and losing a sample must
    not take /api/status down with it."""
    try:
        parsed = sample_from_status(status, now=now)
        if parsed is None:
            return None
        ts, row, gpu_rows = parsed
        conn = _connect()
        try:
            _ensure_schema(conn)
            conn.execute(
                """
                INSERT OR IGNORE INTO samples
                    (ts, cpu_percent, mem_percent, mem_used, mem_total,
                     net_down, net_up, io_read, io_write)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    ts,
                    row["cpu_percent"],
                    row["mem_percent"],
                    row["mem_used"],
                    row["mem_total"],
                    row["net_down"],
                    row["net_up"],
                    row["io_read"],
                    row["io_write"],
                ),
            )
            if gpu_rows:
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO gpu_samples
                        (ts, gpu_index, mem_percent, mem_used, mem_total,
                         temperature, utilization)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        (
                            ts,
                            card["gpu_index"],
                            card["mem_percent"],
                            card["mem_used"],
                            card["mem_total"],
                            card["temperature"],
                            card["utilization"],
                        )
                        for card in gpu_rows
                    ],
                )
            conn.commit()
            return ts
        finally:
            conn.close()
    except Exception:  # pragma: no cover - defensive
        log.exception("metrics_history.record")
        return None


def offer(status=None, now=None):
    """Record a sample if this slot has not been written by this process yet.

    Called from ``/api/status`` on every poll.  The slot check keeps a page
    full of clients from opening the database dozens of times a second; the
    ``INSERT OR IGNORE`` in :func:`record` handles the other four workers.
    """
    global _last_offer_slot
    now = time.time() if now is None else now
    slot = int(now) // SAMPLE_INTERVAL
    with _offer_lock:
        if slot == _last_offer_slot:
            return None
        _last_offer_slot = slot
    written = record(read_status_file() if status is None else status, now=now)
    maybe_prune()
    return written


#: When the retention sweep may next run, on ``time.monotonic``'s clock.
_prune_due = 0.0
_prune_lock = threading.Lock()
PRUNE_EVERY = 3600.0


def maybe_prune():
    """Run the retention sweep at most hourly.  Never raises.

    Called from both writers.  Hanging it off the sampler alone would mean that
    on a host where the thread cannot run -- ``enable-threads`` missing from
    wsgi.ini, say -- samples would still accumulate through ``/api/status`` but
    nothing would ever delete them.
    """
    global _prune_due
    now = time.monotonic()
    with _prune_lock:
        if now < _prune_due:
            return False
        _prune_due = now + PRUNE_EVERY
    try:
        prune()
        return True
    except Exception:  # pragma: no cover - defensive
        log.exception("metrics_history.prune")
        return False


def prune(before=None):
    """Drop samples older than the retention window.  Returns rows deleted."""
    cutoff = int(time.time() - RETENTION_DAYS * 86400) if before is None else int(before)
    conn = _connect()
    try:
        _ensure_schema(conn)
        deleted = conn.execute("DELETE FROM samples WHERE ts < ?", (cutoff,)).rowcount
        conn.execute("DELETE FROM gpu_samples WHERE ts < ?", (cutoff,))
        conn.commit()
        return deleted
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------

#: Column -> (chart label, unit).  Order is the order the dashboard draws them.
METRIC_META = (
    ("cpu_percent", "CPU", "%"),
    ("mem_percent", "Memory", "%"),
    ("net_down", "Download", "Mbps"),
    ("net_up", "Upload", "Mbps"),
    ("io_read", "Read", "Mbps"),
    ("io_write", "Write", "Mbps"),
)

GPU_METRIC_META = (
    ("utilization", "Utilization", "%"),
    ("mem_percent", "GPU Memory", "%"),
    ("temperature", "Temperature", "°C"),
)


def bucket_seconds_for(start, end, points):
    """The coarsest bucket that still yields at most ``points`` of them.

    Always a whole multiple of :data:`SAMPLE_INTERVAL`, so a bucket holds a
    whole number of samples and no bucket is systematically lighter than its
    neighbours.
    """
    span = max(1, int(end) - int(start))
    points = max(1, int(points))
    raw = span / points
    multiples = max(1, -(-raw // SAMPLE_INTERVAL))  # ceil
    return int(multiples * SAMPLE_INTERVAL)


def _series(rows, offset):
    """``[[ts_ms, avg, max], ...]`` for one column, skipping empty buckets.

    A bucket where every sample was NULL (the monitor was down, or that block
    was stale) is left out entirely rather than plotted as zero -- a gap in the
    line is the honest rendering of "we do not know".
    """
    points = []
    for row in rows:
        average = row[offset]
        if average is None:
            continue
        points.append([row[0] * 1000, round(average, 3), round(row[offset + 1], 3)])
    return points


# A wide range is expensive to aggregate (~490 ms for 30 days) and barely
# changes between requests, because one of its buckets is 2.4 hours wide. The
# TTL therefore scales with the bucket: a 1-hour view is cached for 5 seconds,
# a 30-day view for a minute. A single viewer polling once a minute mostly
# misses this; its job is to stop N open dashboards from each running the same
# aggregate. Bounded above so no view can go visibly stale.
CACHE_TTL_MIN = 5.0
CACHE_TTL_MAX = 60.0

_history_cache = {}  # (db_path, start, end, bucket) -> (expires_at, payload)
_history_cache_lock = threading.Lock()


def clear_history_cache():
    with _history_cache_lock:
        _history_cache.clear()


def _cache_ttl(bucket):
    return min(CACHE_TTL_MAX, max(CACHE_TTL_MIN, bucket / 2.0))


def history(start, end, points=300):
    """Bucketed history between ``start`` and ``end`` (Unix seconds).

    Each point is ``[timestamp_ms, mean, peak]``.  The peak is carried because
    the mean of a five-minute bucket hides exactly the spikes an operator is
    looking for: a core pegged for 20 seconds vanishes into a 3% average.
    """
    start, end = int(start), int(end)
    bucket = bucket_seconds_for(start, end, points)

    # Keyed on the bucket-aligned window, not the raw one: consecutive polls
    # differ by a few seconds but land on the same buckets, so an unaligned key
    # would miss every time and cache nothing.
    key = (DB_PATH, start // bucket, end // bucket, bucket)
    now = time.monotonic()
    with _history_cache_lock:
        entry = _history_cache.get(key)
        if entry is not None and entry[0] > now:
            return entry[1]

    conn = _connect()
    try:
        _ensure_schema(conn)
        columns = ", ".join(
            f"AVG({name}), MAX({name})" for name, _label, _unit in METRIC_META
        )
        rows = conn.execute(
            f"""
            SELECT (ts / ?) * ? AS bucket, {columns}
            FROM samples
            WHERE ts >= ? AND ts <= ?
            GROUP BY bucket
            ORDER BY bucket
            """,
            (bucket, bucket, start, end),
        ).fetchall()

        gpu_columns = ", ".join(
            f"AVG({name}), MAX({name})" for name, _label, _unit in GPU_METRIC_META
        )
        gpu_rows = conn.execute(
            f"""
            SELECT (ts / ?) * ? AS bucket, gpu_index, {gpu_columns}
            FROM gpu_samples
            WHERE ts >= ? AND ts <= ?
            GROUP BY bucket, gpu_index
            ORDER BY gpu_index, bucket
            """,
            (bucket, bucket, start, end),
        ).fetchall()
    finally:
        conn.close()

    metrics = {}
    for position, (name, label, unit) in enumerate(METRIC_META):
        metrics[name] = {
            "label": label,
            "unit": unit,
            "points": _series(rows, 1 + position * 2),
        }

    by_gpu = {}
    for row in gpu_rows:
        by_gpu.setdefault(row[1], []).append(row)

    gpus = []
    for index in sorted(by_gpu):
        card = {"index": index, "metrics": {}}
        for position, (name, label, unit) in enumerate(GPU_METRIC_META):
            card["metrics"][name] = {
                "label": label,
                "unit": unit,
                # Column 0 is the bucket, 1 is gpu_index, so the pairs start at 2.
                "points": _series(by_gpu[index], 2 + position * 2),
            }
        gpus.append(card)

    payload = {
        "start": start * 1000,
        "end": end * 1000,
        "bucket_seconds": bucket,
        "sample_interval": SAMPLE_INTERVAL,
        "retention_days": RETENTION_DAYS,
        "metrics": metrics,
        "gpus": gpus,
    }

    with _history_cache_lock:
        _history_cache[key] = (now + _cache_ttl(bucket), payload)
        # One entry per (range, bucket) a client can ask for, so this is small
        # by construction -- but a hand-typed `points` makes the key space open,
        # so it still needs a ceiling.
        if len(_history_cache) > 64:
            for stale in [k for k, (expiry, _) in _history_cache.items() if expiry <= now]:
                del _history_cache[stale]
            while len(_history_cache) > 64:
                _history_cache.pop(next(iter(_history_cache)))

    return payload


# ---------------------------------------------------------------------------
# The sampler
# ---------------------------------------------------------------------------

_sampler_started = False
_sampler_lock = threading.Lock()
_lock_handle = None  # kept alive for the process's lifetime; closing frees the flock


def _acquire_leadership():
    """Try to become the one process that samples.  Returns True if we are it.

    ``flock`` is used rather than a pid file because the kernel releases it when
    the holder dies, however it dies -- a worker killed by ``reload-on-rss``
    leaves no stale marker for the next one to trip over.
    """
    global _lock_handle
    if _lock_handle is not None:
        return True
    try:
        handle = os.open(DB_PATH + ".lock", os.O_CREAT | os.O_RDWR, 0o664)
    except OSError:
        return False
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        os.close(handle)
        if exc.errno not in (errno.EACCES, errno.EAGAIN):  # pragma: no cover
            log.debug("metrics sampler could not take the lock: %s", exc)
        return False
    _lock_handle = handle
    return True


def _sampler_loop(stop_event):
    while not stop_event.is_set():
        try:
            if _acquire_leadership():
                record(read_status_file())
                maybe_prune()
        except Exception:  # pragma: no cover - the loop must outlive any one failure
            log.exception("metrics sampler")
        # A follower polls at the same cadence, so leadership moves within one
        # interval of the leader exiting.
        stop_event.wait(SAMPLE_INTERVAL)


def start_sampler():
    """Start the background sampler.  Idempotent; safe to call per worker.

    Needs ``enable-threads = true`` in wsgi.ini -- uWSGI does not run Python
    threads without it.  If the thread never runs, ``/api/status`` still offers
    samples on each poll, so history degrades to "recorded while watched"
    rather than disappearing.
    """
    global _sampler_started
    if not sampler_enabled():
        return None
    with _sampler_lock:
        if _sampler_started:
            return None
        stop_event = threading.Event()
        thread = threading.Thread(
            target=_sampler_loop,
            args=(stop_event,),
            name="metrics-sampler",
            daemon=True,
        )
        thread.start()
        _sampler_started = True
        return thread
