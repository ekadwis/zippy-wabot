module.exports = {
  apps: [
    {
      name: "zippy-wabot",
      script: "bot.js",
      autorestart: true,
      watch: false,
      max_memory_restart: "300M",
      restart_delay: 5000,
      exp_backoff_restart_delay: 1000,
      max_restarts: 50,
      time: true,
      env: {
        NODE_ENV: "production",
        TZ: "Asia/Jakarta",
      },
    },
  ],
};
