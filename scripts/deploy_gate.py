#!/usr/bin/env python3
"""Guard the SSH deploy command with state that survives release checkouts."""
import fcntl
import pathlib
import subprocess
import sys


def blocked(reason):
    print("DEPLOY_BLOCKED: {}".format(reason), file=sys.stderr, flush=True)
    return 1


def deploy(checkout, state):
    try:
        with (state / "lock").open("r+") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return blocked("another deployment or cutover holds the lock")
            if (state / "mode").read_bytes() != b"single-host\n":
                return blocked("single-host deployment is disabled")
            receiver = checkout / "scripts" / "deploy_receiver.py"
            return subprocess.call([sys.executable, str(receiver)], pass_fds=(lock.fileno(),))
    except OSError:
        return blocked("deployment state or receiver is unavailable")


if __name__ == "__main__":
    sys.exit(deploy(pathlib.Path(sys.argv[1]), pathlib.Path(__file__).resolve().parent))
