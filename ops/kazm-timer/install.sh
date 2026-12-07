#!/usr/bin/env bash
#
# Install the KAZM tape timer on a box that is always on.
#
#   sudo ops/kazm-timer/install.sh
#
# Idempotent: safe to re-run after a git pull to pick up changes. It does NOT
# create or touch the token -- see README.md for that, and it will tell you if
# the token is missing rather than installing a timer that cannot work.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN=/usr/local/bin/kazm-tape-dispatch.sh
UNITS=/etc/systemd/system
CONF=/etc/kazm-timer
TOKEN="$CONF/token"

if [ "$(id -u)" -ne 0 ]; then
  echo "install.sh: run this with sudo" >&2
  exit 1
fi

for need in curl systemctl; do
  command -v "$need" >/dev/null || { echo "install.sh: $need not found" >&2; exit 1; }
done

install -D -m 0755 "$HERE/kazm-tape-dispatch.sh" "$BIN"
install -D -m 0644 "$HERE/kazm-tape.service" "$UNITS/kazm-tape.service"
install -D -m 0644 "$HERE/kazm-tape.timer"   "$UNITS/kazm-tape.timer"
install -d -m 0700 "$CONF"

systemctl daemon-reload
systemctl enable --now kazm-tape.timer

echo
echo "installed:"
echo "  $BIN"
echo "  $UNITS/kazm-tape.service"
echo "  $UNITS/kazm-tape.timer"
echo
if [ -s "$TOKEN" ]; then
  # Never print the token itself, only that it is there and how it is protected.
  echo "token:   present at $TOKEN (mode $(stat -c '%a' "$TOKEN"), owner $(stat -c '%U' "$TOKEN"))"
  if [ "$(stat -c '%a' "$TOKEN")" != "600" ]; then
    echo "         WARNING: expected mode 600. Fix with: chmod 600 $TOKEN"
  fi
else
  echo "token:   MISSING. The timer is installed and will fire, but every"
  echo "         firing will fail until you create it:"
  echo
  echo "           sudo install -d -m 0700 $CONF"
  echo "           sudo install -m 0600 /dev/null $TOKEN"
  echo "           sudo \$EDITOR $TOKEN      # paste the PAT, nothing else"
  echo
  echo "         See README.md for which token and which scope."
fi
echo
systemctl list-timers kazm-tape.timer --no-pager || true
echo
echo "next: dry-run one dispatch by hand with"
echo "  sudo systemctl start kazm-tape.service && journalctl -u kazm-tape.service -n 20 --no-pager"
echo "That records a real 5h30m tape, so only do it when you want a tape."
