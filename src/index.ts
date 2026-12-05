import {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
  type GuildTextBasedChannel,
  type Message,
} from "discord.js";
import { SpamTracker, BanCooldown, MESSAGE_LIMIT, TIME_WINDOW_MS } from "./spamTracker";
import { registerCommands, handleInteraction } from "./commands";
import { errorMessage } from "./errors";

// Staff roles that should never be automatically banned.
// Set IGNORED_ROLES in .env (comma-separated role IDs).
const IGNORED_ROLES = new Set(
  (process.env.IGNORED_ROLES ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

// How long a banned user is ignored before another ban attempt is allowed.
const BAN_COOLDOWN_MS = 5 * 60 * 1000;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing from .env`);
  return value;
}

const DISCORD_TOKEN = requireEnv("DISCORD_TOKEN");
const TARGET_CHANNEL_ID = requireEnv("TARGET_CHANNEL_ID");
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID;

// user_id -> timestamps of recent messages
const spamTracker = new SpamTracker();
// user_id -> last ban time (suppresses duplicate ban attempts for in-flight spam)
const banCooldown = new BanCooldown({ durationMs: BAN_COOLDOWN_MS });

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  sweepers: {
    messages: {
      interval: 300,
      filter: () => (message) => Date.now() - message.createdTimestamp > 10 * 60 * 1000,
    },
  },
});

client.once(Events.ClientReady, async (ready) => {
  console.log("==================================");
  console.log("Bot online");
  console.log(`Logged in as: ${ready.user.username}`);
  console.log(`Watching channel: ${TARGET_CHANNEL_ID}`);
  console.log(
    `Threshold: ${MESSAGE_LIMIT} messages / ${TIME_WINDOW_MS / 1000} seconds`,
  );
  console.log("==================================");

  await runStartupChecks(ready);

  try {
    await registerCommands(client);
    console.log("Commands registered: /purge, /ping");
  } catch (error) {
    console.error("Could not register commands:", errorMessage(error));
  }
});

async function runStartupChecks(ready: Client<true>) {
  const me = ready.user.id;
  const problems: string[] = [];

  const target = await ready.channels.fetch(TARGET_CHANNEL_ID).catch(() => null);
  if (!target?.isTextBased()) {
    problems.push(`TARGET_CHANNEL_ID (${TARGET_CHANNEL_ID}) is not a channel the bot can see`);
  } else {
    const channel = target as GuildTextBasedChannel;
    const channelPerms = channel.permissionsFor(me);
    const requiredChannel: ReadonlyArray<readonly [bigint, string]> = [
      [PermissionsBitField.Flags.ViewChannel, "View Channel"],
      [PermissionsBitField.Flags.ReadMessageHistory, "Read Message History"],
      [PermissionsBitField.Flags.ManageMessages, "Manage Messages"],
    ];
    for (const [flag, label] of requiredChannel) {
      if (!channelPerms?.has(flag)) problems.push(`missing "${label}" on target channel`);
    }
    const guildPerms = channel.guild.members.me?.permissions;
    if (guildPerms && !guildPerms.has(PermissionsBitField.Flags.BanMembers)) {
      problems.push('missing "Ban Members" server permission (auto-ban will fail)');
    }
  }

  if (LOG_CHANNEL_ID) {
    const logChannel = await ready.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
    if (!logChannel?.isTextBased()) {
      problems.push(`LOG_CHANNEL_ID (${LOG_CHANNEL_ID}) is not a channel the bot can see`);
    } else if (!(logChannel as GuildTextBasedChannel).permissionsFor(me)?.has(PermissionsBitField.Flags.SendMessages)) {
      problems.push(`missing "Send Messages" on log channel (${LOG_CHANNEL_ID})`);
    }
  } else {
    console.warn("[WARN] LOG_CHANNEL_ID not set - moderation logs will not be sent");
  }

  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`[CONFIG] ${problem}`);
    }
    console.error("==================================");
    console.error("Startup checks found issues. Fix them before relying on the bot.");
    console.error("==================================");
  } else {
    console.log("Startup checks: OK");
  }
}

client.on(Events.InteractionCreate, (interaction) => {
  handleInteraction(interaction);
});

client.on(Events.MessageCreate, async (message) => {
  try {
    await handleMessage(message);
  } catch (error) {
    console.error("Message handler error:", error);
  }
});

async function handleMessage(message: Message) {
  // Ignore bots.
  if (message.author.bot) return;

  // Only run inside the target channel.
  if (message.channelId !== TARGET_CHANNEL_ID) return;

  if (!message.inGuild()) return;

  // Member data is included in the gateway message event itself.
  if (!message.member) return;

  // Never auto-ban staff roles.
  if (message.member.roles.cache.some((role) => IGNORED_ROLES.has(role.id))) {
    return;
  }

  const userId = message.author.id;
  if (banCooldown.isActive(userId)) return;

  const triggered = spamTracker.track(userId);
  if (!triggered) return;

  banCooldown.mark(userId);

  console.log(`[SPAM] ${message.author.username} (${userId}) triggered spam protection`);

  // Delete the triggering message first.
  try {
    await message.delete();
  } catch (error) {
    console.error("Could not delete triggering message:", errorMessage(error));
  }

  // Try to remove other recent messages from this user.
  await deleteRecentMessages(message);

  // Ban the user.
  try {
    await message.guild.members.ban(message.author.id, {
      deleteMessageSeconds: 86400,
      reason: `Automatic spam detection: ${MESSAGE_LIMIT} messages within ${TIME_WINDOW_MS / 1000} seconds`,
    });
    console.log(`[BAN] Banned ${message.author.username} (${userId})`);
  } catch (error) {
    console.error(`[BAN FAILED] Could not ban ${message.author.username}:`, errorMessage(error));

    // The ban did not go through, so the user must be tracked and retried
    // immediately instead of being exempt for the cooldown duration.
    banCooldown.clear(userId);

    await log(
      `⚠️ **Ban failed**\n` +
        `**User:** ${message.author.username} (${userId})\n` +
        `**Channel:** <#${message.channelId}>\n` +
        `**Reason:** Spam detected\n` +
        `**Error:** ${errorMessage(error)}`,
    );
    return;
  }

  // Send moderation log.
  await log(
    `🚨 **Automatic Ban**\n` +
      `**User:** ${message.author.username} (${userId})\n` +
      `**Channel:** <#${message.channelId}>\n` +
      `**Reason:** ${MESSAGE_LIMIT} messages within ${TIME_WINDOW_MS / 1000} seconds`,
  );
}

async function deleteRecentMessages(triggerMessage: Message<true>) {
  let messages;
  try {
    messages = await triggerMessage.channel.messages.fetch({ limit: 20 });
  } catch (error) {
    console.error("Could not fetch recent messages:", errorMessage(error));
    return;
  }

  const cutoff = Date.now() - TIME_WINDOW_MS;

  for (const msg of messages.values()) {
    if (msg.author.id !== triggerMessage.author.id) continue;
    if (msg.createdTimestamp < cutoff) continue;

    try {
      await msg.delete();
    } catch (error) {
      console.error(`Could not delete message ${msg.id}:`, errorMessage(error));
    }
  }
}

async function log(content: string) {
  if (!LOG_CHANNEL_ID) return;

  try {
    const channel = await client.channels.fetch(LOG_CHANNEL_ID);
    if (channel?.isSendable()) {
      await channel.send(content);
    }
  } catch (error) {
    console.error("Could not send log message:", errorMessage(error));
  }
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`Received ${signal}, shutting down...`);
    client.destroy();
    process.exit(0);
  });
}

client.login(DISCORD_TOKEN).catch((error) => {
  console.error("Login failed:", errorMessage(error));
  process.exit(1);
});
