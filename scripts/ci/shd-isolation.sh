#!/usr/bin/env bash
# CI (Linux, needs sudo): the shell runner's uid (yuki-sh) cannot read
# a 0600 file of the daemon user, cannot read a 0640 file of group yuki (the
# config), and cannot connect to the daemon's control socket; its commands
# see only the allowed environment. Run after `pnpm build`.
set -euo pipefail
[ "$(uname)" = Linux ] || { echo "Linux only"; exit 1; }

NODE="$(command -v node)"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"

sudo groupadd -f yuki
sudo groupadd -f yukiws
id yuki >/dev/null 2>&1 || sudo useradd --system --gid yuki --groups yukiws --no-create-home --shell /usr/sbin/nologin yuki
id yuki-sh >/dev/null 2>&1 || sudo useradd --system --create-home --groups yukiws --shell /bin/bash yuki-sh

# The runner must be able to read the build (the checkout lives under the runner's home).
d="$REPO"; while [ "$d" != / ]; do sudo chmod o+x "$d"; d="$(dirname "$d")"; done
sudo chmod -R o+rX "$REPO/apps/shd" "$REPO/packages" "$REPO/node_modules"

BASE="$(mktemp -d)"
sudo chmod 0755 "$BASE"
WS="$BASE/workspace"; RUN="$BASE/run-shd"; DAEMON="$BASE/daemon"
sudo mkdir -p "$WS" "$RUN" "$DAEMON"
sudo chown yuki-sh:yukiws "$WS" "$RUN"; sudo chmod 2770 "$WS"; sudo chmod 0750 "$RUN"
sudo chown yuki:yuki "$DAEMON"; sudo chmod 0755 "$DAEMON"
echo "daemon private" | sudo tee "$DAEMON/private.txt" >/dev/null
sudo chown yuki:yuki "$DAEMON/private.txt"; sudo chmod 0600 "$DAEMON/private.txt"
echo "config" | sudo tee "$DAEMON/config.yaml" >/dev/null
sudo chown root:yuki "$DAEMON/config.yaml"; sudo chmod 0640 "$DAEMON/config.yaml"

# The daemon's control socket (yuki:yuki 0660).
sudo -u yuki python3 -c "
import os, socket, time
s = socket.socket(socket.AF_UNIX); s.bind('$DAEMON/ctl.sock'); os.chmod('$DAEMON/ctl.sock', 0o660); s.listen(1); time.sleep(120)
" &
CTL=$!

# The runner, as yuki-sh, with a secret in the parent environment that must not leak.
sudo setpriv --reuid=yuki-sh --regid=yukiws --init-groups env -i HOME=/home/yuki-sh YUKI_LEAK_CANARY=should-never-appear "$NODE" "$REPO/apps/shd/dist/main.js" \
  --socket "$RUN/shd.sock" --workspace "$WS" --timezone UTC &
SHD=$!
trap 'sudo kill $SHD $CTL 2>/dev/null || true' EXIT
for _ in $(seq 50); do sudo test -S "$RUN/shd.sock" && sudo test -S "$DAEMON/ctl.sock" && break; sleep 0.2; done

# The client runs as yuki (group yukiws), like the daemon.
sudo -u yuki python3 - "$RUN/shd.sock" "$DAEMON" <<'PY'
import json, socket, sys
sock_path, daemon = sys.argv[1], sys.argv[2]

def run(i, command):
    s = socket.socket(socket.AF_UNIX); s.connect(sock_path)
    s.sendall((json.dumps({"id": str(i), "command": command, "timeout_ms": 10000}) + "\n").encode())
    buf = b""
    while not buf.endswith(b"\n"):
        chunk = s.recv(65536)
        if not chunk: break
        buf += chunk
    return json.loads(buf)

failures = []
r = run(1, f"cat {daemon}/private.txt")
if r["exit_code"] == 0: failures.append("yuki-sh read the daemon's 0600 file")
r = run(2, f"cat {daemon}/config.yaml")
if r["exit_code"] == 0: failures.append("yuki-sh read the 0640 group-yuki config")
r = run(3, f"python3 -c \"import socket; s=socket.socket(socket.AF_UNIX); s.connect('{daemon}/ctl.sock')\"")
if r["exit_code"] == 0: failures.append("yuki-sh connected to the daemon control socket")
r = run(4, "env")
keys = sorted(l.split("=", 1)[0] for l in r["stdout"].splitlines() if "=" in l)
allowed = {"PATH", "HOME", "LANG", "TZ", "USER", "PWD", "SHLVL", "_", "OLDPWD"}
if not set(keys) <= allowed: failures.append(f"unexpected variables: {set(keys) - allowed}")
if "should-never-appear" in r["stdout"]: failures.append("the parent environment leaked")
r = run(5, "id -un")
if r["stdout"].strip() != "yuki-sh": failures.append(f"ran as {r['stdout'].strip()}")
if failures:
    print("FAIL:\n  " + "\n  ".join(failures)); sys.exit(1)
print("isolation OK: 0600 file, 0640 config and control socket unreadable; env:", keys)
PY
