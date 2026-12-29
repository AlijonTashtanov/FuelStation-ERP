module.exports = {
  apps: [
    {
      name: 'azs-erp',
      script: 'dist/main.js',
      cwd: '/home/silkwaylabs/azs-erp/backend',
      // Cluster mode with ONE worker: in the cloud the backend opens no physical
      // serial port (columns connect via agents/sim), so a single cluster worker
      // is safe AND gives `pm2 reload` a zero-downtime handoff — PM2 keeps the
      // listening socket while the new worker boots, so nginx never hits a dead
      // upstream (no more 502s for the few seconds of a deploy). Deploy with
      // `pm2 reload azs-erp` (NOT restart) to get the graceful swap.
      instances: 1,
      exec_mode: 'cluster',
      autorestart: true,
      max_memory_restart: '1G',
      // Give the new worker time to finish Nest bootstrap before PM2 expects it
      // to be listening, and the old worker time to drain on SIGINT.
      listen_timeout: 15000,
      kill_timeout: 8000,
      env: {
        NODE_ENV: 'production',
        TZ: 'Asia/Tashkent',
      },
      out_file: '/home/silkwaylabs/.pm2/logs/azs-erp-out.log',
      error_file: '/home/silkwaylabs/.pm2/logs/azs-erp-error.log',
      merge_logs: true,
      time: true,
      // Tashkent time in PM2's per-line timestamp (with TZ above + server tz).
      log_date_format: 'YYYY-MM-DD HH:mm:ss',
    },
  ],
};
