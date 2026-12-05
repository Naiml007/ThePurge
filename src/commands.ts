import {
  MessageFlags,
  type ApplicationCommandData,
  type Client,
  type Interaction,
} from "discord.js";
import { purgeCommand, runPurge } from "./purge";
import { pingCommand, runPing } from "./ping";
import { errorMessage } from "./errors";

const COMMANDS: ApplicationCommandData[] = [purgeCommand, pingCommand];

export async function registerCommands(client: Client) {
  for (const guild of client.guilds.cache.values()) {
    const registered = await (guild.commands.cache.size > 0
      ? guild.commands.fetch()
      : Promise.resolve(guild.commands.cache));
    for (const definition of COMMANDS) {
      const existing = registered.find((command) => command.name === definition.name);
      if (existing) {
        await guild.commands.edit(existing.id, definition);
      } else {
        await guild.commands.create(definition);
      }
    }
  }
}

export async function handleInteraction(interaction: Interaction) {
  if (!interaction.isChatInputCommand()) return;

  try {
    switch (interaction.commandName) {
      case "purge": {
        const targetUser = interaction.options.getUser("user");
        const channel = interaction.options.getChannel("channel");
        await runPurge(interaction, targetUser?.id ?? null, channel?.id ?? null);
        break;
      }
      case "ping": {
        await runPing(interaction);
        break;
      }
    }
  } catch (error) {
    console.error(`Command error (${interaction.commandName}):`, error);
    if (interaction.replied || interaction.deferred) {
      await interaction
        .editReply({ content: `Command failed: ${errorMessage(error)}` })
        .catch(() => {});
    } else {
      await interaction
        .reply({ content: `Command failed: ${errorMessage(error)}`, flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  }
}
