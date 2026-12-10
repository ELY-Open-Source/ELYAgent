"""Run commands and copy files on the test machines over the password-only gateway.

usage: python scripts/remote.py <mac|omarchy> exec "<cmd>"
       python scripts/remote.py <mac|omarchy> put <local> <remote>
       python scripts/remote.py <mac|omarchy> get <remote> <local>
Gateway host, user, per-machine port and password come from the environment:
ELY_REMOTE_HOST, ELY_REMOTE_USER, ELY_REMOTE_PORT_MAC, ELY_REMOTE_PORT_OMARCHY, ELY_REMOTE_PASS.
Host keys must already be in ~/.ssh/known_hosts; unknown keys are rejected before the password is sent.
"""
import logging
import os
import sys

import paramiko

log = logging.getLogger("remote")


def connect(machine: str) -> paramiko.SSHClient:
    host, port = os.environ["ELY_REMOTE_HOST"], int(os.environ[f"ELY_REMOTE_PORT_{machine.upper()}"])
    client = paramiko.SSHClient()
    client.load_system_host_keys()
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    log.info("connect %s %s:%d", machine, host, port)
    client.connect(host, port=port, username=os.environ["ELY_REMOTE_USER"], password=os.environ["ELY_REMOTE_PASS"],
                   timeout=30, look_for_keys=False, allow_agent=False)
    log.info("connected %s", machine)
    return client


def run(client: paramiko.SSHClient, cmd: str) -> int:
    chan = client.get_transport().open_session()
    chan.set_combine_stderr(True)
    log.info("exec %s", cmd)
    chan.exec_command(f"bash -lc {quote(cmd)}")
    while True:
        data = chan.recv(65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.flush()
    status = chan.recv_exit_status()
    log.info("exit %d", status)
    return status


def quote(cmd: str) -> str:
    return "'" + cmd.replace("'", "'\\''") + "'"


def main() -> int:
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(name)s %(message)s")
    machine, action, *args = sys.argv[1:]
    client = connect(machine)
    if action == "exec":
        return run(client, args[0])
    if action not in ("put", "get"):
        raise SystemExit(f"unknown action {action}")
    sftp = client.open_sftp()
    log.info("%s %s -> %s", action, args[0], args[1])
    (sftp.put if action == "put" else sftp.get)(args[0], args[1])
    log.info("%s done", action)
    return 0


if __name__ == "__main__":
    sys.exit(main())
