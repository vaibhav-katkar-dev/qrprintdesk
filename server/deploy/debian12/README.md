# QrPrintDesk on Debian 12 VPS

Recommended for a fresh VPS: `setup-all.sh` is a single root-run provisioner. It installs git, Node.js 22, MongoDB Community 8.0, PM2, clones the repo to `/opt/qrprintdesk`, writes `server/.env`, installs production dependencies, seeds MongoDB, starts the backend under PM2, and enables PM2 resurrect on boot.

## One-time deploy (fresh VPS)

```bash
sudo PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup-all.sh
```

If you download just the script, run `sudo bash setup-all.sh` — it clones the repo itself.

## Common options

```bash
# Use MongoDB Atlas / external Mongo instead of local mongod
sudo INSTALL_MONGODB=0 \
     MONGO_URI='mongodb+srv://user:pass@cluster.example.mongodb.net/?retryWrites=true&w=majority' \
     PUBLIC_URL=https://print.example.com \
     bash server/deploy/debian12/setup-all.sh

# Use Cloudflare R2 for object storage instead of local disk
sudo STORAGE_MODE=r2 PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup-all.sh

# Optional: open SSH + app port with ufw (only if you know your SSH setup)
sudo CONFIGURE_UFW=1 PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup-all.sh
```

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

## Alternative: existing clone + systemd

`setup.sh` is the lighter repo-local installer for an already-cloned checkout. It uses Node.js 22, MongoDB 8, `npm ci --omit=dev`, seeds the DB, and runs the control plane as a systemd service named `qrprintdesk`.

```bash
cd /path/to/qrprintdesk
sudo PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup.sh
```

## Notes

- Both scripts expect Debian 12 (`bookworm`) on `amd64`.
- MongoDB 8 requires a CPU with AVX. If your VPS lacks AVX, use `INSTALL_MONGODB=0` with Atlas/external MongoDB.
- The scripts do not configure HTTPS by default. Put nginx/Caddy or a Cloudflare Tunnel in front of port `3000` for public traffic.
