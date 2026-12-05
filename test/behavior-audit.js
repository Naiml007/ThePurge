import { mock } from "bun:test";

process.env.DISCORD_TOKEN = "test-token";
process.env.TARGET_CHANNEL_ID = "target-channel";
process.env.LOG_CHANNEL_ID = "log-channel";
process.env.IGNORED_ROLES = "staff-role";
process.env.PURGE_BATCH_DELAY_MS = "1";

let passed = 0;
let failed = 0;
const findings = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

function finding(text) {
  findings.push(text);
  console.log(`  [FINDING] ${text}`);
}

class FakeCollection extends Map {
  filter(fn) {
    const out = new FakeCollection();
    for (const [key, value] of this) if (fn(value, key, this)) out.set(key, value);
    return out;
  }
  last() {
    let last;
    for (const value of this.values()) last = value;
    return last;
  }
  find(fn) {
    for (const [key, value] of this) if (fn(value, key, this)) return value;
    return undefined;
  }
  some(fn) {
    for (const [key, value] of this) if (fn(value, key, this)) return true;
    return false;
  }
}

class Perms {
  constructor(bits) {
    this.bits = new Set(bits);
  }
  has(bit) {
    return this.bits.has(bit);
  }
}

const Flags = {
  ViewChannel: 1n,
  ReadMessageHistory: 2n,
  ManageMessages: 3n,
  BanMembers: 4n,
  Administrator: 5n,
  SendMessages: 6n,
};
const ALL = Object.values(Flags);

const channelsById = new Map();
const handlers = new Map();
const sentLogs = [];
const banCalls = [];
let failBan = false;
let client;

class FakeClient {
  constructor(options) {
    this.options = { ...options, intents: new Set(options.intents) };
    this.user = { id: "bot-id", username: "spam-bot" };
    this.ws = { ping: 42 };
    this.uptime = 90_000;
    this.guilds = { cache: new Map() };
    this.channels = { fetch: async (id) => channelsById.get(id) ?? null };
    client = this;
  }
  once(event, fn) {
    handlers.set(event, fn);
  }
  on(event, fn) {
    handlers.set(event, fn);
  }
  login() {
    return Promise.resolve("ok");
  }
  destroy() {}
}

mock.module("discord.js", () => ({
  Client: FakeClient,
  Events: { ClientReady: "ready", InteractionCreate: "interaction", MessageCreate: "message" },
  GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 4, GuildMembers: 8 },
  ChannelType: { GuildText: 0, GuildAnnouncement: 5 },
  PermissionsBitField: { Flags },
  MessageFlags: { Ephemeral: 64 },
  ApplicationCommandOptionType: { User: 6, Channel: 7 },
}));

const guild = {
  id: "spam-guild",
  members: {
    cache: new FakeCollection(),
    me: { permissions: new Perms(ALL) },
    ban: async (userId, options) => {
      banCalls.push({ userId, options });
      if (failBan) throw new Error("Missing Permissions");
    },
  },
  channels: { cache: new FakeCollection() },
};

const targetChannel = {
  id: "target-channel",
  guild,
  isTextBased: () => true,
  permissionsFor: () => new Perms(ALL),
};

const logChannel = {
  id: "log-channel",
  isTextBased: () => true,
  isSendable: () => true,
  permissionsFor: () => new Perms(ALL),
  send: async (content) => {
    sentLogs.push(content);
  },
};

channelsById.set("target-channel", targetChannel);
channelsById.set("log-channel", logChannel);

await import("../src/index");
const { handleInteraction, registerCommands } = await import("../src/commands");
const { BanCooldown } = await import("../src/spamTracker");

await handlers.get("ready")(client);

function makeRecent(id, userId, createdAt, deleted) {
  return {
    id: String(id),
    author: { id: userId },
    createdTimestamp: createdAt,
    delete: async () => {
      deleted.push(String(id));
    },
  };
}

function makeMessage({
  id = "100",
  userId = "user",
  bot = false,
  roleIds = [],
  channelId = "target-channel",
  system = false,
  recent = [],
} = {}) {
  const deleted = [];
  const message = {
    id: String(id),
    author: { id: userId, username: userId, bot },
    channelId,
    guild,
    system,
    member: { roles: { cache: new FakeCollection(roleIds.map((id) => [id, { id }])) } },
    createdTimestamp: Date.now(),
    delete: async () => {
      deleted.push(String(id));
    },
    channel: {
      messages: {
        fetch: async () => {
          const collection = new FakeCollection();
          for (const item of recent) collection.set(item.id, item);
          return collection;
        },
      },
    },
    inGuild: () => true,
  };
  return { message, deleted };
}

async function emitMessage(message) {
  await handlers.get("message")(message);
}

function bansFor(userId) {
  return banCalls.filter((call) => call.userId === userId);
}

console.log("Behavior audit: spam auto-ban flow");
console.log("-".repeat(64));

await check("bot messages are ignored", async () => {
  const { message, deleted } = makeMessage({ userId: "bot-user", bot: true });
  await emitMessage(message);
  assert(deleted.length === 0, "bot message was deleted");
  assert(bansFor("bot-user").length === 0, "bot was banned");
});

await check("messages outside the target channel are ignored", async () => {
  const { message, deleted } = makeMessage({ userId: "other-channel", channelId: "other" });
  await emitMessage(message);
  assert(deleted.length === 0, "message outside target channel was deleted");
  assert(bansFor("other-channel").length === 0, "user outside target channel was banned");
});

await check("members with an ignored role are never banned", async () => {
  const { message, deleted } = makeMessage({ userId: "staff-user", roleIds: ["staff-role"] });
  await emitMessage(message);
  assert(deleted.length === 0, "staff message was deleted");
  assert(bansFor("staff-user").length === 0, "staff member was banned");
});

await check("first message deletes recent messages, bans and logs", async () => {
  const deletedRecent = [];
  const now = Date.now();
  const { message, deleted } = makeMessage({
    id: "300",
    userId: "spammer-1",
    recent: [
      makeRecent(301, "spammer-1", now - 1_000, deletedRecent),
      makeRecent(302, "spammer-1", now - 60_000, deletedRecent),
      makeRecent(303, "other-user", now - 1_000, deletedRecent),
    ],
  });

  await emitMessage(message);

  assert(deleted.includes("300"), "triggering message was not deleted");
  assert(deletedRecent.includes("301"), "recent message from spammer was not deleted");
  assert(!deletedRecent.includes("302"), "old message from spammer was deleted");
  assert(!deletedRecent.includes("303"), "message from another user was deleted");

  const bans = bansFor("spammer-1");
  assert(bans.length === 1, `expected 1 ban, got ${bans.length}`);
  assert(bans[0].options.deleteMessageSeconds === 86400, "ban did not request 1 day of deletion");
  assert(
    bans[0].options.reason === "Automatic spam detection: 1 messages within 5 seconds",
    `unexpected ban reason: ${bans[0].options.reason}`,
  );
  assert(sentLogs.some((entry) => entry.includes("Automatic Ban")), "success log not sent");
});

await check("cooldown suppresses duplicate bans for in-flight spam", async () => {
  const { message } = makeMessage({ id: "310", userId: "spammer-1" });
  await emitMessage(message);
  assert(bansFor("spammer-1").length === 1, "duplicate ban attempt was not suppressed");
});

await check("failed ban clears cooldown, logs failure and retries on next message", async () => {
  failBan = true;
  const first = makeMessage({ id: "320", userId: "spammer-2" });
  await emitMessage(first.message);
  assert(bansFor("spammer-2").length === 1, "ban was not attempted");
  assert(sentLogs.some((entry) => entry.includes("Ban failed")), "ban failure log not sent");

  failBan = false;
  const second = makeMessage({ id: "321", userId: "spammer-2" });
  await emitMessage(second.message);
  assert(bansFor("spammer-2").length === 2, "retry after failed ban did not happen");
});

console.log("-".repeat(64));
console.log("Behavior audit: /purge");
console.log("-".repeat(64));

function makePurgeMessage(id, authorId, { pinned = false, ageMs = 0 } = {}) {
  return { id: String(id), author: { id: authorId }, pinned, createdTimestamp: Date.now() - ageMs };
}

function makePurgeChannel(id, messages, permissions) {
  const deleted = new Set();
  const bulkCalls = [];
  const channel = {
    id,
    isTextBased: () => true,
    isThread: () => false,
    permissionsFor: () => new Perms(permissions),
    deleted,
    bulkCalls,
    messages: {
      fetch: async ({ limit, before }) => {
        const page = messages
          .filter((message) => !deleted.has(message.id))
          .filter((message) => before === undefined || BigInt(message.id) < BigInt(before))
          .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
          .slice(0, limit);
        const collection = new FakeCollection();
        for (const message of page) collection.set(message.id, message);
        return collection;
      },
    },
    bulkDelete: async (entries) => {
      const ids = Array.isArray(entries)
        ? entries
        : [...entries.values()].map((message) => message.id);
      bulkCalls.push(ids.length);
      for (const id of ids) deleted.add(id);
      return { size: ids.length };
    },
  };
  return channel;
}

function makePurgeGuild(channels, cachedMembers = []) {
  const members = new FakeCollection(
    cachedMembers.map(({ id, roleIds }) => [
      id,
      { id, roles: { cache: new FakeCollection(roleIds.map((roleId) => [roleId, { id: roleId }])) } },
    ]),
  );
  return {
    id: "purge-guild",
    client,
    members: { cache: members, me: { permissions: new Perms(ALL) } },
    channels: { cache: new FakeCollection(channels.map((channel) => [channel.id, channel])) },
  };
}

function makeInteraction({ permissions, user = null, channelId = null, guild: purgeGuild }) {
  const out = { replies: [], defers: [], edits: [] };
  const interaction = {
    commandName: "purge",
    guild: purgeGuild,
    member: { permissions: new Perms(permissions) },
    client,
    options: {
      getUser: () => user,
      getChannel: () => (channelId ? { id: channelId } : null),
    },
    reply: async (data) => out.replies.push(data),
    deferReply: async (data) => out.defers.push(data),
    editReply: async (data) => out.edits.push(data),
    replied: false,
    deferred: false,
    isChatInputCommand: () => true,
  };
  return { interaction, out };
}

await check("purge rejects members without Manage Messages", async () => {
  const purgeGuild = makePurgeGuild([]);
  const { interaction, out } = makeInteraction({ permissions: [], guild: purgeGuild });
  await handleInteraction(interaction);
  assert(out.replies.length === 1, "no denial reply");
  assert(out.replies[0].content.includes("Administrator"), `unexpected reply: ${out.replies[0].content}`);
  assert(out.replies[0].flags === 64, "denial was not ephemeral");
  assert(out.defers.length === 0, "denied purge deferred anyway");
});

await check("purge deletes recent non-protected messages and preserves pinned, old and cached staff messages", async () => {
  const now = Date.now();
  const channel = makePurgeChannel(
    "purge-a",
    [
      makePurgeMessage(1001, "normal-user", { ageMs: 1_000 }),
      makePurgeMessage(1002, "staff-1", { ageMs: 1_000 }),
      makePurgeMessage(1003, "normal-user", { pinned: true }),
      makePurgeMessage(1004, "normal-user", { ageMs: 15 * 24 * 60 * 60 * 1000 }),
    ],
    [Flags.ManageMessages, Flags.ReadMessageHistory],
  );
  const skipped = makePurgeChannel("purge-b", [makePurgeMessage(1005, "normal-user")], []);
  const purgeGuild = makePurgeGuild([channel, skipped], [{ id: "staff-1", roleIds: ["staff-role"] }]);
  const { interaction, out } = makeInteraction({
    permissions: [Flags.ManageMessages],
    guild: purgeGuild,
  });

  await handleInteraction(interaction);

  assert(out.defers.length === 1, "purge did not defer");
  assert(out.edits.length >= 1, "purge did not edit the reply");
  const summary = out.edits.at(-1).content;
  assert(summary.includes("Purge complete"), "no purge summary");
  assert(summary.includes("**Messages deleted:** 1"), `wrong deleted count: ${summary}`);
  assert(summary.includes("**Pinned preserved:** 1"), `wrong pinned count: ${summary}`);
  assert(summary.includes("**Skipped (older than 14 days):** 1"), `wrong skipped count: ${summary}`);
  assert(summary.includes("**Protected roles preserved:** 1"), `wrong protected count: ${summary}`);
  assert(channel.deleted.has("1001"), "normal recent message not deleted");
  assert(!channel.deleted.has("1002"), "cached staff message was deleted");
  assert(!channel.deleted.has("1003"), "pinned message was deleted");
  assert(!channel.deleted.has("1004"), "old message was deleted");
  assert(skipped.deleted.size === 0, "channel without Manage Messages was purged");
  assert(sentLogs.some((entry) => entry.includes("Purge complete")), "purge summary not sent to log");
  void now;
});

await check("/purge channel option only scans the selected channel", async () => {
  const selected = makePurgeChannel(
    "selected-channel",
    [makePurgeMessage(1501, "regular-user")],
    [Flags.ManageMessages, Flags.ReadMessageHistory],
  );
  const other = makePurgeChannel(
    "other-channel",
    [makePurgeMessage(1502, "regular-user")],
    [Flags.ManageMessages, Flags.ReadMessageHistory],
  );
  const purgeGuild = makePurgeGuild([selected, other]);
  const { interaction, out } = makeInteraction({
    permissions: [Flags.ManageMessages],
    channelId: "selected-channel",
    guild: purgeGuild,
  });

  await handleInteraction(interaction);
  assert(selected.deleted.has("1501"), "selected channel message was not deleted");
  assert(other.deleted.size === 0, "unselected channel was purged");
  assert(out.edits.at(-1).content.includes("**Channels scanned:** 1"), "summary did not reflect selected scope");
});

await check("purge rejects targeting a cached ignored-role user", async () => {
  const purgeGuild = makePurgeGuild([], [{ id: "staff-1", roleIds: ["staff-role"] }]);
  const { interaction, out } = makeInteraction({
    permissions: [Flags.ManageMessages],
    user: { id: "staff-1" },
    guild: purgeGuild,
  });
  await handleInteraction(interaction);
  assert(out.replies.length === 1, "no denial reply");
  assert(out.replies[0].content.includes("ignored role"), `unexpected reply: ${out.replies[0].content}`);
});

console.log("-".repeat(64));
console.log("Behavior audit: suspected edge cases");
console.log("-".repeat(64));

await check("uncached ignored-role member is exposed to purge (documents current behavior)", async () => {
  const channel = makePurgeChannel(
    "purge-c",
    [makePurgeMessage(2001, "staff-2")],
    [Flags.ManageMessages, Flags.ReadMessageHistory],
  );
  const purgeGuild = makePurgeGuild([channel]);
  const { interaction } = makeInteraction({
    permissions: [Flags.ManageMessages],
    guild: purgeGuild,
  });
  await handleInteraction(interaction);
  assert(channel.deleted.has("2001"), "expected current behavior: uncached staff message deleted");
  finding(
    "IGNORED_ROLES only protects members present in the cache for /purge; the bot does not request the GuildMembers intent, so staff who have not sent a message since boot can be purged.",
  );
});

await check("system messages (pins/joins) trigger the auto-ban (documents current behavior)", async () => {
  const { message } = makeMessage({ id: "400", userId: "pinner", system: true });
  await emitMessage(message);
  assert(bansFor("pinner").length === 1, "expected current behavior: system message did not ban");
  finding(
    "handleMessage does not skip system messages; a pin/join/thread notification in the target channel counts as spam and bans its author.",
  );
});

await check("BanCooldown never evicts users who stop messaging (documents current behavior)", async () => {
  const cooldown = new BanCooldown({ durationMs: 1_000 });
  for (let i = 0; i < 5_000; i++) cooldown.mark(`banned-${i}`, 1_000);
  cooldown.isActive("new-user", 10_000);
  assert(cooldown.size === 5_000, `expected current behavior: ${cooldown.size} entries retained`);
  finding(
    "BanCooldown keeps one Map entry per banned user for the process lifetime; expired entries are only removed when that same user messages again.",
  );
});

await check("one failing guild aborts command registration for all later guilds (documents current behavior)", async () => {
  const calls = [];
  const makeGuild = (id, fail) => ({
    commands: {
      cache: new FakeCollection([["existing", { id: "existing", name: "other" }]]),
      fetch: async () => {
        if (fail) throw new Error("Missing Access");
        return new FakeCollection();
      },
      edit: async () => {},
      create: async () => {
        calls.push(id);
      },
    },
  });
  const fakeClient = {
    guilds: { cache: new Map([["g1", makeGuild("g1", true)], ["g2", makeGuild("g2", false)]]) },
  };
  await registerCommands(fakeClient).catch(() => {});
  assert(calls.length === 0, "expected current behavior: second guild was skipped");
  finding(
    "registerCommands has a single try/catch around the whole loop; one guild failing (missing access/rate limit) prevents command registration in every guild after it.",
  );
});

console.log("-".repeat(64));
console.log(`${passed} passed, ${failed} failed, ${findings.length} findings`);
for (const text of findings) console.log(`  * ${text}`);
process.exitCode = failed > 0 ? 1 : 0;
