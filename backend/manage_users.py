"""Accounts of the web site: the only writer of the user file the site reads.

    python manage_users.py add NAME --role member|operator
    python manage_users.py passwd NAME
    python manage_users.py role NAME member|operator
    python manage_users.py remove NAME
    python manage_users.py list

The file is SDT_USERS_FILE, or users.json beside this script. Passwords are asked
twice without echo. Run it as the file's owner (the deploy account).
"""

import argparse
import fcntl
import getpass
import json
import os
import re
import sys
import tempfile

from werkzeug.security import generate_password_hash

ROLES = ('member', 'operator')
NAME_PATTERN = re.compile(r'[A-Za-z0-9._-]{1,32}')
MIN_PASSWORD_LENGTH = 10


def users_file():
    return os.getenv('SDT_USERS_FILE') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'users.json')


def read(path):
    try:
        with open(path, encoding='utf-8') as f:
            text = f.read()
    except FileNotFoundError:
        return {}
    try:
        accounts = json.loads(text) if text.strip() else {}
    except ValueError:
        accounts = None
    if not (isinstance(accounts, dict)
            and all(isinstance(e, dict) and 'hash' in e and 'role' in e for e in accounts.values())):
        sys.exit(f'{path} is not a user file this tool can read; nothing was changed.')
    return accounts


def write(path, accounts):
    """Write a new file beside the old one and move it into place, mode 640, the old file's group."""
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, prefix='.users-')
    try:
        os.chmod(tmp, 0o640)
        if os.path.exists(path):
            os.chown(tmp, -1, os.stat(path).st_gid)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(accounts, f, indent=1, sort_keys=True)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def ask_password():
    password = getpass.getpass('Password: ')
    if len(password) < MIN_PASSWORD_LENGTH:
        sys.exit(f'The password must have at least {MIN_PASSWORD_LENGTH} characters.')
    if getpass.getpass('Password again: ') != password:
        sys.exit('The two passwords differ.')
    return generate_password_hash(password)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest='command', required=True)
    add = commands.add_parser('add', help='create an account')
    add.add_argument('name')
    add.add_argument('--role', choices=ROLES, required=True)
    commands.add_parser('passwd', help='set a new password').add_argument('name')
    role = commands.add_parser('role', help='change the role')
    role.add_argument('name')
    role.add_argument('role', choices=ROLES)
    commands.add_parser('remove', help='delete an account').add_argument('name')
    commands.add_parser('list', help='names and roles')
    args = parser.parse_args(argv)

    path = users_file()
    # One run at a time from read to replace, so two runs cannot lose each other's change.
    with open(path + '.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        accounts = read(path)
        if args.command == 'list':
            for name in sorted(accounts):
                print(f"{name}\t{accounts[name]['role']}")
            return

        if not NAME_PATTERN.fullmatch(args.name):
            sys.exit('A user name has 1 to 32 characters among letters, digits, ".", "_" and "-".')
        if args.command == 'add':
            if args.name in accounts:
                sys.exit(f'{args.name} exists already.')
            accounts[args.name] = {'hash': ask_password(), 'role': args.role}
        elif args.name not in accounts:
            sys.exit(f'No account named {args.name}.')
        elif args.command == 'passwd':
            accounts[args.name]['hash'] = ask_password()
        elif args.command == 'role':
            accounts[args.name]['role'] = args.role
        else:
            del accounts[args.name]
        write(path, accounts)
    print(f'{args.command} {args.name}: done ({path}).')

if __name__ == '__main__':
    main()
