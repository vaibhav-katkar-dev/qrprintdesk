# QrPrintDesk on Debian 12 VPS

`setup.sh` installs Node.js 22, MongoDB Community 8.0, production npm dependencies, seeds the DB, and runs the control plane as a systemd service named `qrprintdesk`.

## One-time deploy

```bash
git clone https://github.com/vaibhav-katkar-dev/qrprintdesk.git
cd qrprintdesk
sudo PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup.sh
```

If you already cloned the repo, just run the `sudo ... setup.sh` line from the repo root.

## Common options

```bash
# Use MongoDB Atlas / external Mongo instead of local mongod
sudo INSTALL_MONGODB=0 \
     MONGO_URI='mongodb+srv://user:pass@cluster.example.mongodb.net/?retryWrites=true&w=majority' \
     PUBLIC_URL=https://print.example.com \
     bash server/deploy/debian12/setup.sh

# Use Cloudflare R2 for object storage instead of local disk
sudo STORAGE_MODE=r2 PUBLIC_URL=https://print.example.com bash server/deploy/debian12/setup.sh
```

After setup, edit `server/.env` for payment gateway keys, R2 credentials, WhatsApp, Google login, etc., then restart:

```bash
sudo systemctl restart qrprintdesk
```

## Verify

```bash
sudo systemctl status qrprintdesk
curl http://127.0.0.1:3000/health
sudo journalctl -u qrprintdesk -f
```

Customer/vendor entry points once HTTPS is in front of port `3000`:

- Landing: `/`
- Customer print PWA: `/print` or `/shop/<shopSlug>`
- Vendor portal: `/vendor`
- Admin dashboard: `/admin`

## Updates

```bash
cd /path/to/qrprintdesk
git pull
cd server
sudo npm ci --omit=dev
sudo systemctl restart qrprintdesk
```

## Notes

- The script expects Debian 12 (`bookworm`) on `amd64`.
- MongoDB 8 requires a CPU with AVX. If your VPS lacks AVX, use `INSTALL_MONGODB=0` with Atlas/external MongoDB.
- The script does not open firewall ports or configure HTTPS. Put nginx/Caddy or a Cloudflare Tunnel in front of port `3000` for public traffic.
