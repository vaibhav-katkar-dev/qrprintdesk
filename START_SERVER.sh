#!/usr/bin/env bash
# QrPrintDesk VPS quick start/check script (Debian 12).
# Run from the repo root:  sudo bash START_SERVER.sh
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  exec sudo bash "$0" "$@"
fi

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
SERVER_DIR="$APP_DIR/server"
SERVICE_USER="${SERVICE_USER:-qrprintdesk}"
PORT="${PORT:-3000}"
PM2_HOME_DIR="$APP_DIR/.pm2"
APP_NAME="shopprint-control-plane"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ "$APP_DIR" == /root || "$APP_DIR" == /root/* ]] && \
  die "Repo is under /root; the service user cannot access it. Move it to /opt/qrprintdesk and run START_SERVER.sh from there."

[[ -f "$SERVER_DIR/package.json" ]] || die "server/package.json not found. Run server/deploy/debian12/setup-all.sh first."
id "$SERVICE_USER" >/dev/null 2>&1 || die "Service user '$SERVICE_USER' missing. Run setup-all.sh first."
[[ -f "$SERVER_DIR/.env" ]] || die "$SERVER_DIR/.env missing. Run setup-all.sh first."

# ── Checks ──────────────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "Node.js not found."
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[[ "$node_major" -ge 20 ]] || die "Node.js >=20 required (found $(node -v))."
ok "Node.js $(node -v)"

command -v pm2 >/dev/null 2>&1 || die "PM2 not found. Run setup-all.sh first."
ok "PM2 $(pm2 -v)"

MONGO_URI="$(grep -E '^MONGO_URI=' "$SERVER_DIR/.env" | tail -1 | cut -d= -f2- || true)"
if [[ -z "$MONGO_URI" || "$MONGO_URI" == mongodb://127.0.0.1* || "$MONGO_URI" == *your* || "$MONGO_URI" == *'<'* ]]; then
  die "MONGO_URI is missing/placeholder in $SERVER_DIR/.env. Set your MongoDB Atlas URI."
fi
ok "MONGO_URI configured"

# ── Deps ────────────────────────────────────────────────────────────
if [[ ! -f "$SERVER_DIR/node_modules/tsx/dist/cli.mjs" ]]; then
  log "Installing production dependencies"
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" \
    bash -c "cd '$SERVER_DIR' && npm ci --omit=dev"
fi
ok "Dependencies ready"

pm2_as_service() {
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" pm2 "$@"
}

if [[ -f "/etc/systemd/system/pm2-${SERVICE_USER}.service" ]]; then
  systemctl enable "pm2-${SERVICE_USER}.service" >/dev/null 2>&1 || true
fi

# ── Start / restart ─────────────────────────────────────────────────
log "Starting backend"
if pm2_as_service pm2 describe "$APP_NAME" >/dev/null 2>&1; then
  pm2_as_service pm2 restart "$APP_NAME"
else
  pm2_as_service pm2 start "$SERVER_DIR/ecosystem.config.cjs"
  pm2_as_service pm2 save
fi

# ── Health check ────────────────────────────────────────────────────
log "Waiting for health check"
healthy=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null | grep -q '"status":"healthy"'; then
    healthy=1
    break
  fi
  sleep 2
done

if [[ "$healthy" != "1" ]]; then
  warn "Health check failed. Recent PM2 logs:"
  tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-error.log" 2>/dev/null || true
  tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-out.log" 2>/dev/null || true
  die "Backend is not healthy on port ${PORT}."
fi

ok "Backend healthy on port ${PORT}"
pm2_as_service pm2 status || true

cat <<EOF

Done.
Status  : pm2 status  (or: qrprintdesk-pm2 status)
Logs    : qrprintdesk-pm2 logs ${APP_NAME}
Restart : qrprintdesk-pm2 restart ${APP_NAME}
URLs    : http://127.0.0.1:${PORT}/health
          http://127.0.0.1:${PORT}/print
          http://127.0.0.1:${PORT}/vendor
EOF
