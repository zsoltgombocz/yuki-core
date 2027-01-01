#!/usr/bin/env bash
# Yuki-core installer (README.md). Idempotent: run it again
# to repair or update; every step checks first and skips what is in place.
#
#   sudo ./install.sh [options]
#
# Where the code comes from (default: the latest GitHub release, built by CI):
#   --version <tag>       a given release instead of the latest
#   --from-source         build this checkout on the host, as a throwaway unprivileged user
#   --local               use this checkout as it is (already built; CI and development)
# Other options:
#   --dry-run             print every action, change nothing
#   --verbose             show the output of every command (default: in /var/log/yuki-install.log)
#   --update              non-interactive update (what `sudo yukictl update` runs)
#   --no-start            do not (re)start the services
#   --skip-backup         do not back up before replacing the code (emergencies only)
#   --keep-clone          keep the git clone this ran from (default: removed after a release install)
#   --allow-untagged      accept a checkout that is not on a tag (--from-source/--local)
#   --allow-sudoer-build  accept a --local tree built by root or a sudoer (test hosts)
#
# It creates Yuki's users (yuki, yuki-sh, yuki-browser; no password, no login),
# asks for the first settings, starts Yuki and runs `yukictl doctor`. It touches
# only Yuki's own users, groups, paths and units; never SSH, the host firewall,
# other users or other services.
set -euo pipefail

REPO=zsoltgombocz/yuki-core
NEED_NODE=24
KEEP_CLONE=0 VERBOSE=0 DRY=0 NO_START=0 SKIP_BACKUP=0 ALLOW_UNTAGGED=0 ALLOW_SUDOER=0 UPDATE=0 MODE=release RELEASE='' RESULT=''
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --verbose) VERBOSE=1 ;;
    --keep-clone) KEEP_CLONE=1 ;;
    --update) UPDATE=1 ;;
    --no-start) NO_START=1 ;;
    --skip-backup) SKIP_BACKUP=1 ;;
    --allow-untagged) ALLOW_UNTAGGED=1 ;;
    --allow-sudoer-build) ALLOW_SUDOER=1 ;;
    --from-source) MODE=source ;;
    --local) MODE=local ;;
    --version) shift; RELEASE=${1:-}; [ -n "$RELEASE" ] || { echo "--version needs a tag" >&2; exit 2; } ;;
    --result) shift; RESULT=${1:-}; [ -n "$RESULT" ] || { echo "--result needs a file" >&2; exit 2; } ;;
    --start) ;; # old flag: starting is the default now
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

HERE="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX=/opt/yuki-core
ETC=/etc/yuki
DATA=/var/lib/yuki
WS=/srv/yuki-workspace
UNITS=(yuki-egress yuki-shd yuki-browserd yuki-core)
NFT=/etc/nftables.d/yuki-egress.nft
APPARMOR=/etc/apparmor.d/yuki-browserd-chromium
WRAPPER=/usr/local/bin/yukictl
BUILD_USER=yuki-build
# Everything this script may create or change.
OWNED=("$PREFIX" "$PREFIX.prev" "$ETC" "$DATA" "$WS" "$NFT" "$APPARMOR" "$WRAPPER"
  /etc/systemd/system/yuki-egress.service /etc/systemd/system/yuki-shd.service
  /etc/systemd/system/yuki-browserd.service /etc/systemd/system/yuki-core.service)

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_STEP=$'\e[1;36m' C_OK=$'\e[32m' C_RUN=$'\e[33m' C_WARN=$'\e[1;33m' C_ERR=$'\e[1;31m' C_DIM=$'\e[2m' C_END=$'\e[0m'
else
  C_STEP='' C_OK='' C_RUN='' C_WARN='' C_ERR='' C_DIM='' C_END=''
fi
LOG=/var/log/yuki-install.log
# Package tools must never stop to ask (needrestart, debconf).
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
say() { printf '%s\n' "$*"; }
# Steps as they ran, for the update result.
STEP_NAMES=() STEP_OK=()
step() {
  STEP_NAMES+=("$*")
  STEP_OK+=(1)
  printf '\n%s== %s%s\n' "$C_STEP" "$*" "$C_END"
}
fail_step() { [ "${#STEP_OK[@]}" -eq 0 ] || STEP_OK[${#STEP_OK[@]}-1]=0; }
ok() { printf '   %s✓%s %s\n' "$C_OK" "$C_END" "$*"; }
warn() { printf '   %s!%s %s\n' "$C_WARN" "$C_END" "$*"; }
die() {
  fail_step
  FAIL_MESSAGE="$*"
  printf '%sinstall: %s%s\n' "$C_ERR" "$*" "$C_END" >&2
  exit 1
}
# Print an action; run it unless --dry-run. Its output goes to $LOG unless --verbose;
# on failure the end of the log is shown.
run() {
  printf '   %s→%s %s\n' "$C_RUN" "$C_END" "$*"
  [ "$DRY" -eq 0 ] || return 0
  if [ "$VERBOSE" -eq 1 ]; then
    "$@"
    return
  fi
  printf '\n### %s\n' "$*" >>"$LOG"
  local rc=0
  "$@" >>"$LOG" 2>&1 </dev/null || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf '   %sfailed (exit %s): %s%s\n' "$C_ERR" "$rc" "$*" "$C_END" >&2
    tail -n 25 "$LOG" | sed "s/^/     ${C_DIM}|${C_END} /" >&2
    printf '   full log: %s (rerun with --verbose to see everything)\n' "$LOG" >&2
  fi
  return "$rc"
}
# True when user $1 is a member of group $2 (no pipe: grep -q under pipefail can race).
in_group() { [[ " $(id -nG "$1" 2>/dev/null) " == *" $2 "* ]]; }
WORK=$(mktemp -d /var/tmp/yuki-install.XXXXXX)
# The update path: what changed, so a failure can be rolled back.
CODE_CHANGED=0 PREV_WEB='' RESULT_WRITTEN=0 FAIL_MESSAGE='' DOCTOR_JSON='{"passed": 0, "failed": []}'
# Write the final result of an update request (`--result`, root-owned, 0644, no secrets):
# write_result <applied|failed> <code> <message> <rolledBack 0|1>
write_result() {
  [ -n "$RESULT" ] || return 0
  RESULT_WRITTEN=1
  local names oks
  names=$(printf '%s\x1f' "${STEP_NAMES[@]}")
  oks=$(printf '%s\x1f' "${STEP_OK[@]}")
  R_STATUS="$1" R_CODE="$2" R_MESSAGE="$3" R_ROLLED="$4" R_NAMES="$names" R_OKS="$oks" \
    R_DOCTOR="$DOCTOR_JSON" R_FILE="$RESULT" R_TO="${TAG:-${RELEASE:-}}" python3 - <<'PY' || true
import json, os, datetime
f = os.environ['R_FILE']
try:
    base = json.load(open(f))
except Exception:
    base = {}
names = [n for n in os.environ['R_NAMES'].split('\x1f') if n]
oks = [o for o in os.environ['R_OKS'].split('\x1f') if o]
try:
    doctor = json.loads(os.environ['R_DOCTOR'])
except Exception:
    doctor = {'passed': 0, 'failed': []}
base.update({
    'action': 'update',
    'status': os.environ['R_STATUS'],
    'code': os.environ['R_CODE'],
    'message': os.environ['R_MESSAGE'][:500],
    'processedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
    'steps': [{'name': n[:120], 'ok': o == '1'} for n, o in zip(names, oks)],
    'doctor': {'passed': int(doctor.get('passed', 0)), 'failed': [str(x)[:120] for x in doctor.get('failed', [])][:50]},
    'rolledBack': os.environ['R_ROLLED'] == '1',
})
if os.environ['R_TO'] and 'to' not in base:
    base['to'] = os.environ['R_TO']
tmp = f + '.tmp'
with open(tmp, 'w') as out:
    json.dump(base, out, indent=2)
    out.write('\n')
os.chmod(tmp, 0o644)
os.replace(tmp, f)
PY
}
# Put the previous release back: code, wrapper, units, yuki-web's current version; restart.
rollback() {
  [ "$CODE_CHANGED" -eq 1 ] && [ -d "$PREFIX.prev" ] || return 1
  printf '\n%s== Rolling back to %s%s\n' "$C_STEP" "${current:-the previous release}" "$C_END"
  rm -rf "$PREFIX.failed"
  mv "$PREFIX" "$PREFIX.failed" && mv "$PREFIX.prev" "$PREFIX" || return 1
  install -o root -g root -m 0755 "$PREFIX/deploy/yukictl" "$WRAPPER" || true
  local u
  for u in "${UNITS[@]}"; do
    install -m 0644 "$PREFIX/deploy/systemd/$u.service" "/etc/systemd/system/$u.service" || true
  done
  if [ -f /etc/systemd/system/yuki-web.service ]; then
    for u in yuki-web.service yuki-admin.service yuki-admin.path yuki-admin.timer; do
      [ -f "$PREFIX/deploy/systemd/$u" ] && install -m 0644 "$PREFIX/deploy/systemd/$u" "/etc/systemd/system/$u"
    done
  fi
  systemctl daemon-reload || true
  if [ -n "$PREV_WEB" ] && [ -d "/opt/yuki-web/$PREV_WEB" ]; then
    ln -sfn "$PREV_WEB" /opt/yuki-web/current.rollback && mv -T /opt/yuki-web/current.rollback /opt/yuki-web/current
    systemctl restart yuki-web || true
  fi
  systemctl stop yuki-core || true
  systemctl restart yuki-egress yuki-shd yuki-browserd || true
  systemctl start yuki-core || true
  say "   rolled back; the failed release is kept in $PREFIX.failed for a look"
  return 0
}
cleanup() {
  local rc=$?
  # An update that died after its code was installed goes back to the previous release.
  if [ "$rc" -ne 0 ] && [ "$UPDATE" -eq 1 ] && [ "$RESULT_WRITTEN" -eq 0 ] && [ "$DRY" -eq 0 ]; then
    if rollback; then
      write_result failed rolled_back "${FAIL_MESSAGE:-the update failed} (rolled back to ${current:-the previous release})" 1
    else
      write_result failed update_failed "${FAIL_MESSAGE:-the update failed before anything was installed}" 0
    fi
  fi
  if id -u "$BUILD_USER" >/dev/null 2>&1 && [ "$MODE" = source ] && [ "$DRY" -eq 0 ]; then
    userdel -r "$BUILD_USER" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
step "Preflight"
[ -r /etc/os-release ] || die "cannot read /etc/os-release"
# shellcheck disable=SC1091
. /etc/os-release
[ "${ID:-}" = ubuntu ] || die "Ubuntu is required (found ${ID:-unknown}); see README.md, Requirements"
major="${VERSION_ID%%.*}"
[ "$major" -ge 24 ] || die "Ubuntu 24.04 LTS or newer is required (found $VERSION_ID)"
[ "$(uname -m)" = x86_64 ] || die "x86_64 is required (found $(uname -m))"
say "   Ubuntu $VERSION_ID"
restrict=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)
if [ "$restrict" = 1 ]; then
  say "   note: unprivileged user namespaces are restricted by AppArmor (Ubuntu 24.04+)."
  say "         Chromium's sandbox needs them: the AppArmor profile $APPARMOR will be installed."
fi
if [ "$DRY" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then die "run it with sudo: sudo $0 $*"; fi
if [ "$DRY" -eq 0 ]; then
  (umask 077 && printf '\n##### yuki install %s\n' "$(date -Is)" >>"$LOG")
  say "   ${C_DIM}details: $LOG${C_END}"
fi
# Never take over a path another user owns (e.g. another service on a shared host).
for p in "${OWNED[@]}"; do
  if [ -e "$p" ]; then
    owner=$(stat -c %U "$p")
    case "$owner" in root|yuki|yuki-sh|yuki-browser) ;; *) die "$p belongs to $owner, not to Yuki: refusing to touch it" ;; esac
  fi
done

# ---------------------------------------------------------------------------
step "Packages"
for pkg in restic nftables python3 rsync curl ca-certificates apparmor-utils; do
  if dpkg -s "$pkg" >/dev/null 2>&1; then ok "$pkg"; else run apt-get install -y "$pkg"; fi
done
have_node=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$have_node" -ge "$NEED_NODE" ]; then
  ok "Node.js $have_node"
else
  # NodeSource's apt repository for the Node major Yuki needs.
  run sh -c "curl -fsSL https://deb.nodesource.com/setup_${NEED_NODE}.x | bash -"
  run apt-get install -y nodejs
fi

# ---------------------------------------------------------------------------
step "Code to install"
# The clone this installer came from, or the one recorded at install time (for `yukictl update`).
CLONE=""
if [ -d "$HERE/.git" ]; then CLONE="$HERE"
elif [ -f "$PREFIX/.yuki-core-source" ]; then CLONE=$(cat "$PREFIX/.yuki-core-source")
fi
# git as root in someone else's clone needs safe.directory; it only reads.
cgit() { git -c safe.directory="$CLONE" -C "$CLONE" "$@"; }

fetch_release() { # sets SRC and TAG, or returns 1
  local tag=$RELEASE name url
  if [ -z "$tag" ]; then
    tag=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])' 2>/dev/null) || return 1
  fi
  name="yuki-core-$tag-linux-x64"
  url="https://github.com/$REPO/releases/download/$tag/$name.tar.gz"
  # Downloading into a temporary directory changes nothing, so it runs in a dry run too.
  curl -fsSL -o "$WORK/$name.tar.gz" "$url" 2>/dev/null || return 1
  curl -fsSL -o "$WORK/$name.tar.gz.sha256" "$url.sha256" || die "cannot download $url.sha256"
  (cd "$WORK" && sha256sum -c --quiet "$name.tar.gz.sha256") || die "checksum mismatch for $name.tar.gz"
  tar --no-same-owner -xzf "$WORK/$name.tar.gz" -C "$WORK"
  SRC="$WORK/$name" TAG="$tag"
  say "   release $tag from github.com/$REPO (checksum ok)"
}

# Releases are public: a failed download is a network or GitHub problem, not a reason to
# build something else quietly. --from-source builds a checkout on purpose.
if [ "$MODE" = release ] && ! fetch_release; then
  die "no release could be downloaded from github.com/$REPO (network or GitHub down?): try again later, or build a checkout on purpose with --from-source"
fi

if [ "$MODE" != release ]; then
  [ -n "$CLONE" ] || die "--from-source and --local need a git clone"
  if [ "$UPDATE" -eq 1 ]; then
    # Fetch new tags with the clone owner's own git credentials.
    owner=$(stat -c %U "$CLONE")
    run runuser -u "$owner" -- git -C "$CLONE" fetch --tags --quiet ||
      warn "git fetch failed: run git fetch --tags in $CLONE yourself, then sudo yukictl update"
  fi
  if [ "$MODE" = local ]; then
    TAG=$(cgit describe --exact-match --tags 2>/dev/null || true)
  elif [ -n "$RELEASE" ]; then
    TAG=$RELEASE
  else
    # The newest release tag, whatever is checked out.
    TAG=$(cgit tag --list 'v*' --sort=-v:refname 2>/dev/null | head -n 1)
  fi
  if [ -z "$TAG" ]; then
    [ "$ALLOW_UNTAGGED" -eq 1 ] || die "no release tag in $CLONE (git fetch --tags), or --allow-untagged on a test host"
    TAG="untagged-$(cgit rev-parse --short HEAD 2>/dev/null || echo unknown)"
  fi
  if [ "$MODE" = local ]; then
    SRC="$CLONE"
    [ -f "$SRC/apps/daemon/dist/main.js" ] || die "$SRC is not built (pnpm install && pnpm build), or drop --local"
    # pnpm install runs package scripts: never as root or as someone who can become root.
    builder=$(stat -c %U "$SRC/node_modules" 2>/dev/null || echo unknown)
    sudoer=0
    if [ "$builder" = root ]; then sudoer=1
    elif in_group "$builder" sudo || in_group "$builder" admin || in_group "$builder" wheel; then sudoer=1
    fi
    if [ "$sudoer" -eq 1 ] && [ "$ALLOW_SUDOER" -eq 0 ] && [ "$DRY" -eq 0 ]; then
      die "$SRC was built by $builder (root or a sudoer): use the default install or --from-source"
    fi
    [ "$sudoer" -eq 1 ] && warn "$SRC was built by $builder (root or a sudoer)"
  else
    # Exactly the tag's files (git archive), built by a throwaway user without sudo,
    # removed again at the end.
    SRC="$WORK/src"
    say "   building $TAG from $CLONE as a temporary user without sudo"
    if id -u "$BUILD_USER" >/dev/null 2>&1; then run userdel -r "$BUILD_USER"; fi
    run useradd --system --home-dir "$WORK/home" --create-home --shell /usr/sbin/nologin "$BUILD_USER"
    run mkdir -p "$SRC"
    if [[ "$TAG" == untagged-* ]]; then ref=HEAD; else ref="$TAG"; fi
    if [ "$DRY" -eq 1 ]; then say "   + git archive $ref | tar -x -C $SRC"; else cgit archive "$ref" | tar -x -C "$SRC"; fi
    run chown -R "$BUILD_USER:$BUILD_USER" "$SRC"
    run chmod 755 "$WORK"
    if ! command -v pnpm >/dev/null 2>&1; then run corepack enable; fi
    run runuser -u "$BUILD_USER" -- env HOME="$WORK/home" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
      sh -c "cd '$SRC' && pnpm install --frozen-lockfile && pnpm build"
    [ "$DRY" -eq 1 ] && SRC="$CLONE"
  fi
fi
say "   installing $TAG from $SRC"
# Refuse a broken tree before anything is installed (e.g. a release with broken symlinks).
if [ "$DRY" -eq 0 ] || [ "$MODE" = release ]; then
  [ -f "$SRC/apps/daemon/dist/main.js" ] || die "$SRC has no built daemon"
  if [ -n "$(find "$SRC" -xtype l -not -path '*/.git/*' 2>/dev/null | head -n 1)" ]; then
    die "$SRC has broken symlinks (a bad release?): try --version <older tag> or --from-source"
  fi
  if command -v node >/dev/null 2>&1; then
    "$SRC/apps/browserd/node_modules/.bin/playwright-core" --version >/dev/null 2>&1 ||
      die "$SRC: playwright-core does not run (a bad release?): try --from-source"
  fi
fi

# ---------------------------------------------------------------------------
step "Users and groups"
for g in yuki yukiws yukibr; do
  if getent group "$g" >/dev/null; then ok "group $g"; else run groupadd --system "$g"; fi
done
ensure_user() { # name, useradd args...
  local name=$1; shift
  if id -u "$name" >/dev/null 2>&1; then ok "user $name"; else run useradd --system "$@" "$name"; fi
}
ensure_user yuki --gid yuki --no-create-home --shell /usr/sbin/nologin
ensure_user yuki-sh --create-home --home-dir /home/yuki-sh --shell /usr/sbin/nologin
ensure_user yuki-browser --no-create-home --shell /usr/sbin/nologin
ensure_member() { # user group
  if in_group "$1" "$2"; then ok "$1 in $2"; else run usermod -aG "$2" "$1"; fi
}
ensure_member yuki yukiws
ensure_member yuki yukibr
ensure_member yuki-sh yukiws
ensure_member yuki-browser yukibr
for u in yuki-sh yuki-browser; do
  if in_group "$u" yuki; then die "$u must not be in group yuki"; fi
done

# ---------------------------------------------------------------------------
step "Directories"
ensure_dir() { # path owner group mode
  if [ -d "$1" ] && [ "$(stat -c '%U:%G %a' "$1")" = "$2:$3 $4" ]; then ok "$1"; else run install -d -o "$2" -g "$3" -m "$4" "$1"; fi
}
ensure_dir "$ETC" root yuki 750
ensure_dir "$ETC/persona" root root 755
ensure_dir "$ETC/sessions" root root 755
ensure_dir "$DATA" yuki yuki 700
ensure_dir "$WS" yuki-sh yukiws 2770
ensure_dir "$WS/notes" yuki-sh yukiws 2770
ensure_dir "$WS/tools" yuki-sh yukiws 2770
ensure_dir /etc/nftables.d root root 755

# ---------------------------------------------------------------------------
step "Persona and session presets in $ETC (seeded once, never overwritten)"
# Owner-only files: root:root, read-only to yuki (through group yuki on $ETC),
# unreadable to the sandbox users. Edit them with sudoedit; no release needed.
seed() { # repo dir, target dir
  local from=$1 to=$2 f name fresh=0
  [ -d "$from" ] || { ok "$to (nothing to seed from the repo)"; return; }
  if [ -z "$(ls -A "$to" 2>/dev/null)" ]; then fresh=1; fi
  for f in "$from"/*; do
    [ -f "$f" ] || continue
    name=$(basename "$f")
    if [ "$fresh" -eq 1 ]; then
      run install -o root -g root -m 0644 "$f" "$to/$name"
    elif [ ! -e "$to/$name" ]; then
      warn "new in the repo, not installed: $from/$name (copy it yourself if you want it)"
    elif cmp -s "$f" "$to/$name"; then
      ok "$to/$name"
    else
      ok "$to/$name (yours, differs from the repo; kept)"
    fi
  done
}
seed "$SRC/persona" "$ETC/persona"
seed "$SRC/sessions" "$ETC/sessions"
for d in "$ETC/persona" "$ETC/sessions"; do
  if [ -d "$d" ] || [ "$DRY" -eq 1 ]; then run chown -R root:root "$d"; run chmod -R go-w "$d"; fi
done

# ---------------------------------------------------------------------------
step "Backup before the update"
current=$(cat "$PREFIX/.yuki-core-version" 2>/dev/null || true)
if [ "$current" = "$TAG" ]; then
  ok "code unchanged; no backup needed"
elif [ ! -d "$PREFIX" ] || [ ! -f "$DATA/yuki.db" ]; then
  ok "first install; nothing to back up"
elif [ "$SKIP_BACKUP" -eq 1 ]; then
  warn "--skip-backup given; updating without a fresh backup"
else
  # The installed wrapper runs the backup as yuki with the env file, like the daemon.
  run "$WRAPPER" backup run ||
    die "the backup before the update failed: fix it, or rerun with --skip-backup (emergencies only)"
fi

# ---------------------------------------------------------------------------
step "Code in $PREFIX (read-only)"
if [ "$current" = "$TAG" ]; then
  ok "$PREFIX is $TAG"
else
  if [ -d "$PREFIX" ]; then
    run rm -rf "$PREFIX.prev"
    run cp -a "$PREFIX" "$PREFIX.prev"
  fi
  # persona/ and sessions/ live in $ETC (seeded above), never in the code tree.
  run rsync -a --delete --exclude .git --exclude .env --exclude config/local.yaml \
    --exclude .data --exclude ms-playwright --exclude /persona --exclude /sessions "$SRC/" "$PREFIX/"
  if [ "$DRY" -eq 0 ]; then printf '%s\n' "$TAG" >"$PREFIX/.yuki-core-version"; else say "   + echo $TAG > $PREFIX/.yuki-core-version"; fi
  [ "$DRY" -eq 1 ] || CODE_CHANGED=1
  # Where `sudo yukictl update` builds from when no release can be downloaded; a release
  # install updates from releases and does not need the clone.
  if [ "$MODE" = release ] && [ -f "$PREFIX/.yuki-core-source" ]; then run rm -f "$PREFIX/.yuki-core-source"; fi
  if [ -n "$CLONE" ] && [ "$MODE" != release ]; then
    if [ "$DRY" -eq 0 ]; then printf '%s\n' "$CLONE" >"$PREFIX/.yuki-core-source"; else say "   + echo $CLONE > $PREFIX/.yuki-core-source"; fi
  fi
  run chown -R root:root "$PREFIX"
  run chmod -R go-w "$PREFIX"
fi
if compgen -G "$PREFIX/ms-playwright/chromium_headless_shell-*" >/dev/null; then
  ok "Playwright Chromium"
else
  # The pinned playwright-core of the release; nothing is downloaded from npm here.
  run env PLAYWRIGHT_BROWSERS_PATH="$PREFIX/ms-playwright" \
    "$PREFIX/apps/browserd/node_modules/.bin/playwright-core" install --with-deps chromium-headless-shell
  run chmod -R go-w "$PREFIX/ms-playwright"
fi
if cmp -s "$SRC/deploy/yukictl" "$WRAPPER"; then ok "$WRAPPER"; else
  run install -o root -g root -m 0755 "$SRC/deploy/yukictl" "$WRAPPER"
fi

# ---------------------------------------------------------------------------
step "AppArmor (Chromium sandbox on Ubuntu 24.04+)"
if [ "$restrict" = 1 ]; then
  if cmp -s "$SRC/deploy/apparmor/yuki-browserd-chromium" "$APPARMOR"; then ok "$APPARMOR"; else
    run install -m 0644 "$SRC/deploy/apparmor/yuki-browserd-chromium" "$APPARMOR"
  fi
  run apparmor_parser -r "$APPARMOR"
else
  ok "user namespaces are not restricted; no profile needed"
fi

# ---------------------------------------------------------------------------
step "Settings: $ETC/config.yaml and $ETC/env (never overwritten, secrets never printed)"
ask() { # variable prompt [default]
  local v=""
  read -r -p "   $2${3:+ [$3]}: " v </dev/tty || true
  printf -v "$1" '%s' "${v:-${3:-}}"
}
ask_secret() { # variable prompt
  local v=""
  read -r -s -p "   $2: " v </dev/tty || true
  printf '\n'
  printf -v "$1" '%s' "$v"
}
if [ -f "$ETC/config.yaml" ]; then
  ok "$ETC/config.yaml exists (kept)"
elif [ "$DRY" -eq 1 ]; then
  say "   + ask: your Discord user id, your name, time zone, log channel id, Discord bot token,"
  say "          OpenRouter key, web search key (optional), restic repository (optional)"
  say "   + write $ETC/config.yaml (root:yuki 0640) and $ETC/env (root:root 0600)"
elif [ "$UPDATE" -eq 1 ] || ! { : </dev/tty; } 2>/dev/null; then
  run install -o root -g yuki -m 0640 "$SRC/config/example.yaml" "$ETC/config.yaml"
  warn "no terminal to ask on: edit $ETC/config.yaml and $ETC/env, then run this again"
  NO_START=1
else
  say "   A few questions for the first start (Discord: Settings > Advanced > Developer Mode,"
  say "   then right-click a user or channel > Copy ID). Secrets are not shown while you type."
  tz_default=$(timedatectl show -p Timezone --value 2>/dev/null || echo UTC)
  owner_id="" owner_name="" tz="" log_channel="" discord_token="" openrouter_key="" search_key="" restic_repo=""
  ask owner_id "Your Discord user id"
  ask owner_name "Your name (as Yuki should call you)" "Owner"
  ask tz "Time zone" "$tz_default"
  ask log_channel "Discord channel id for Yuki's activity log"
  ask_secret discord_token "Discord bot token"
  ask_secret openrouter_key "OpenRouter API key"
  ask_secret search_key "Tavily web search key (Enter to skip)"
  ask restic_repo "restic backup repository, e.g. rest:https://host:8000/yuki/ (Enter to skip)"
  restic_pw="" restic_rest=""
  if [ -n "$restic_repo" ]; then
    ask_secret restic_pw "restic repository password (keep a copy offline)"
    ask_secret restic_rest "rest-server user:password (Enter if none)"
  fi
  [ -n "$discord_token" ] && [ -n "$openrouter_key" ] || die "the Discord token and the OpenRouter key are required"
  YUKI_OWNER_ID="$owner_id" YUKI_OWNER_NAME="$owner_name" YUKI_TIMEZONE="$tz" YUKI_LOG_CHANNEL="$log_channel" YUKI_NAPLO_CHANNEL="$log_channel" \
    YUKI_WEB_SEARCH=$([ -n "$search_key" ] && echo 1 || echo 0) YUKI_RESTIC_REPO="$restic_repo" \
    YUKI_RESTIC_REST=$([ -n "$restic_rest" ] && echo 1 || echo 0) \
    node "$SRC/deploy/configure.mjs" "$SRC/config/example.yaml" "$ETC/config.yaml" || die "settings not saved"
  chown root:yuki "$ETC/config.yaml" && chmod 0640 "$ETC/config.yaml"
  if [ ! -s "$ETC/env" ]; then
    (
      umask 077
      {
        printf 'DISCORD_BOT_TOKEN=%s\n' "$discord_token"
        printf 'OPENROUTER_API_KEY=%s\n' "$openrouter_key"
        [ -n "$search_key" ] && printf 'WEB_SEARCH_API_KEY=%s\n' "$search_key"
        [ -n "$restic_pw" ] && printf 'RESTIC_PASSWORD=%s\n' "$restic_pw"
        [ -n "$restic_rest" ] && printf 'RESTIC_REST_CREDENTIALS=%s\n' "$restic_rest"
        true
      } >"$ETC/env"
    )
  fi
  unset discord_token openrouter_key search_key restic_pw restic_rest
  say "   saved (budget: \$2.50/day by default; change it in $ETC/config.yaml)"
  if [ -n "$restic_repo" ]; then
    say "   initialising the restic repository (once)"
    # shellcheck disable=SC2016 # expanded by the inner sh, with the env file's values
    systemd-run --quiet --uid=yuki --gid=yuki -p EnvironmentFile="$ETC/env" --pipe --wait --collect \
      -E RESTIC_CACHE_DIR="$DATA/restic-cache" -E RESTIC_REPOSITORY="$restic_repo" sh -c \
      'if [ -n "${RESTIC_REST_CREDENTIALS:-}" ]; then export RESTIC_REST_USERNAME="${RESTIC_REST_CREDENTIALS%%:*}" RESTIC_REST_PASSWORD="${RESTIC_REST_CREDENTIALS#*:}"; fi; restic cat config >/dev/null 2>&1 || restic init' ||
      warn "restic init failed: check the repository, then: sudo yukictl backup run"
  fi
fi
if [ -e "$ETC/config.yaml" ]; then run chown root:yuki "$ETC/config.yaml"; run chmod 0640 "$ETC/config.yaml"; fi
if [ -f "$ETC/env" ]; then ok "$ETC/env exists (kept)"; else run install -o root -g root -m 0600 /dev/null "$ETC/env"; fi
if [ -e "$ETC/env" ]; then run chown root:root "$ETC/env"; run chmod 0600 "$ETC/env"; fi

# ---------------------------------------------------------------------------
step "Egress rules (only table inet yuki_egress; the host firewall is not touched)"
# The admin port set comes from the config (api.port, web.port); defaults if it cannot be read yet.
ports=$(/usr/bin/node "$SRC/apps/yukictl/dist/main.js" paths admin_ports --config "$ETC/config.yaml" 2>/dev/null || true)
case "$ports" in "" | *[!0-9,\ ]*) ports="8787, 8790" ;; esac
rendered="$WORK/yuki-egress.nft"
sed "s/{ [0-9, ]* } # admin-ports/{ $ports } # admin-ports/" "$SRC/deploy/nftables/yuki-egress.nft" >"$rendered"
if cmp -s "$rendered" "$NFT"; then ok "$NFT"; else
  run install -m 0644 "$rendered" "$NFT"
fi

# ---------------------------------------------------------------------------
step "systemd units"
changed=0
for u in "${UNITS[@]}"; do
  if cmp -s "$SRC/deploy/systemd/$u.service" "/etc/systemd/system/$u.service"; then ok "$u.service"; else
    run install -m 0644 "$SRC/deploy/systemd/$u.service" "/etc/systemd/system/$u.service"
    changed=1
  fi
done
# The web platform's units, only where `yukictl web enable` installed them.
if [ -f /etc/systemd/system/yuki-web.service ]; then
  for f in yuki-web.service yuki-admin.service yuki-admin.path yuki-admin.timer; do
    if cmp -s "$SRC/deploy/systemd/$f" "/etc/systemd/system/$f"; then ok "$f"; else
      run install -m 0644 "$SRC/deploy/systemd/$f" "/etc/systemd/system/$f"
      changed=1
    fi
  done
fi
if [ "$changed" -eq 1 ]; then run systemctl daemon-reload; fi
if [ -f /etc/systemd/system/yuki-admin.path ]; then
  for f in yuki-admin.path yuki-admin.timer; do
    if systemctl is-enabled --quiet "$f" 2>/dev/null; then ok "$f enabled"; else run systemctl enable --now "$f"; fi
  done
fi
for u in "${UNITS[@]}"; do
  if systemctl is-enabled --quiet "$u" 2>/dev/null; then ok "$u enabled"; else run systemctl enable "$u"; fi
done
# A backup step that is running (its lock file names a live process) gets up to 10 minutes to
# finish before the daemon stops: a stop cuts restic off (the daemon runs it again later, but a
# finished copy is better).
wait_for_backup() {
  local lock="$DATA/backup.lock" pid waited=0
  [ "$DRY" -eq 0 ] || return 0
  while [ -f "$lock" ]; do
    pid=$(head -n 1 "$lock" 2>/dev/null || true)
    case "$pid" in '' | *[!0-9]*) return 0 ;; esac
    kill -0 "$pid" 2>/dev/null || return 0
    if [ "$waited" -eq 0 ]; then say "   waiting for the running backup to finish…"; fi
    if [ "$waited" -ge 600 ]; then
      warn "the backup is still running after 10 minutes; going on (it runs again by itself later)"
      return 0
    fi
    sleep 5
    waited=$((waited + 5))
  done
}
if [ "$NO_START" -eq 0 ]; then
  wait_for_backup
  # The daemon stops first: it lets running background jobs finish (slowloop.shutdown_grace_seconds,
  # systemd waits for it) while the shell, browser and egress it may be using still run.
  run systemctl stop yuki-core
  run systemctl restart yuki-egress
  run systemctl restart yuki-shd yuki-browserd
  run systemctl start yuki-core
fi

# The clone is not needed after a release install (updates come from releases). Removed
# only when it is the clone this ran from, unchanged, and not kept with --keep-clone.
remove_clone() {
  [ "$MODE" = release ] && [ "$KEEP_CLONE" -eq 0 ] && [ "$CLONE" = "$HERE" ] || return 0
  [ -d "$CLONE/.git" ] && [ -f "$CLONE/deploy/install.sh" ] || return 0
  case "$CLONE" in / | /root | /home | /home/*/ | /opt | /usr | /etc) return 0 ;; esac
  [ "$CLONE" != "$(getent passwd "$(stat -c %U "$CLONE")" | cut -d: -f6)" ] || return 0
  if [ -n "$(cgit status --porcelain 2>/dev/null)" ]; then
    warn "kept $CLONE: it has local changes"
    return 0
  fi
  rm -rf "$CLONE"
  say "   removed the clone $CLONE (not needed any more; updates: sudo yukictl update)"
  say "   ${C_DIM}your shell may still be in it: cd ~${C_END}"
}

# ---------------------------------------------------------------------------
# yuki-web goes with yuki-core as a pair: the release pinned in package.json (yukiWeb),
# downloaded and checksum-verified, only where the web platform is enabled. No rollback yet.
if [ -f /etc/systemd/system/yuki-web.service ] && [ "$NO_START" -eq 0 ]; then
  step "Web platform (the yuki-web release pinned by $TAG)"
  PREV_WEB=$(readlink /opt/yuki-web/current 2>/dev/null || true)
  if run "$WRAPPER" web enable; then ok "yuki-web matches $TAG"; else
    fail_step
    warn "yuki-web was not updated (see above); yuki-core is. Fix it and run: sudo yukictl web enable"
  fi
fi

# ---------------------------------------------------------------------------
step "Check"
if [ "$DRY" -eq 1 ]; then
  say "   + sudo yukictl doctor"
  say "   (dry run: nothing was changed)"
  exit 0
fi
if [ "$NO_START" -eq 1 ]; then
  say "   services not started; when the settings are done: sudo systemctl start ${UNITS[*]} && sudo yukictl doctor"
  remove_clone
  exit 0
fi
sleep 3
doctor_args=(doctor)
[ "$VERBOSE" -eq 1 ] || doctor_args+=(--quiet)
doctor_ok=0
"$WRAPPER" "${doctor_args[@]}" && doctor_ok=1
DOCTOR_JSON=$("$WRAPPER" doctor --json 2>/dev/null || true)
[ -n "$DOCTOR_JSON" ] || DOCTOR_JSON='{"passed": 0, "failed": ["doctor did not run"]}'
if [ "$doctor_ok" -eq 1 ]; then
  write_result applied ok "updated ${current:-} to $TAG" 0
  say ""
  say "Yuki $TAG is running. Write her a DM on Discord."
  say "Logs: sudo yukictl logs --since 10m   ·   Update: sudo yukictl update   ·   Remove: sudo yukictl uninstall"
  remove_clone
elif [ "$UPDATE" -eq 1 ] && [ "$CODE_CHANGED" -eq 1 ]; then
  fail_step
  say ""
  say "Some checks failed after updating to $TAG (red lines above): going back to ${current:-the previous release}."
  if rollback; then
    sleep 3
    "$WRAPPER" "${doctor_args[@]}" || warn "doctor still reports problems after the rollback"
    write_result failed rolled_back "doctor failed after updating to $TAG; rolled back to ${current:-the previous release} (the pre-update backup is in $DATA/backups)" 1
  else
    write_result failed update_failed "doctor failed after updating to $TAG and the rollback could not run" 0
  fi
  remove_clone
  exit 1
else
  write_result failed update_failed "some checks failed" 0
  say ""
  say "Yuki is installed, but some checks failed (red lines above). Fix them and run: sudo yukictl doctor"
  remove_clone
  exit 1
fi
