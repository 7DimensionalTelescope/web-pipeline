"""Sandbox for tests and the dev server: block writes, sqlite, subprocess and network outside allowed roots.

Installed by tests/conftest.py whenever the stub pipeline is in use, and by
devserver.py. It is a Python audit hook, so it sees what the app does through
the standard library (open, os.mkdir, sqlite3.connect, socket, subprocess);
code in C extensions that does its own I/O (libpq) is refused separately.
"""

import os
import sys

# Production files that must not even be read: the live scheduler queue lives here.
FORBIDDEN_PREFIXES = ("/var/db/",)

_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC
_PATH_WRITE_EVENTS = frozenset({
    "os.mkdir", "os.rename", "os.remove", "os.rmdir", "os.chmod", "os.chown",
    "os.symlink", "os.link", "os.truncate", "os.utime", "os.mkfifo", "os.mknod",
    "os.setxattr", "os.removexattr", "shutil.copyfile", "shutil.copymode",
    "shutil.copystat", "shutil.copytree", "shutil.move", "shutil.rmtree", "shutil.chown",
})
_ALWAYS_BLOCKED = frozenset({
    "subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn",
    "os.fork", "os.forkpty", "os.kill", "os.killpg", "pty.spawn",
    "socket.connect", "socket.sendto", "socket.sendmsg",
    "smtplib.connect", "ftplib.connect", "http.client.connect", "urllib.Request",
})
_LOOPBACK = ("127.0.0.1", "::1", "localhost")

blocked = []
_roots = []
_allow_listen = [False]


class GuardBlocked(PermissionError):
    pass


def _real(path):
    try:
        return os.path.realpath(os.fsdecode(path))
    except (TypeError, ValueError):
        return ""


def _allowed(path):
    real = _real(path)
    if not real or real.startswith(FORBIDDEN_PREFIXES):
        return False
    return any(real == root or real.startswith(root + os.sep) for root in _roots)


def _block(event, detail):
    message = f"{event}: {detail}"[:300]
    blocked.append(message)
    raise GuardBlocked(f"devguard blocked {message}")


def _sqlite_target(database):
    name = os.fsdecode(database) if isinstance(database, (str, bytes, os.PathLike)) else ""
    if name.startswith("file:"):
        name = name[5:].split("?", 1)[0]
    return name


def _hook(event, args):
    if event == "open":
        path, mode, flags = (tuple(args) + (None, None, None))[:3]
        if path is None or isinstance(path, int):
            return
        real = _real(path)
        if real.startswith(FORBIDDEN_PREFIXES):
            _block("open-forbidden", real)
        writing = bool(flags & _WRITE_FLAGS) if isinstance(flags, int) else (
            isinstance(mode, str) and any(c in mode for c in "wax+"))
        if writing and real != os.devnull and not _allowed(path):
            _block("open-for-write", real)
    elif event == "sqlite3.connect":
        name = _sqlite_target(args[0] if args else None)
        if name in ("", ":memory:") or name.startswith(":memory:"):
            return
        if not _allowed(name):
            _block("sqlite3.connect", name)
    elif event in _PATH_WRITE_EVENTS:
        targets = [a for a in args if isinstance(a, (str, bytes, os.PathLike))]
        if event == "os.mkdir" and targets and os.path.isdir(targets[0]):
            return  # mkdir of an existing directory changes nothing; it will raise EEXIST itself
        if not targets or not all(_allowed(t) for t in targets):
            _block(event, repr(args))
    elif event == "socket.bind":
        address = args[1] if len(args) > 1 else None
        host = address[0] if isinstance(address, tuple) and address else address
        if not (_allow_listen[0] and host in _LOOPBACK):
            _block(event, repr(address))
    elif event in _ALWAYS_BLOCKED:
        _block(event, repr(args))


def _refuse_psycopg():
    """libpq connects from C, below the audit hook."""
    try:
        import psycopg
    except Exception:
        return

    def refuse(*args, **kwargs):
        _block("psycopg.connect", "refused")

    psycopg.connect = refuse
    psycopg.Connection.connect = classmethod(lambda cls, *a, **k: refuse())


def install(*roots, allow_listen=False):
    """Allow writes and sqlite files only below ``roots``; may be called again to add roots."""
    for root in roots:
        real = _real(root)
        if real and real not in _roots:
            _roots.append(real)
    _allow_listen[0] = _allow_listen[0] or allow_listen
    if not getattr(install, "_hooked", False):
        sys.dont_write_bytecode = True
        sys.addaudithook(_hook)
        _refuse_psycopg()
        install._hooked = True
