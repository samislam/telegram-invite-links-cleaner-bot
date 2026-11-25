/**
 * pm2 process file.
 *
 *   bun run deploy                       # install, migrate, (re)start under pm2
 *   pm2 logs link-cleaner-bot            # follow logs
 *   pm2 save && pm2 startup              # survive server reboots (once)
 *
 * Anti-ban notes:
 * - EXACTLY ONE instance, fork mode. Two processes polling the same bot token get 409 Conflict
 *   from Telegram and would double every send. Never use cluster mode or instances > 1.
 * - Exponential restart backoff: a crash loop must not hammer Telegram with startup calls.
 * - kill_timeout gives the bot time to stop polling and close the database cleanly.
 */
module.exports = {
  apps: [
    {
      name: 'link-cleaner-bot',
      cwd: __dirname,
      script: './src/index.ts',
      interpreter: 'bun',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      watch: false,
      // a restart that crashes again quickly waits longer each time (100 ms → … → max 15 s)
      exp_backoff_restart_delay: 100,
      // considered a crash loop (and backoff applies) if it dies within 30 s of starting
      min_uptime: 30_000,
      max_restarts: 50,
      kill_timeout: 10_000,
      max_memory_restart: '512M',
      time: true,
      merge_logs: true,
      env: {
        // Bun then loads .env.production and .env.local from cwd (not .env.development)
        NODE_ENV: 'production',
      },
    },
  ],
}
