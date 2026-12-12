#!/usr/bin/env bash
# QrPrintDesk VPS ensure-running script (Debian 12).
# Checks/repairs Node, deps, PM2, .env, port conflicts, PM2 wrapper +
# systemd resurrect paths, starts the backend, and health-checks it.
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
PM2_UNIT="/etc/systemd/system/pm2-${SERVICE_USER}.service"
PM2_WRAPPER="/usr/local/bin/qrprintdesk-pm2"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ "$APP_DIR" == /root || "$APP_DIR" == /root/* ]] && \
  die "Repo is under /root; the service user cannot access it. Move it to /opt/qrprintdesk and run START_SERVER.sh from there."
[[ "$PM2_HOME_DIR" == /root || "$PM2_HOME_DIR" == /root/* ]] && \
  die "PM2_HOME must not be under /root."

[[ -f "$SERVER_DIR/package.json" ]] || die "server/package.json not found. Run server/deploy/debian12/setup-all.sh first."
id "$SERVICE_USER" >/dev/null 2>&1 || die "Service user '$SERVICE_USER' missing. Run setup-all.sh first."
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
[[ -f "$SERVER_DIR/ecosystem.config.cjs" ]] || die "server/ecosystem.config.cjs missing."
[[ -f "$SERVER_DIR/.env" ]] || die "$SERVER_DIR/.env missing. Run setup-all.sh first."

# ── Runtime checks ──────────────────────────────────────────────────
command -v node >/dev/null 2>&1 || die "Node.js not found."
NODE_BIN="$(command -v node)"
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[[ "$node_major" -ge 20 ]] || die "Node.js >=20 required (found $(node -v))."
SVC_PATH="/usr/local/bin:/usr/bin:/bin"
SVC_NODE="$(runuser -u "$SERVICE_USER" -- env PATH="$SVC_PATH" bash -c 'command -v node' 2>/dev/null || true)"
[[ -n "$SVC_NODE" ]] || die "Node.js is not available to user '$SERVICE_USER' (likely installed under /root or nvm). Install Node.js system-wide via NodeSource, then re-run setup-all.sh."
ok "Node.js $(node -v) (service user: $SVC_NODE)"

if ! command -v pm2 >/dev/null 2>&1; then
  log "PM2 missing; installing pm2@^5.4.0"
  npm install -g "pm2@^5.4.0"
fi
PM2_BIN="$(command -v pm2)"
if [[ "$PM2_BIN" == /root/* ]] || ! runuser -u "$SERVICE_USER" -- env PATH="$SVC_PATH" "$PM2_BIN" -v >/dev/null 2>&1; then
  for candidate in /usr/bin/pm2 /usr/local/bin/pm2; do
    if [[ -x "$candidate" ]] && runuser -u "$SERVICE_USER" -- env PATH="$SVC_PATH" "$candidate" -v >/dev/null 2>&1; then
      PM2_BIN="$candidate"
      break
    fi
  done
fi
runuser -u "$SERVICE_USER" -- env PATH="$SVC_PATH" "$PM2_BIN" -v >/dev/null 2>&1 || \
  die "PM2 is not runnable by '$SERVICE_USER' (likely installed under /root). Install system-wide after NodeSource Node: sudo npm install -g pm2@^5.4.0"
ok "PM2 $($PM2_BIN -v)"

MONGO_URI="$(grep -E '^MONGO_URI=' "$SERVER_DIR/.env" | tail -1 | cut -d= -f2- || true)"
if [[ -z "$MONGO_URI" || "$MONGO_URI" == mongodb://127.0.0.1* || "$MONGO_URI" == *your* || "$MONGO_URI" == *'<'* ]]; then
  die "MONGO_URI is missing/placeholder in $SERVER_DIR/.env. Set your MongoDB Atlas URI."
fi
ok "MONGO_URI configured"

# ── Permissions the service user needs ──────────────────────────────
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$PM2_HOME_DIR" "$PM2_HOME_DIR/logs" \
  "$SERVER_DIR/data" "$SERVER_DIR/data/storage" "$SERVER_DIR/logs"
chown "$SERVICE_USER:$SERVICE_GROUP" "$SERVER_DIR/.env"
chmod 600 "$SERVER_DIR/.env"

# Installer is private; remove any stale public copy so it cannot be downloaded.
rm -f "$SERVER_DIR/public/QrPrintDesk_Vendor_Setup.exe"

# ── Deps (reinstall when package files are newer than node_modules) ──
need_deps=0
if [[ ! -f "$SERVER_DIR/node_modules/typescript/bin/tsc" ]]; then need_deps=1; fi
if [[ -f "$SERVER_DIR/package.json" && "$SERVER_DIR/package.json" -nt "$SERVER_DIR/node_modules" ]]; then need_deps=1; fi
if [[ -f "$SERVER_DIR/package-lock.json" && "$SERVER_DIR/package-lock.json" -nt "$SERVER_DIR/node_modules" ]]; then need_deps=1; fi
if [[ "$need_deps" == "1" ]]; then
  log "Installing production dependencies"
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" \
    bash -c "cd '$SERVER_DIR' && npm ci --omit=dev"
fi
ok "Dependencies ready"

# ── Compiled production build (dist/server.js) ──────────────────────
need_build=0
if [[ ! -f "$SERVER_DIR/dist/server.js" ]]; then
  need_build=1
elif find "$SERVER_DIR/src" -type f -newer "$SERVER_DIR/dist/server.js" -print -quit | grep -q .; then
  need_build=1
fi
if [[ "$need_build" == "1" ]]; then
  log "Building production JavaScript (tsc -> dist/)"
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" \
    bash -c "cd '$SERVER_DIR' && npm run build"
fi
ok "Production build ready"

pm2_as_service() {
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="$SVC_PATH" "$PM2_BIN" "$@"
}

# ── Repair PM2 wrapper + boot resurrect paths for THIS app dir ──────
cat > "$PM2_WRAPPER" <<EOF
#!/usr/bin/env bash
if [[ \$EUID -eq 0 ]]; then
  exec runuser -u ${SERVICE_USER} -- env HOME=${APP_DIR} PM2_HOME=${PM2_HOME_DIR} PATH=/usr/local/bin:/usr/bin:/bin ${PM2_BIN} "\$@"
fi
exec env HOME=${APP_DIR} PM2_HOME=${PM2_HOME_DIR} PATH=/usr/local/bin:/usr/bin:/bin ${PM2_BIN} "\$@"
EOF
chmod 755 "$PM2_WRAPPER"

cat > "$PM2_UNIT" <<EOF
[Unit]
Description=PM2 process manager for ${SERVICE_USER}
After=network-online.target
Wants=network-online.target

[Service]
Type=forking
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
LimitNOFILE=65535
Environment=HOME=${APP_DIR}
Environment=PM2_HOME=${PM2_HOME_DIR}
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=${PM2_BIN} resurrect
ExecReload=${PM2_BIN} reload all
ExecStop=${PM2_BIN} kill
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$PM2_UNIT" >/dev/null 2>&1 || true
ok "PM2 wrapper + boot unit point to ${APP_DIR}"

# ── Free the app port if a stale app process holds it ───────────────
port_pids="$(ss -ltnp "sport = :${PORT}" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | sort -u || true)"
for pid in $port_pids; do
  cmdline="$(tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null || true)"
  if [[ "$cmdline" == *server.ts* || "$cmdline" == *tsx* ]]; then
    warn "Killing stale app process pid=${pid} on port ${PORT}"
    kill "$pid" 2>/dev/null || true
    sleep 1
  else
    die "Port ${PORT} is already used by PID ${pid} ($(cat "/proc/${pid}/comm" 2>/dev/null || echo unknown)). Stop it first."
  fi
done

# ── Start / restart cleanly ─────────────────────────────────────────
log "Starting backend"
pm2_as_service ping >/dev/null 2>&1 || pm2_as_service kill >/dev/null 2>&1 || true
pm2_as_service delete "$APP_NAME" >/dev/null 2>&1 || true
pm2_as_service start "$SERVER_DIR/ecosystem.config.cjs"
pm2_as_service save

# ── Health check ────────────────────────────────────────────────────
wait_for_health() {
  local tries="${1:-30}"
  local _ healthy=0
  for _ in $(seq 1 "$tries"); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null | grep -q '"status":"healthy"'; then
      healthy=1
      break
    fi
    sleep 2
  done
  [[ "$healthy" == "1" ]]
}

log "Waiting for health check"
if ! wait_for_health; then
  warn "Health check failed. Recent PM2 logs:"
  tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-error.log" 2>/dev/null || true
  tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-out.log" 2>/dev/null || true
  pm2_as_service status || true
  die "Backend is not healthy on port ${PORT}."
fi

ok "Backend healthy on port ${PORT}"

# Ensure Cloudflare Tunnel (named if token exists, otherwise quick URL)
CF_TUNNEL_SCRIPT="$SERVER_DIR/deploy/debian12/cloudflare-tunnel.sh"
tunnel_mode="${START_CLOUDFLARE_TUNNEL:-1}"
force_quick=0
[[ "$tunnel_mode" == "quick" ]] && force_quick=1
case "$tunnel_mode" in
  0|off|false|no)
    ;;
  *)
    if [[ ! -f "$CF_TUNNEL_SCRIPT" ]]; then
      warn "Cloudflare Tunnel script missing: $CF_TUNNEL_SCRIPT"
    else
      log "Ensuring Cloudflare Tunnel"
      env UPDATE_ENV=1 FORCE_QUICK_TUNNEL="$force_quick" PORT="$PORT" SERVICE_USER="$SERVICE_USER" \
        bash "$CF_TUNNEL_SCRIPT" setup || warn "Cloudflare Tunnel setup failed; backend is still running locally."
      log "Re-checking backend health after tunnel setup"
      if ! wait_for_health; then
        warn "Backend health re-check failed after tunnel setup. Recent PM2 logs:"
        tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-error.log" 2>/dev/null || true
        tail -n 80 "$PM2_HOME_DIR/logs/${APP_NAME}-out.log" 2>/dev/null || true
        pm2_as_service status || true
        die "Backend is not healthy on port ${PORT}."
      fi
    fi
    ;;
esac

pm2_as_service status || true

echo
log "Cloudflare Tunnel status"
if [[ -f "$CF_TUNNEL_SCRIPT" ]]; then
  bash "$CF_TUNNEL_SCRIPT" summary || warn "Could not read Cloudflare Tunnel status"
else
  warn "Cloudflare Tunnel script missing: $CF_TUNNEL_SCRIPT"
fi

cat <<EOF

Done.
Status  : qrprintdesk-pm2 status
Logs    : qrprintdesk-pm2 logs ${APP_NAME}
Restart : qrprintdesk-pm2 restart ${APP_NAME}
URLs    : http://127.0.0.1:${PORT}/health
          http://127.0.0.1:${PORT}/print
          http://127.0.0.1:${PORT}/vendor
EOF
