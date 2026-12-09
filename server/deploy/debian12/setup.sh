#!/usr/bin/env bash
# QrPrintDesk VPS setup for Debian 12 (bookworm) x86_64.
#
# Intended flow:
#   git clone https://github.com/vaibhav-katkar-dev/qrprintdesk.git
#   cd qrprintdesk
#   sudo PUBLIC_URL=https://your-domain.example.com bash server/deploy/debian12/setup.sh
#
# Optional env overrides:
#   INSTALL_MONGODB=0        skip local MongoDB (use external MONGO_URI/Atlas)
#   MONGO_URI=...            external MongoDB URI
#   DB_NAME=QrPrintDesk
#   PORT=3000
#   STORAGE_MODE=local|r2
#   PUBLIC_URL=https://...   public base URL for payments + signed file URLs
#   DOMAIN=example.com       shorthand for PUBLIC_URL=https://domain
#   SERVICE_USER=name        user the systemd service runs as (default: sudo user or root)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
SERVER_DIR="$APP_DIR/server"
SERVICE_NAME="qrprintdesk"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
NODE_MAJOR="${NODE_MAJOR:-22}"
MONGO_VERSION="${MONGO_VERSION:-8.0}"
INSTALL_MONGODB="${INSTALL_MONGODB:-1}"
PORT="${PORT:-3000}"
DB_NAME="${DB_NAME:-QrPrintDesk}"
STORAGE_MODE="${STORAGE_MODE:-local}"
PUBLIC_URL="${PUBLIC_URL:-${DOMAIN:+https://$DOMAIN}}"
MONGO_URI="${MONGO_URI:-mongodb://127.0.0.1:27017/}"

log() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()  { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn(){ printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run this script with sudo/root on the VPS."
[[ -f "$SERVER_DIR/package.json" ]] || die "server/package.json not found under $SERVER_DIR"
[[ -f "$SERVER_DIR/package-lock.json" ]] || die "server/package-lock.json not found; git pull the latest repo first."

. /etc/os-release
[[ "${ID:-}" == "debian" && "${VERSION_CODENAME:-}" == "bookworm" ]] || \
  die "This script targets Debian 12 (bookworm). Detected: ${PRETTY_NAME:-unknown}"
[[ "$(dpkg --print-architecture)" == "amd64" ]] || die "This script targets x86_64/amd64."

if [[ -n "${SERVICE_USER:-}" ]]; then
  id "$SERVICE_USER" >/dev/null 2>&1 || die "SERVICE_USER '$SERVICE_USER' does not exist."
elif [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
  SERVICE_USER="$SUDO_USER"
else
  SERVICE_USER="root"
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
log "Using service user: $SERVICE_USER"

log "Installing base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl gnupg ca-certificates apt-transport-https build-essential python3

# ── Node.js ─────────────────────────────────────────────────────────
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

# ── MongoDB ─────────────────────────────────────────────────────────
if [[ "$INSTALL_MONGODB" == "1" ]]; then
  if ! grep -qw avx /proc/cpuinfo; then
    die "CPU does not report AVX; MongoDB 8 requires AVX. Use INSTALL_MONGODB=0 with MongoDB Atlas/external MONGO_URI instead."
  fi

  log "Installing MongoDB Community ${MONGO_VERSION}"
  curl -fsSL "https://pgp.mongodb.com/server-${MONGO_VERSION}.asc" | \
    gpg --dearmor -o "/usr/share/keyrings/mongodb-server-${MONGO_VERSION}.gpg"
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/mongodb-server-${MONGO_VERSION}.gpg] https://repo.mongodb.org/apt/debian bookworm/mongodb-org/${MONGO_VERSION} main" \
    > /etc/apt/sources.list.d/mongodb-org-${MONGO_VERSION}.list
  apt-get update -y
  if dpkg -s mongodb >/dev/null 2>&1; then
    warn "Removing conflicting Debian 'mongodb' package"
    apt-get purge -y mongodb
  fi
  apt-get install -y mongodb-org
  systemctl enable --now mongod

  log "Waiting for mongod"
  for _ in $(seq 1 30); do
    if mongosh --quiet --eval 'db.adminCommand({ ping: 1 })' >/dev/null 2>&1; then
      ok "MongoDB is responding"
      break
    fi
    sleep 2
  done
  mongosh --quiet --eval 'db.adminCommand({ ping: 1 })' >/dev/null || die "mongod did not become ready"
else
  warn "INSTALL_MONGODB=0; make sure MONGO_URI points to a reachable MongoDB."
fi

# ── Application files ───────────────────────────────────────────────
log "Preparing application directory"
cd "$SERVER_DIR"

install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" \
  "$SERVER_DIR/data" "$SERVER_DIR/data/storage" "$SERVER_DIR/logs"

ENV_FILE="$SERVER_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  log "Creating $ENV_FILE from .env.example"
  cp .env.example "$ENV_FILE"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
else
  ok ".env already exists (not overwriting secrets)"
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
  warn "PUBLIC_URL/DOMAIN not set; SERVER_BASE_URL left for manual edit."
fi
ensure_secret LOCAL_STORAGE_SECRET
ensure_secret ADMIN_SECRET_KEY
chown "$SERVICE_USER:$SERVICE_GROUP" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# ── Dependencies ────────────────────────────────────────────────────
log "Installing production dependencies (npm ci --omit=dev)"
npm ci --omit=dev

log "Seeding MongoDB"
npm run seed

# ── systemd service ─────────────────────────────────────────────────
NODE_BIN="$(command -v node)"
cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=QrPrintDesk Control Plane
After=network-online.target mongod.service
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
WorkingDirectory=${SERVER_DIR}
Environment=NODE_ENV=production
ExecStart=${NODE_BIN} ${SERVER_DIR}/node_modules/tsx/dist/cli.mjs ${SERVER_DIR}/src/server.ts
Restart=always
RestartSec=3
TimeoutStopSec=15
LimitNOFILE=65535
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF

log "Enabling systemd service"
systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"
sleep 2
systemctl --no-pager --full status "$SERVICE_NAME" | sed -n '1,18p' || true

ok "Setup complete"
echo
cat <<EOF
Check status : sudo systemctl status ${SERVICE_NAME}
Logs        : sudo journalctl -u ${SERVICE_NAME} -f
Restart     : sudo systemctl restart ${SERVICE_NAME}
Local URLs  : http://127.0.0.1:${PORT}/health
              http://127.0.0.1:${PORT}/print
              http://127.0.0.1:${PORT}/vendor
EOF
if [[ -n "$PUBLIC_URL" ]]; then
  echo "Public URL  : ${PUBLIC_URL}"
else
  echo "Public URL  : set PUBLIC_URL/DOMAIN and re-run, or edit ${ENV_FILE}"
fi
echo "Next        : put HTTPS (nginx/Caddy or Cloudflare Tunnel) in front of port ${PORT}, then set payment + R2 keys in ${ENV_FILE}"
