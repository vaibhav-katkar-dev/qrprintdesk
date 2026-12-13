const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'shopprint-control-plane',
      script: path.join(__dirname, 'dist/server.js'),
      cwd: __dirname,
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1100M',
      min_uptime: 10000,
      max_restarts: 10,
      env: {
        NODE_ENV: 'production',
        NODE_OPTIONS: '--max-old-space-size=768'
      },
      error_file: 'logs/pm2-error.log',
      out_file: 'logs/pm2-out.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      kill_timeout: 5000
    }
  ]
};
