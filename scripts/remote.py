"""Run commands and copy files on the test machines over the password-only gateway.

usage: python scripts/remote.py <mac|omarchy> exec "<cmd>"
       python scripts/remote.py <mac|omarchy> put <local> <remote>
       python scripts/remote.py <mac|omarchy> get <remote> <local>
Gateway host, user, per-machine port and password come from the environment:
ELY_REMOTE_HOST, ELY_REMOTE_USER, ELY_REMOTE_PORT_MAC, ELY_REMOTE_PORT_OMARCHY, ELY_REMOTE_PASS.
"""
import os
import sys

import paramiko


def connect(machine: str) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    client.connect(os.environ["ELY_REMOTE_HOST"], port=int(os.environ[f"ELY_REMOTE_PORT_{machine.upper()}"]),
                   username=os.environ["ELY_REMOTE_USER"], password=os.environ["ELY_REMOTE_PASS"],
                   timeout=30, look_for_keys=False, allow_agent=False)
    return client


def run(client: paramiko.SSHClient, cmd: str) -> int:
    chan = client.get_transport().open_session()
    chan.set_combine_stderr(True)
    chan.exec_command(f"bash -lc {quote(cmd)}")
    while True:
        data = chan.recv(65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
        sys.stdout.flush()
    return chan.recv_exit_status()


def quote(cmd: str) -> str:
    return "'" + cmd.replace("'", "'\\''") + "'"


def main() -> int:
    machine, action, *args = sys.argv[1:]
    client = connect(machine)
    if action == "exec":
        return run(client, args[0])
    sftp = client.open_sftp()
    if action == "put":
        sftp.put(args[0], args[1])
    elif action == "get":
        sftp.get(args[0], args[1])
    else:
        raise SystemExit(f"unknown action {action}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
