#!/usr/bin/env bash
# Cloudflare Tunnel helper for QrPrintDesk on Debian 12.
# Linux equivalent of the Windows cloudflared helpers:
#   DOWNLOAD_CLOUDFLARE_TUNNEL.bat / SETUP_CLOUDFLARE_STATIC_DOMAIN.bat /
#   START_BACKGROUND.bat tunnel section.
#
# Usage:
#   sudo bash server/deploy/debian12/cloudflare-tunnel.sh setup
#   sudo TUNNEL_TOKEN='...' bash server/deploy/debian12/cloudflare-tunnel.sh token
#   sudo bash server/deploy/debian12/cloudflare-tunnel.sh status|logs|stop
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  exec sudo bash "$0" "$@"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -n "${APP_DIR:-}" ]]; then
  APP_DIR="$(cd "$APP_DIR" && pwd)"
  SERVER_DIR="$APP_DIR/server"
else
  SERVER_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
  APP_DIR="$(dirname "$SERVER_DIR")"
fi

SERVICE_USER="${SERVICE_USER:-qrprintdesk}"
SERVICE_GROUP="$(id -gn "$SERVICE_USER" 2>/dev/null || echo "$SERVICE_USER")"
APP_NAME="shopprint-control-plane"
PM2_HOME_DIR="$APP_DIR/.pm2"
QUICK_UNIT="cloudflared-quick.service"
NAMED_UNIT="cloudflared.service"
CONFIG_DIR="$SERVER_DIR/config"
TOKEN_FILE="${TUNNEL_TOKEN_FILE:-$CONFIG_DIR/tunnel_token.txt}"
PORT="${PORT:-$(grep -E '^PORT=' "$SERVER_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- || true)}"
PORT="${PORT:-3000}"
LOCAL_URL="http://127.0.0.1:${PORT}"
SVC_PATH="/usr/local/bin:/usr/bin:/bin"

env_val() {
  grep -E "^$1=" "$SERVER_DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' || true
}

public_url_candidate() {
  local url="${PUBLIC_URL:-}"
  [[ -z "$url" ]] && url="$(env_val PUBLIC_URL)"
  [[ -z "$url" ]] && url="$(env_val SERVER_BASE_URL)"
  [[ -z "$url" ]] && url="$(env_val SERVER_URL)"
  printf '%s' "${url%/}"
}

log()  { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m[ok]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: sudo bash $0 <command>

Commands:
  setup       Install cloudflared and start the tunnel.
              Token order: TUNNEL_TOKEN env -> CLOUDFLARE_TUNNEL_TOKEN/TUNNEL_TOKEN
              in server/.env -> server/config/tunnel_token.txt.
              With a token it starts a static named tunnel; otherwise a
              quick trycloudflare.com tunnel.
  token       Save a Cloudflare Tunnel token to $TOKEN_FILE (gitignored).
              Reads TUNNEL_TOKEN env or prompts interactively.
  status      Show cloudflared service status and detected public URL.
  summary     Print concise Cloudflare status + public URL for START_SERVER.sh.
  logs        Show recent cloudflared logs (FOLLOW=1 to tail -f).
  stop        Stop/disable cloudflared tunnel services.

Env:
  APP_DIR=/opt/qrprintdesk PORT=3000 SERVICE_USER=qrprintdesk
  TUNNEL_TOKEN=... TUNNEL_TOKEN_FILE=... PUBLIC_URL=https://print.example.com
  UPDATE_ENV=1   Write detected/quick URL into server/.env and restart PM2.
  START_QUICK_TUNNEL=1 is handled by START_SERVER.sh.
EOF
}

cf_bin() {
  if command -v cloudflared >/dev/null 2>&1; then
    command -v cloudflared
  elif [[ -x /usr/local/bin/cloudflared ]]; then
    echo /usr/local/bin/cloudflared
  elif [[ -x /usr/bin/cloudflared ]]; then
    echo /usr/bin/cloudflared
  else
    return 1
  fi
}

install_cloudflared() {
  if cf_bin >/dev/null 2>&1; then
    return 0
  fi

  log "Installing cloudflared"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y curl ca-certificates gnupg >/dev/null

  if curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-main.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared bookworm main" > /etc/apt/sources.list.d/cloudflared.list \
    && apt-get update \
    && apt-get install -y cloudflared >/dev/null; then
    ok "cloudflared installed via Cloudflare apt repo"
    return 0
  fi

  warn "Cloudflare apt repo install failed; falling back to GitHub binary"
  curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared
  chmod 755 /usr/local/bin/cloudflared
  ok "cloudflared installed to /usr/local/bin/cloudflared"
}

read_token() {
  local token="${TUNNEL_TOKEN:-}"
  if [[ -z "$token" ]]; then
    token="$(env_val CLOUDFLARE_TUNNEL_TOKEN)"
  fi
  if [[ -z "$token" ]]; then
    token="$(env_val TUNNEL_TOKEN)"
  fi
  if [[ -z "$token" && -f "$TOKEN_FILE" ]]; then
    token="$(tr -d '[:space:]' < "$TOKEN_FILE" || true)"
  fi
  printf '%s' "$token"
}

save_token() {
  local token="${TUNNEL_TOKEN:-}"
  if [[ -z "$token" && -t 0 ]]; then
    read -rsp "Paste Cloudflare Tunnel Token: " token
    echo
  fi
  token="$(printf '%s' "$token" | tr -d '[:space:]')"
  [[ -n "$token" ]] || die "Token is empty. Set TUNNEL_TOKEN or run interactively."

  install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$CONFIG_DIR"
  printf '%s\n' "$token" > "$TOKEN_FILE"
  chown "$SERVICE_USER:$SERVICE_GROUP" "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
  ok "Saved tunnel token to $TOKEN_FILE (gitignored)"
  echo "Next: sudo bash $0 setup"
}

update_env_urls() {
  local url="${1%/}"
  local env_file="$SERVER_DIR/.env"
  [[ -f "$env_file" ]] || { warn "$env_file missing; set SERVER_BASE_URL/SERVER_URL/PUBLIC_URL manually"; return 0; }

  local key
  for key in SERVER_BASE_URL SERVER_URL PUBLIC_URL; do
    if grep -q "^${key}=" "$env_file"; then
      sed -i "s|^${key}=.*|${key}=${url}|" "$env_file"
    else
      printf '%s=%s\n' "$key" "$url" >> "$env_file"
    fi
  done
  chown "$SERVICE_USER:$SERVICE_GROUP" "$env_file"
  chmod 600 "$env_file"
  ok "Updated SERVER_BASE_URL/SERVER_URL/PUBLIC_URL to $url"

  local pm2_bin
  pm2_bin="$(command -v pm2 || true)"
  if [[ -n "$pm2_bin" ]]; then
    runuser -u "$SERVICE_USER" -- env HOME="$APP_DIR" PM2_HOME="$PM2_HOME_DIR" PATH="$SVC_PATH" \
      "$pm2_bin" restart "$APP_NAME" >/dev/null 2>&1 || \
      warn "Could not restart PM2 app automatically; run: qrprintdesk-pm2 restart $APP_NAME"
  else
    warn "pm2 not found; restart backend manually to apply new URL"
  fi
}

setup_named() {
  local token="$1"
  local cf
  cf="$(cf_bin)"

  log "Configuring static Cloudflare Tunnel (named tunnel)"
  systemctl disable --now "$QUICK_UNIT" >/dev/null 2>&1 || true

  if systemctl cat "$NAMED_UNIT" >/dev/null 2>&1; then
    warn "$NAMED_UNIT already exists; reinstalling with the provided token"
    "$cf" service uninstall >/dev/null 2>&1 || true
    systemctl daemon-reload || true
  fi

  "$cf" service install "$token"
  systemctl daemon-reload
  systemctl enable --now "$NAMED_UNIT"
  systemctl restart "$NAMED_UNIT" || true
  ok "Named tunnel service is enabled"
  cat <<EOF
Public hostname is configured in Cloudflare Zero Trust -> Networks -> Tunnels.
Point it to: $LOCAL_URL
Then set SERVER_BASE_URL/SERVER_URL/PUBLIC_URL to that https hostname.
EOF
  if [[ -n "${PUBLIC_URL:-}" ]]; then
    update_env_urls "$PUBLIC_URL"
  fi
}

quick_url_from_logs() {
  journalctl -u "$QUICK_UNIT" -n 300 --no-pager -o cat 2>/dev/null \
    | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' \
    | tail -1 || true
}

setup_quick() {
  local cf
  cf="$(cf_bin)"

  log "Starting quick Cloudflare Tunnel (random trycloudflare.com URL)"
  cat > "/etc/systemd/system/${QUICK_UNIT}" <<EOF
[Unit]
Description=QrPrintDesk quick Cloudflare Tunnel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_GROUP}
ExecStart=${cf} tunnel --url ${LOCAL_URL}
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now "$QUICK_UNIT"

  local url=""
  for _ in $(seq 1 30); do
    url="$(quick_url_from_logs || true)"
    [[ -n "$url" ]] && break
    sleep 1
  done

  if [[ -z "$url" ]]; then
    warn "Quick tunnel started but URL not found yet. Check: journalctl -u $QUICK_UNIT -f"
    return 0
  fi

  ok "Public URL: $url"
  cat <<EOF
This is an ephemeral trycloudflare.com URL; it changes when the tunnel restarts.
For a stable domain, create a named tunnel in Cloudflare Zero Trust and save its token:
  sudo TUNNEL_TOKEN='...' bash $0 token
  sudo bash $0 setup
EOF
  if [[ "${UPDATE_ENV:-0}" == "1" ]]; then
    update_env_urls "$url"
  else
    echo "To use it now, set SERVER_BASE_URL/SERVER_URL/PUBLIC_URL to $url in $SERVER_DIR/.env"
  fi
}

cmd_setup() {
  install_cloudflared
  if [[ "${FORCE_QUICK_TUNNEL:-0}" == "1" ]]; then
    setup_quick
    ok "Cloudflare Tunnel setup finished"
    return 0
  fi
  local token
  token="$(read_token)"
  if [[ -n "$token" ]]; then
    setup_named "$token"
  else
    setup_quick
  fi
  ok "Cloudflare Tunnel setup finished"
}

cmd_summary() {
  local named_active=0 quick_active=0 mode="inactive" url health
  if systemctl is-active --quiet "$NAMED_UNIT"; then named_active=1; fi
  if systemctl is-active --quiet "$QUICK_UNIT"; then quick_active=1; fi
  if [[ "$named_active" == "1" ]]; then mode="named"; elif [[ "$quick_active" == "1" ]]; then mode="quick"; fi

  url="$(public_url_candidate)"
  if [[ -z "$url" && "$mode" == "quick" ]]; then url="$(quick_url_from_logs || true)"; fi

  if [[ "$mode" == "inactive" ]]; then
    printf 'Cloudflare Tunnel : INACTIVE\n'
  else
    printf 'Cloudflare Tunnel : ACTIVE (%s)\n' "$mode"
  fi
  if [[ -n "$url" ]]; then
    printf 'Public URL        : %s\n' "$url"
    printf 'Public Health     : %s/health\n' "$url"
    if curl -fsS --max-time 5 "${url}/health" >/dev/null 2>&1; then
      printf 'Public Reachable  : yes\n'
    else
      printf 'Public Reachable  : not yet / check tunnel logs\n'
    fi
  else
    printf 'Public URL        : (not detected yet)\n'
    if [[ "$mode" == "named" ]]; then
      printf 'Hint              : set PUBLIC_URL/SERVER_BASE_URL in %s/.env to the tunnel hostname\n' "$SERVER_DIR"
    fi
  fi
}

cmd_status() {
  echo "Token file : ${TOKEN_FILE}"
  if [[ -s "$TOKEN_FILE" ]]; then echo "Token      : present (hidden)"; else echo "Token      : missing"; fi
  echo
  systemctl status "$NAMED_UNIT" --no-pager 2>/dev/null || true
  echo
  systemctl status "$QUICK_UNIT" --no-pager 2>/dev/null || true
  local url
  url="$(quick_url_from_logs || true)"
  if [[ -n "$url" ]]; then echo "Quick URL  : $url"; fi
}

cmd_logs() {
  if [[ "${FOLLOW:-0}" == "1" ]]; then
    journalctl -u "$NAMED_UNIT" -u "$QUICK_UNIT" -f --no-pager
  else
    journalctl -u "$NAMED_UNIT" -u "$QUICK_UNIT" -n "${LINES:-120}" --no-pager
  fi
}

cmd_stop() {
  systemctl disable --now "$NAMED_UNIT" "$QUICK_UNIT" >/dev/null 2>&1 || true
  ok "Stopped cloudflared services"
}

main() {
  local cmd="${1:-setup}"
  if [[ $# -gt 0 ]]; then shift; fi
  case "$cmd" in
    setup|start)   cmd_setup ;;
    token|save-token) save_token ;;
    summary)       cmd_summary ;;
    status)        cmd_status ;;
    logs)          cmd_logs ;;
    stop)          cmd_stop ;;
    -h|--help|help) usage ;;
    *) die "Unknown command: $cmd"; usage ;;
  esac
}

main "$@"
