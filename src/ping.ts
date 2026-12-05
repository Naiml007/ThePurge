import { MessageFlags, type ChatInputCommandInteraction } from "discord.js";

export const pingCommand = {
  name: "ping",
  description: "Check bot latency and uptime",
};

export async function runPing(interaction: ChatInputCommandInteraction) {
  const uptimeMs = interaction.client.uptime ?? 0;
  const seconds = Math.floor(uptimeMs / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  await interaction.reply({
    content:
      `🏓 **Pong!**\n` +
      `**Websocket latency:** ${interaction.client.ws.ping}ms\n` +
      `**Uptime:** ${days}d ${hours}h ${minutes}m`,
    flags: MessageFlags.Ephemeral,
  });
}
