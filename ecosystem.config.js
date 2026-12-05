module.exports = {
  apps: [
    {
      name: "discord-spam-bot-js",
      script: "src/index.ts",
      interpreter: "bun",
      autorestart: true,
      restart_delay: 5000,
      max_restarts: 10,
      min_uptime: "30s",
      max_memory_restart: "256M",
      env_file: ".env",
      time: true,
    },
  ],
};