import {
  ApplicationCommandOptionType,
  ChannelType,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  type ApplicationCommandData,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type GuildTextBasedChannel,
  type Message,
} from "discord.js";
import { errorMessage } from "./errors";

export const BATCH_SIZE = 100;
export const MAX_MESSAGE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const parsedDelay = Number(process.env.PURGE_BATCH_DELAY_MS ?? 1000);
export const BATCH_DELAY_MS = Number.isFinite(parsedDelay) && parsedDelay > 0 ? parsedDelay : 1000;
const parsedIgnoredRoles = process.env.IGNORED_ROLES ?? "";
export const IGNORED_ROLES = new Set(
  parsedIgnoredRoles.split(",").map((id) => id.trim()).filter(Boolean),
);
const PROGRESS_EVERY_CHANNELS = 5;

export const purgeCommand: ApplicationCommandData = {
  name: "purge",
  description: "Delete messages across channels, optionally filtered by user or channel",
  options: [
    {
      name: "user",
      description: "Only delete messages from this user",
      type: ApplicationCommandOptionType.User,
      required: false,
    },
    {
      name: "channel",
      description: "Only purge this channel (default: all eligible channels)",
      type: ApplicationCommandOptionType.Channel,
      required: false,
      channelTypes: [ChannelType.GuildText, ChannelType.GuildAnnouncement],
    },
  ],
};

export interface PurgeStats {
  deleted: number;
  skippedOld: number;
  pinned: number;
  ignored: number;
  batches: number;
}

export interface BatchFilterResult {
  deleteIds: string[];
  hasMatch: boolean;
  pinnedCount: number;
  skippedOld: number;
  skippedIgnored: number;
}

export function getPurgeableChannels(
  channels: Iterable<GuildBasedChannel>,
  botId: string,
  selectedChannelId: string | null = null,
) {
  const purgeable = [];
  for (const channel of channels) {
    if (selectedChannelId !== null && channel.id !== selectedChannelId) continue;
    if (!channel.isTextBased() || channel.isThread()) continue;
    const channelPerms = channel.permissionsFor(botId);
    if (
      channelPerms?.has(PermissionsBitField.Flags.ManageMessages) &&
      channelPerms.has(PermissionsBitField.Flags.ReadMessageHistory)
    ) {
      purgeable.push(channel);
    }
  }
  return purgeable;
}

export function filterBatch(
  messages: Iterable<Message>,
  targetUserId: string | null,
  maxAgeMs = MAX_MESSAGE_AGE_MS,
  ignoredUserIds: ReadonlySet<string> | null = null,
): BatchFilterResult {
  const now = Date.now();
  const deleteIds: string[] = [];
  let hasMatch = false;
  let pinnedCount = 0;
  let skippedOld = 0;
  let skippedIgnored = 0;
  for (const message of messages) {
    if (message.pinned) {
      pinnedCount++;
      continue;
    }
    if (ignoredUserIds?.has(message.author.id)) {
      skippedIgnored++;
      continue;
    }
    if (targetUserId !== null && message.author.id !== targetUserId) continue;
    hasMatch = true;
    // Discord only accepts messages strictly younger than 14 days; at the
    // boundary the whole bulk call would be rejected, so use `<`.
    if (now - message.createdTimestamp < maxAgeMs) {
      deleteIds.push(message.id);
    } else {
      skippedOld++;
    }
  }
  return { deleteIds, hasMatch, pinnedCount, skippedOld, skippedIgnored };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function purgeChannel(
  channel: GuildTextBasedChannel,
  targetUserId: string | null,
  sleepMs = BATCH_DELAY_MS,
  onProgress: (stats: PurgeStats) => void = () => {},
  ignoredUserIds: ReadonlySet<string> | null = null,
): Promise<PurgeStats> {
  const stats: PurgeStats = { deleted: 0, skippedOld: 0, pinned: 0, ignored: 0, batches: 0 };
  let before: string | undefined;
  while (true) {
    const fetched = await channel.messages.fetch({ limit: BATCH_SIZE, ...(before ? { before } : {}) });
    if (fetched.size === 0) break;

    const { deleteIds, pinnedCount, skippedOld, skippedIgnored } = filterBatch(
      fetched.values(),
      targetUserId,
      MAX_MESSAGE_AGE_MS,
      ignoredUserIds,
    );
    stats.pinned += pinnedCount;
    stats.skippedOld += skippedOld;
    stats.ignored += skippedIgnored;

    if (deleteIds.length > 0) {
      // filterOld=true re-checks the 14-day limit locally so a message that
      // crossed the boundary since filtering cannot fail the whole batch.
      const deleted = await channel.bulkDelete(deleteIds, true);
      stats.deleted += deleted.size;
      stats.batches++;
      try {
        onProgress(stats);
      } catch {
        // progress reporting must never abort the purge
      }
    }

    const oldest = fetched.last()!;
    if (Date.now() - oldest.createdTimestamp > MAX_MESSAGE_AGE_MS) break;

    before = oldest.id;
    await sleep(sleepMs);
  }
  return stats;
}

async function collectIgnoredUserIds(guild: Guild): Promise<Set<string>> {
  if (IGNORED_ROLES.size === 0) return new Set();

  let members = guild.members.cache;
  if (guild.client.options.intents.has(GatewayIntentBits.GuildMembers)) {
    try {
      members = await guild.members.fetch();
    } catch {
      // fall back to whatever is cached
    }
  }

  return new Set(
    members
      .filter((member) => member.roles.cache.some((role) => IGNORED_ROLES.has(role.id)))
      .keys(),
  );
}

export async function runPurge(
  interaction: ChatInputCommandInteraction,
  targetUserId: string | null,
  selectedChannelId: string | null = null,
) {
  const member = interaction.member as GuildMember | null;
  if (
    !member?.permissions.has(PermissionsBitField.Flags.Administrator) &&
    !member?.permissions.has(PermissionsBitField.Flags.ManageMessages)
  ) {
    await interaction.reply({
      content: "You need the **Administrator** or **Manage Messages** permission to purge.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Commands are registered per guild, so this is always a guild interaction.
  const guild = interaction.guild!;

  const ignoredUserIds = await collectIgnoredUserIds(guild);
  if (targetUserId !== null && ignoredUserIds.has(targetUserId)) {
    await interaction.reply({
      content: "That user holds an ignored role and cannot be purged.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const botId = interaction.client.user.id;
  const channels = getPurgeableChannels(guild.channels.cache.values(), botId, selectedChannelId);
  if (selectedChannelId !== null && channels.length === 0) {
    await interaction.editReply({
      content: "The selected channel is unavailable for purging or the bot lacks the required permissions.",
    });
    return;
  }

  const total = { deleted: 0, skippedOld: 0, pinned: 0, ignored: 0 };
  const failed: string[] = [];
  let processed = 0;

  for (const channel of channels) {
    try {
      const stats = await purgeChannel(channel as GuildTextBasedChannel, targetUserId, BATCH_DELAY_MS, () => {}, ignoredUserIds);
      total.deleted += stats.deleted;
      total.skippedOld += stats.skippedOld;
      total.pinned += stats.pinned;
      total.ignored += stats.ignored;
    } catch (error) {
      failed.push(`<#${channel.id}> (${errorMessage(error)})`);
    }
    processed++;
    if (processed % PROGRESS_EVERY_CHANNELS === 0) {
      await interaction
        .editReply({
          content: `Purging... ${processed}/${channels.length} channels, ${total.deleted.toLocaleString()} messages deleted`,
        })
        .catch(() => {});
    }
    await sleep(Math.min(BATCH_DELAY_MS, 250));
  }

  const who = targetUserId ? `<@${targetUserId}>` : "**everyone**";
  const summary =
    `🗑️ **Purge complete**\n` +
    `**Target:** ${who}\n` +
    `**Channels scanned:** ${channels.length}\n` +
    `**Messages deleted:** ${total.deleted.toLocaleString()}\n` +
    `**Skipped (older than 14 days):** ${total.skippedOld.toLocaleString()}\n` +
    `**Pinned preserved:** ${total.pinned.toLocaleString()}` +
    (total.ignored > 0 ? `\n**Protected roles preserved:** ${total.ignored.toLocaleString()}` : "") +
    (failed.length > 0 ? `\n**Failed channels:** ${failed.join(", ")}` : "");

  await interaction.editReply({ content: summary }).catch((error) => {
    console.error(
      `Could not send purge summary to interaction (purge itself completed): ${errorMessage(error)}`,
    );
  });

  const logChannelId = process.env.LOG_CHANNEL_ID;
  if (logChannelId) {
    try {
      const logChannel = await interaction.client.channels.fetch(logChannelId);
      if (logChannel?.isSendable()) {
        await logChannel.send(summary);
      }
    } catch (error) {
      console.error("Could not send purge summary to log channel:", errorMessage(error));
    }
  }
}
