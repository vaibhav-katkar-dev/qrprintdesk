# QrPrintDesk on Debian 12 VPS

MongoDB is expected on **MongoDB Atlas** — the scripts do not install or run a local `mongod`. You must provide `MONGO_URI` (`mongodb+srv://...`).

Recommended for a fresh VPS: `setup-all.sh` is a single root-run provisioner. It installs git, Node.js 22, PM2, clones the repo to `/opt/qrprintdesk`, writes `server/.env`, installs production dependencies, seeds the database, starts the backend under PM2, and enables PM2 resurrect on boot.

## One-time deploy (fresh VPS)

```bash
sudo \
  MONGO_URI='mongodb+srv://user:pass@cluster.example.mongodb.net/?retryWrites=true&w=majority' \
  PUBLIC_URL=https://print.example.com \
  bash server/deploy/debian12/setup-all.sh
```

If you download just the script, run `sudo bash setup-all.sh` — it clones the repo itself.

## Common options

```bash
# Use Cloudflare R2 for object storage instead of local disk
sudo MONGO_URI='mongodb+srv://...' STORAGE_MODE=r2 PUBLIC_URL=https://print.example.com \
  bash server/deploy/debian12/setup-all.sh

# Optional: open SSH + app port with ufw (only if you know your SSH setup)
sudo MONGO_URI='mongodb+srv://...' CONFIGURE_UFW=1 PUBLIC_URL=https://print.example.com \
  bash server/deploy/debian12/setup-all.sh

# Cloudflare Tunnel in the same one-shot setup
# named/static tunnel (recommended): provide the token, PUBLIC_URL must match the tunnel hostname
sudo MONGO_URI='mongodb+srv://...' PUBLIC_URL=https://print.example.com \
  TUNNEL_TOKEN='...' bash server/deploy/debian12/setup-all.sh

# quick random trycloudflare.com URL
sudo MONGO_URI='mongodb+srv://...' CLOUDFLARE_TUNNEL=quick \
  bash server/deploy/debian12/setup-all.sh
```

## Deliver env safely (recommended)

Do **not** paste secrets in chat or commit them. Two safe options:

1. On the VPS, edit directly (secrets never leave the server):
   ```bash
   sudo nano /opt/qrprintdesk/server/.env
   sudo chown qrprintdesk:qrprintdesk /opt/qrprintdesk/server/.env
   sudo chmod 600 /opt/qrprintdesk/server/.env
   ```

2. Prepare a gitignored env file locally (e.g. `server/.env.vps` — `.env*` is ignored), copy it to the VPS, then let `setup-all.sh` install it:
   ```bash
   # from your local machine
   scp server/.env.vps root@YOUR_VPS_IP:/root/.env.qrprintdesk

   # on the VPS
   sudo ENV_FILE=/root/.env.qrprintdesk \
        MONGO_URI='mongodb+srv://...' PUBLIC_URL='https://print.example.com' \
        bash /opt/qrprintdesk/server/deploy/debian12/setup-all.sh
   ```
   `setup-all.sh` installs that file as `/opt/qrprintdesk/server/.env` with `0600` and `qrprintdesk` ownership, then applies non-secret defaults on top.

After setup, edit `/opt/qrprintdesk/server/.env` for payment gateway keys, R2 credentials, WhatsApp, Google login, etc., then restart:

```bash
qrprintdesk-pm2 restart shopprint-control-plane
```

## Verify

```bash
qrprintdesk-pm2 status
qrprintdesk-pm2 logs shopprint-control-plane
curl http://127.0.0.1:3000/health
systemctl status pm2-qrprintdesk
```

Customer/vendor entry points once HTTPS is in front of port `3000`:

- Landing: `/`
- Customer print PWA: `/print` or `/shop/<shopSlug>`
- Vendor portal: `/vendor`
- Admin dashboard: `/admin`

## Updates

```bash
cd /opt/qrprintdesk
git pull
sudo -u qrprintdesk bash -c 'cd /opt/qrprintdesk/server && npm ci --omit=dev'
qrprintdesk-pm2 restart shopprint-control-plane
```

Or re-run the provisioner; it pulls `main`, reinstalls deps, reseeds, and restarts PM2.

## Quick start / restart

From the repo root on the VPS:

```bash
cd /opt/qrprintdesk
sudo bash START_SERVER.sh
```

It checks Node/PM2/`.env`/`MONGO_URI`/deps, installs PM2 or deps if missing, repairs the PM2 wrapper + boot-resurrect paths for this app dir, frees stale app processes on the port, starts `shopprint-control-plane` under PM2, waits for `/health`, prints status/URLs, and exits non-zero with logs if the backend is not healthy.

`START_SERVER.sh` also ensures the Cloudflare Tunnel by default: named/static if `server/config/tunnel_token.txt` or `TUNNEL_TOKEN` exists, otherwise a quick `trycloudflare.com` URL that is written back into `server/.env`. Disable with `sudo START_CLOUDFLARE_TUNNEL=0 bash START_SERVER.sh`; force quick with `START_CLOUDFLARE_TUNNEL=quick`.

## Cloudflare Tunnel (public HTTPS)

Linux equivalent of the Windows `cloudflared` helpers:

```bash
# Save a named-tunnel token (from Cloudflare Zero Trust -> Networks -> Tunnels)
sudo TUNNEL_TOKEN='...' bash server/deploy/debian12/cloudflare-tunnel.sh token

# Install cloudflared and start the tunnel
sudo bash server/deploy/debian12/cloudflare-tunnel.sh setup

# Quick tunnel with a random trycloudflare.com URL
sudo bash server/deploy/debian12/cloudflare-tunnel.sh setup   # no token file present

# Status / logs / stop
sudo bash server/deploy/debian12/cloudflare-tunnel.sh status
sudo FOLLOW=1 bash server/deploy/debian12/cloudflare-tunnel.sh logs
sudo bash server/deploy/debian12/cloudflare-tunnel.sh stop
```

Token file: `/opt/qrprintdesk/server/config/tunnel_token.txt` — gitignored, keep it `0600`. For a stable domain, create a **named tunnel** in Cloudflare Zero Trust and point its public hostname to `http://127.0.0.1:3000`, then set `SERVER_BASE_URL`/`SERVER_URL`/`PUBLIC_URL` to that `https://...` hostname. Quick `trycloudflare.com` URLs are ephemeral and change on restart.

## Alternative: existing clone + systemd

`setup.sh` is the lighter repo-local installer for an already-cloned checkout. It uses Node.js 22, `npm ci --omit=dev`, seeds the database, and runs the control plane as a systemd service named `qrprintdesk`. It also requires `MONGO_URI` (Atlas).

```bash
cd /path/to/qrprintdesk
sudo MONGO_URI='mongodb+srv://...' PUBLIC_URL=https://print.example.com \
  bash server/deploy/debian12/setup.sh
```

## Notes

- Both scripts expect Debian 12 (`bookworm`) on `amd64`.
- No local MongoDB is installed; `MONGO_URI` must point to MongoDB Atlas (or another reachable MongoDB).
- The scripts do not configure HTTPS by default. Put nginx/Caddy or a Cloudflare Tunnel in front of port `3000` for public traffic.
