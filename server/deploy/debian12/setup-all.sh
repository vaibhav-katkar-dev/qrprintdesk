#!/usr/bin/env bash
# QrPrintDesk one-file VPS provisioner for Debian 12 (bookworm) x86_64.
#
# Run ONCE on a fresh VPS as root:
#   sudo bash setup-all.sh
#
# It installs git, Node.js 22, PM2, clones the repo to
# /opt/qrprintdesk, configures server/.env, installs production deps,
# seeds the database, starts the backend under PM2, and enables PM2 resurrect
# on boot. MongoDB is expected on Atlas via MONGO_URI (no local mongod).
#
# Optional env overrides (export before running):
#   REPO_URL=https://github.com/vaibhav-katkar-dev/qrprintdesk.git
#   APP_DIR=/opt/qrprintdesk
#   BRANCH=main
#   SERVICE_USER=qrprintdesk
#   MONGO_URI=mongodb+srv://...     # MongoDB Atlas URI (required)
#   DB_NAME=QrPrintDesk
#   PORT=3000
#   STORAGE_MODE=local|r2
#   PUBLIC_URL=https://your-domain.example.com
#   DOMAIN=example.com                # shorthand for PUBLIC_URL=https://domain
#   CONFIGURE_UFW=1                   # also allow SSH + PORT via ufw (careful)
#   ENV_FILE=/path/to/env             # optional pre-made .env to install (keeps secrets off chat/git)
#   CLOUDFLARE_TUNNEL=auto|named|quick|0   # auto=named if token else quick, quick=random URL, 0=off
#   TUNNEL_TOKEN=...                  # Cloudflare named-tunnel token (secret; not committed)
#   TUNNEL_TOKEN_FILE=/path/token     # optional token file to use instead of server/config/tunnel_token.txt
#   QUICK_TUNNEL=1                    # shortcut for CLOUDFLARE_TUNNEL=quick
#   UPDATE_ENV=1                      # write detected tunnel URL into .env and restart PM2
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/vaibhav-katkar-dev/qrprintdesk.git}"
APP_DIR="${APP_DIR:-/opt/qrprintdesk}"
BRANCH="${BRANCH:-main}"
SERVICE_USER="${SERVICE_USER:-qrprintdesk}"
NODE_MAJOR="${NODE_MAJOR:-22}"
PORT="${PORT:-3000}"
DB_NAME="${DB_NAME:-QrPrintDesk}"
STORAGE_MODE="${STORAGE_MODE:-local}"
PUBLIC_URL="${PUBLIC_URL:-${DOMAIN:+https://$DOMAIN}}"
MONGO_URI="${MONGO_URI:-}"
CONFIGURE_UFW="${CONFIGURE_UFW:-0}"
ENV_FILE_SOURCE="${ENV_FILE:-}"
CLOUDFLARE_TUNNEL="${CLOUDFLARE_TUNNEL:-auto}"
QUICK_TUNNEL="${QUICK_TUNNEL:-0}"
TUNNEL_TOKEN="${TUNNEL_TOKEN:-}"
TUNNEL_TOKEN_FILE="${TUNNEL_TOKEN_FILE:-}"
UPDATE_ENV="${UPDATE_ENV:-1}"
PM2_HOME_DIR="$APP_DIR/.pm2"

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run as root: sudo bash $0"
. /etc/os-release
[[ "${ID:-}" == "debian" && "${VERSION_CODENAME:-}" == "bookworm" ]] || \
  die "This script targets Debian 12 (bookworm). Detected: ${PRETTY_NAME:-unknown}"
[[ "$(dpkg --print-architecture)" == "amd64" ]] || die "This script targets x86_64/amd64."
command -v runuser >/dev/null 2>&1 || die "runuser not found (util-linux required)."
[[ "$APP_DIR" == /root || "$APP_DIR" == /root/* ]] && \
  die "APP_DIR must not be under /root (service user cannot access it). Use APP_DIR=/opt/qrprintdesk."
[[ "$PM2_HOME_DIR" == /root || "$PM2_HOME_DIR" == /root/* ]] && \
  die "PM2_HOME must not be under /root."

# ── 1. Base packages (git, build tools, PM2 prerequisites) ───────────
log "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl gnupg ca-certificates apt-transport-https build-essential python3 git ufw

# ── 2. Service user ─────────────────────────────────────────────────
log "Ensuring service user $SERVICE_USER"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir "$APP_DIR" --shell /bin/bash --no-create-home "$SERVICE_USER"
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"

# ── 3. Application repo ─────────────────────────────────────────────
log "Preparing app directory $APP_DIR"
if [[ -f "$APP_DIR/server/package.json" ]]; then
  ok "Existing checkout found"
  if [[ -d "$APP_DIR/.git" ]]; then
    git -C "$APP_DIR" fetch origin "$BRANCH"
    git -C "$APP_DIR" checkout "$BRANCH"
    git -C "$APP_DIR" pull --ff-only origin "$BRANCH"
  fi
elif [[ -e "$APP_DIR" && -n "$(ls -A "$APP_DIR" 2>/dev/null || true)" ]]; then
  die "$APP_DIR exists and is not empty. Set APP_DIR to an empty path or a repo checkout."
else
  log "Cloning $REPO_URL ($BRANCH)"
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
fi
[[ -f "$APP_DIR/server/package.json" && -f "$APP_DIR/server/package-lock.json" ]] || \
  die "server/package.json or package-lock.json missing under $APP_DIR/server"
SERVER_DIR="$APP_DIR/server"
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$APP_DIR"

# ── 4. Node.js ───────────────────────────────────────────────────────
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if ! command -v node >/dev/null 2>&1 || [[ "$(node_major)" -lt 20 ]]; then
  log "Installing Node.js ${NODE_MAJOR}.x via NodeSource"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
else
  ok "Node.js $(node -v) already installed"
fi
node -v
npm -v

# ── 5. MongoDB Atlas (external) ──────────────────────────────────────
log "Using MongoDB Atlas via MONGO_URI (no local mongod installed)"

# ── 6. PM2 ───────────────────────────────────────────────────────────
log "Installing PM2"
if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g "pm2@^5.4.0"
fi
PM2_BIN="$(command -v pm2)"
pm2 -v

as_service() {
  runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="/usr/local/bin:/usr/bin:/bin" "$@"
}

# ── 7. .env ──────────────────────────────────────────────────────────
ENV_FILE="$SERVER_DIR/.env"
if [[ -n "$ENV_FILE_SOURCE" && "$ENV_FILE_SOURCE" != "$ENV_FILE" ]]; then
  [[ -f "$ENV_FILE_SOURCE" ]] || die "ENV_FILE '$ENV_FILE_SOURCE' not found."
  log "Installing env file from $ENV_FILE_SOURCE"
  install -m 600 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$ENV_FILE_SOURCE" "$ENV_FILE"
elif [[ ! -f "$ENV_FILE" ]]; then
  log "Creating $ENV_FILE from .env.example"
  cp "$SERVER_DIR/.env.example" "$ENV_FILE"
else
  ok ".env already exists (keeping existing secrets)"
fi

random_hex() { head -c "${1:-32}" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
upsert_env() {
  local key="$1" val="$2"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}
ensure_secret() {
  local key="$1" current
  current="$(grep -E "^${key}=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
  if [[ -z "$current" || "$current" == change-me* || "$current" == *your* || "$current" == *'<'* ]]; then
    upsert_env "$key" "$(random_hex 32)"
  fi
}

if [[ -z "$MONGO_URI" ]]; then
  MONGO_URI="$(grep -E '^MONGO_URI=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
fi
if [[ -z "$MONGO_URI" || "$MONGO_URI" == mongodb://127.0.0.1* || "$MONGO_URI" == *your* || "$MONGO_URI" == *'<'* ]]; then
  die "Set MONGO_URI to your MongoDB Atlas URI, e.g. MONGO_URI='mongodb+srv://user:pass@cluster.example.mongodb.net/'"
fi

log "Applying non-secret defaults to .env"
upsert_env PORT "$PORT"
upsert_env HOST "0.0.0.0"
upsert_env LOG_LEVEL "info"
upsert_env NODE_ENV "production"
upsert_env MONGO_URI "$MONGO_URI"
upsert_env DB_NAME "$DB_NAME"
upsert_env STORAGE_MODE "$STORAGE_MODE"
upsert_env MAX_UPLOAD_MB "50"
upsert_env HYBRID_LOCAL_THRESHOLD_MB "2"
upsert_env CLEANUP_INTERVAL_MS "900000"
upsert_env PAYMENT_GATEWAY "${PAYMENT_GATEWAY:-payu}"
upsert_env CASHFREE_ENV "${CASHFREE_ENV:-SANDBOX}"
upsert_env PAYU_ENV "${PAYU_ENV:-TEST}"
upsert_env WHATSAPP_ENABLED "${WHATSAPP_ENABLED:-false}"
upsert_env DEFAULT_RETENTION_HOURS "24"
upsert_env COMPLETED_RETENTION_HOURS "4"
if [[ -n "$PUBLIC_URL" ]]; then
  upsert_env SERVER_BASE_URL "$PUBLIC_URL"
  upsert_env SERVER_URL "$PUBLIC_URL"
else
  existing_base="$(grep -E '^SERVER_BASE_URL=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
  if [[ -z "$existing_base" || "$existing_base" == *your* || "$existing_base" == *'<'* ]]; then
    upsert_env SERVER_BASE_URL "http://127.0.0.1:${PORT}"
    upsert_env SERVER_URL "http://127.0.0.1:${PORT}"
    warn "PUBLIC_URL/DOMAIN not set and no SERVER_BASE_URL in .env; defaulting to http://127.0.0.1:${PORT}."
  fi
fi
ensure_secret LOCAL_STORAGE_SECRET
ensure_secret ADMIN_SECRET_KEY
chown "$SERVICE_USER:$SERVICE_GROUP" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# ── 8. Dependencies, build + seed ────────────────────────────────────
log "Installing production dependencies and building dist/"
as_service bash -c "cd '$SERVER_DIR' && npm ci --omit=dev && npm run build"

log "Seeding database (Atlas)"
as_service bash -c "cd '$SERVER_DIR' && npm run seed"

# ── 9. PM2 process + boot resurrect ──────────────────────────────────
# Remove legacy direct systemd app unit first so it cannot hold the port.
if [[ -f /etc/systemd/system/qrprintdesk.service ]]; then
  systemctl disable --now qrprintdesk.service >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/qrprintdesk.service
  systemctl daemon-reload
  warn "Removed legacy qrprintdesk.service; PM2 now manages the app."
fi

log "Starting backend with PM2"
as_service pm2 delete shopprint-control-plane >/dev/null 2>&1 || true
as_service pm2 start "$SERVER_DIR/ecosystem.config.cjs"
as_service pm2 save

cat > "/usr/local/bin/qrprintdesk-pm2" <<EOF
#!/usr/bin/env bash
if [[ \$EUID -eq 0 ]]; then
  exec runuser -u ${SERVICE_USER} -- env HOME=${APP_DIR} PM2_HOME=${PM2_HOME_DIR} ${PM2_BIN} "\$@"
fi
exec env HOME=${APP_DIR} PM2_HOME=${PM2_HOME_DIR} ${PM2_BIN} "\$@"
EOF
chmod 755 /usr/local/bin/qrprintdesk-pm2

cat > "/etc/systemd/system/pm2-${SERVICE_USER}.service" <<EOF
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
systemctl enable "pm2-${SERVICE_USER}.service" >/dev/null

# ── 10. Optional firewall ────────────────────────────────────────────
if [[ "$CONFIGURE_UFW" == "1" ]]; then
  log "Configuring ufw (SSH + port ${PORT})"
  ufw allow OpenSSH >/dev/null
  ufw allow "${PORT}/tcp" >/dev/null
  ufw --force enable >/dev/null
else
  warn "Firewall not changed. Open port ${PORT} or put HTTPS proxy/tunnel in front."
fi

# ── 11. Health check ────────────────────────────────────────────────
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
  warn "Health check did not pass yet. Recent PM2 logs:"
  tail -n 80 "$PM2_HOME_DIR/logs/shopprint-control-plane-error.log" 2>/dev/null || true
  tail -n 80 "$PM2_HOME_DIR/logs/shopprint-control-plane-out.log" 2>/dev/null || true
  die "Backend did not become healthy on port ${PORT}."
fi
ok "Backend healthy on port ${PORT}"

# ── 12. Optional Cloudflare Tunnel ───────────────────────────────────
CF_TUNNEL_SCRIPT="$SERVER_DIR/deploy/debian12/cloudflare-tunnel.sh"
tunnel_mode="$CLOUDFLARE_TUNNEL"
[[ "$QUICK_TUNNEL" == "1" ]] && tunnel_mode="quick"
tunnel_token_present=0
if [[ -n "$TUNNEL_TOKEN" || -n "$TUNNEL_TOKEN_FILE" || -s "$SERVER_DIR/config/tunnel_token.txt" ]]; then
  tunnel_token_present=1
fi

run_tunnel() {
  local force_quick="${1:-0}"
  env APP_DIR="$APP_DIR" SERVICE_USER="$SERVICE_USER" PORT="$PORT" \
    PUBLIC_URL="$PUBLIC_URL" TUNNEL_TOKEN="${TUNNEL_TOKEN:-}" \
    TUNNEL_TOKEN_FILE="${TUNNEL_TOKEN_FILE:-}" UPDATE_ENV="$UPDATE_ENV" \
    FORCE_QUICK_TUNNEL="$force_quick" \
    bash "$CF_TUNNEL_SCRIPT" setup
}

case "$tunnel_mode" in
  0|off|false|no)
    ok "Cloudflare Tunnel disabled (CLOUDFLARE_TUNNEL=$tunnel_mode)"
    ;;
  quick)
    [[ -f "$CF_TUNNEL_SCRIPT" ]] || die "Missing $CF_TUNNEL_SCRIPT"
    log "Configuring quick Cloudflare Tunnel"
    run_tunnel 1 || warn "Cloudflare quick tunnel failed; backend is still running locally."
    ;;
  auto)
    [[ -f "$CF_TUNNEL_SCRIPT" ]] || die "Missing $CF_TUNNEL_SCRIPT"
    if [[ "$tunnel_token_present" == "1" ]]; then
      log "Configuring named Cloudflare Tunnel (token detected)"
    else
      log "No tunnel token found; starting quick Cloudflare Tunnel"
    fi
    run_tunnel 0 || warn "Cloudflare tunnel failed; backend is still running locally."
    ;;
  named|1|true|yes)
    [[ "$tunnel_token_present" == "1" ]] || \
      die "CLOUDFLARE_TUNNEL=$tunnel_mode requires TUNNEL_TOKEN, TUNNEL_TOKEN_FILE, or $SERVER_DIR/config/tunnel_token.txt"
    [[ -f "$CF_TUNNEL_SCRIPT" ]] || die "Missing $CF_TUNNEL_SCRIPT"
    log "Configuring named Cloudflare Tunnel"
    run_tunnel 0 || warn "Cloudflare named tunnel failed; backend is still running locally."
    ;;
  *)
    die "Unknown CLOUDFLARE_TUNNEL='$tunnel_mode' (use auto|named|quick|0)"
    ;;
esac

cat <<EOF

Setup complete.
App dir     : ${APP_DIR}
Service user: ${SERVICE_USER}
PM2 status  : qrprintdesk-pm2 status
PM2 logs    : qrprintdesk-pm2 logs shopprint-control-plane
PM2 restart : qrprintdesk-pm2 restart shopprint-control-plane
Env file    : ${ENV_FILE}
Local URLs  : http://127.0.0.1:${PORT}/health
              http://127.0.0.1:${PORT}/print
              http://127.0.0.1:${PORT}/vendor
EOF
if [[ -n "$PUBLIC_URL" ]]; then
  echo "Public URL  : ${PUBLIC_URL}"
else
  echo "Public URL  : set PUBLIC_URL/DOMAIN and re-run, or edit ${ENV_FILE}"
fi
if [[ "$tunnel_mode" != "0" && "$tunnel_mode" != "off" && "$tunnel_mode" != "false" && "$tunnel_mode" != "no" ]]; then
  echo "Tunnel      : sudo bash $CF_TUNNEL_SCRIPT status"
fi
echo "Next        : add payment/R2 keys in ${ENV_FILE}; tunnel status: sudo bash $CF_TUNNEL_SCRIPT status"
