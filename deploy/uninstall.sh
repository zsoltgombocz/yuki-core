#!/usr/bin/env bash
# Removes Yuki-core (run through `sudo yukictl uninstall`). Takes a final backup
# first, then removes the services and the code. Data, settings, persona and
# Yuki's users are kept unless --purge is given. Other services are not touched.
#
#   sudo yukictl uninstall [--purge] [--yes] [--skip-backup]
set -euo pipefail
PURGE=0 YES=0 SKIP_BACKUP=0
for a in "$@"; do
  case "$a" in
    --purge) PURGE=1 ;;
    --yes) YES=1 ;;
    --skip-backup) SKIP_BACKUP=1 ;;
    -h|--help) sed -n '2,7p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "run it with sudo: sudo yukictl uninstall" >&2; exit 1; }

say() { printf '%s\n' "$*"; }
if [ "$YES" -eq 0 ]; then
  if [ "$PURGE" -eq 1 ]; then
    say "This removes Yuki AND deletes her memories, messages, notes, settings and persona."
  else
    say "This removes Yuki's services and code. Data, settings and persona stay in /var/lib/yuki, /srv/yuki-workspace and /etc/yuki."
  fi
  read -r -p "Type 'yes' to go on: " answer </dev/tty
  [ "$answer" = yes ] || { say "Nothing was changed."; exit 1; }
fi

say "== Final backup"
if [ "$SKIP_BACKUP" -eq 1 ]; then
  say "   skipped (--skip-backup)"
elif [ -x /usr/local/bin/yukictl ] && [ -f /var/lib/yuki/yuki.db ]; then
  /usr/local/bin/yukictl backup run || { say "The backup failed: fix it, or rerun with --skip-backup. Nothing was removed."; exit 1; }
else
  say "   nothing to back up"
fi

say "== Services and code"
systemctl disable --now yuki-core yuki-browserd yuki-shd yuki-egress 2>/dev/null || true
rm -f /etc/systemd/system/yuki-{core,browserd,shd,egress}.service
systemctl daemon-reload
nft delete table inet yuki_egress 2>/dev/null || true
rm -f /etc/nftables.d/yuki-egress.nft
if [ -f /etc/apparmor.d/yuki-browserd-chromium ]; then
  apparmor_parser -R /etc/apparmor.d/yuki-browserd-chromium 2>/dev/null || true
  rm -f /etc/apparmor.d/yuki-browserd-chromium
fi
rm -f /usr/local/bin/yukictl
rm -rf /opt/yuki-core.prev /opt/yuki-core

if [ "$PURGE" -eq 1 ]; then
  say "== Data, settings and users"
  rm -rf /var/lib/yuki /srv/yuki-workspace /etc/yuki
  for u in yuki-browser yuki-sh yuki; do id -u "$u" >/dev/null 2>&1 && userdel -r "$u" 2>/dev/null || userdel "$u" 2>/dev/null || true; done
  for g in yukibr yukiws yuki; do getent group "$g" >/dev/null && groupdel "$g" 2>/dev/null || true; done
  say "Yuki is removed. Off-site restic snapshots are kept: delete them on the backup host if you want."
else
  say "Yuki is removed. Kept: /var/lib/yuki, /srv/yuki-workspace, /etc/yuki and the yuki users."
  say "To delete them too:"
  say "  sudo rm -rf /var/lib/yuki /srv/yuki-workspace /etc/yuki"
  say "  sudo userdel yuki-browser; sudo userdel -r yuki-sh; sudo userdel yuki; sudo groupdel yukibr; sudo groupdel yukiws"
fi
