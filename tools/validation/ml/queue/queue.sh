#!/usr/bin/env bash
# queue.sh enqueue <job.sh|-> [--name N] [--backlog] | status | cancel <id> | log <id> | start | stop | install | seed-backlog
# Worker: systemd --user unit `odvq.service` if available (lingering lets it survive logout/reboot),
# else a tmux session `odvq` (then re-run `queue.sh start` after a reboot).
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
Q="${ODVQ_DIR:-$HOME/odv-ml-work/queue}"
case "${1:-status}" in
  enqueue|status|cancel|log|worker) exec python3 "$D/odvq.py" "$@" ;;
  install)
    mkdir -p "$HOME/.config/systemd/user" "$Q"
    cat > "$HOME/.config/systemd/user/odvq.service" <<UNIT
[Unit]
Description=ODV job queue worker
[Service]
ExecStart=/usr/bin/python3 $D/odvq.py worker
Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
Restart=always
RestartSec=10
Nice=10
KillMode=process
TimeoutStopSec=20
[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload && systemctl --user enable --now odvq.service
    echo "installed; lingering: $(loginctl show-user "$USER" -p Linger)" ;;
  seed-backlog)  # copy the committed backlog specs into the queue (existing items are kept)
    mkdir -p "$Q/backlog"
    for f in "$D"/backlog/*.job; do [ -e "$Q/backlog/$(basename "$f")" ] || cp "$f" "$Q/backlog/"; done
    ls "$Q/backlog" ;;
  start)
    if systemctl --user cat odvq.service >/dev/null 2>&1; then systemctl --user start odvq.service
    else tmux has-session -t odvq 2>/dev/null || tmux new-session -d -s odvq "python3 $D/odvq.py worker 2>&1 | tee -a $Q/worker.log"; fi ;;
  stop)
    if systemctl --user cat odvq.service >/dev/null 2>&1; then systemctl --user stop odvq.service; else tmux kill-session -t odvq; fi ;;
  *) echo "usage: $0 enqueue|status|cancel|log|start|stop|install|seed-backlog"; exit 2 ;;
esac
