import { Collection, PermissionsBitField } from "discord.js";
import {
  filterBatch,
  getPurgeableChannels,
  purgeChannel,
  MAX_MESSAGE_AGE_MS,
} from "../src/purge";
import { assert } from "./helpers.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  return (async () => {
    try {
      await fn();
      passed++;
      console.log(`  PASS ${name}`);
    } catch (error) {
      failed++;
      console.error(`  FAIL ${name}: ${error.message}`);
    }
  })();
}

function msg(id, authorId, opts = {}) {
  return {
    id: String(id),
    author: { id: String(authorId) },
    pinned: opts.pinned ?? false,
    createdTimestamp: opts.createdTimestamp ?? Date.now(),
  };
}

function makeFakeChannel(messages) {
  const sorted = [...messages].sort((a, b) => Number(b.id) - Number(a.id));
  const deletedIds = new Set();
  return {
    deletedIds,
    messages: {
      fetch: async ({ limit, before }) => {
        const page = sorted
          .filter((m) => (before === undefined ? true : Number(m.id) < Number(before)))
          .filter((m) => !deletedIds.has(m.id))
          .slice(0, limit);
        const col = new Collection();
        for (const m of page) col.set(m.id, m);
        return col;
      },
    },
    bulkDelete: async (entries) => {
      const ids = Array.isArray(entries)
        ? entries
        : [...entries.values()].map((message) => message.id);
      for (const id of ids) deletedIds.add(id);
      return { size: ids.length };
    },
  };
}

function makeMessageList(count, startId = 1, authorId = "1") {
  const list = [];
  for (let i = 0; i < count; i++) {
    list.push(msg(startId + i, authorId));
  }
  return list;
}

const suites = [];

suites.push(test("getPurgeableChannels: selected channel limits the purge scope", () => {
  const allowed = new Set([
    PermissionsBitField.Flags.ManageMessages,
    PermissionsBitField.Flags.ReadMessageHistory,
  ]);
  const channel = (id, permissions = allowed) => ({
    id,
    isTextBased: () => true,
    isThread: () => false,
    permissionsFor: () => ({ has: (flag) => permissions.has(flag) }),
  });
  const channels = [
    channel("selected"),
    channel("other"),
    channel("no-history", new Set([PermissionsBitField.Flags.ManageMessages])),
  ];

  const all = getPurgeableChannels(channels, "bot");
  assert(all.length === 2, "default scope includes every eligible channel");
  const selected = getPurgeableChannels(channels, "bot", "selected");
  assert(selected.length === 1 && selected[0].id === "selected", "selected scope includes only that channel");
  assert(
    getPurgeableChannels(channels, "bot", "no-history").length === 0,
    "selected channel still requires purge permissions",
  );
}));

suites.push(test("filterBatch: no user target matches every unpinned message", () => {
  const now = Date.now();
  const messages = [msg(1, "a"), msg(2, "b"), msg(3, "a")];
  const result = filterBatch(messages, null, MAX_MESSAGE_AGE_MS);
  assert(result.deleteIds.length === 3, "all messages must match");
  assert(result.hasMatch === true, "hasMatch must be true");
  assert(result.pinnedCount === 0, "no pins");
  assert(result.skippedOld === 0, "no old messages");
  void now;
}));

suites.push(test("filterBatch: user target only matches that author", () => {
  const messages = [msg(1, "a"), msg(2, "b"), msg(3, "a")];
  const result = filterBatch(messages, "b", MAX_MESSAGE_AGE_MS);
  assert(JSON.stringify(result.deleteIds) === JSON.stringify(["2"]), "only user b messages");
  assert(result.hasMatch === true, "hasMatch must be true");
}));

suites.push(test("filterBatch: pinned messages are preserved and counted", () => {
  const messages = [msg(1, "a"), msg(2, "a", { pinned: true })];
  const result = filterBatch(messages, null, MAX_MESSAGE_AGE_MS);
  assert(JSON.stringify(result.deleteIds) === JSON.stringify(["1"]), "pinned must be excluded");
  assert(result.pinnedCount === 1, "one pinned counted");
}));

suites.push(test("filterBatch: messages older than 14 days are skipped and counted", () => {
  const old = Date.now() - MAX_MESSAGE_AGE_MS - 60_000;
  const recent = Date.now() - 1_000;
  const messages = [msg(1, "a", { createdTimestamp: recent }), msg(2, "a", { createdTimestamp: old })];
  const result = filterBatch(messages, null, MAX_MESSAGE_AGE_MS);
  assert(JSON.stringify(result.deleteIds) === JSON.stringify(["1"]), "only recent deleted");
  assert(result.skippedOld === 1, "one old message counted");
}));

suites.push(test("filterBatch: non-matching user means no match reported", () => {
  const messages = [msg(1, "a"), msg(2, "a")];
  const result = filterBatch(messages, "zzz", MAX_MESSAGE_AGE_MS);
  assert(result.deleteIds.length === 0, "nothing to delete");
  assert(result.hasMatch === false, "hasMatch must be false");
}));

suites.push(test("filterBatch: ignored-role authors are preserved and counted", () => {
  const messages = [msg(1, "staff"), msg(2, "normal"), msg(3, "staff")];
  const result = filterBatch(messages, null, MAX_MESSAGE_AGE_MS, new Set(["staff"]));
  assert(JSON.stringify(result.deleteIds) === JSON.stringify(["2"]), "only non-ignored deleted");
  assert(result.skippedIgnored === 2, "two ignored messages counted");
  assert(result.hasMatch === true, "remaining messages still count as a match");
}));

suites.push(test("filterBatch: ignored check applies before user filter", () => {
  const messages = [msg(1, "staff"), msg(2, "staff")];
  const result = filterBatch(messages, "staff", MAX_MESSAGE_AGE_MS, new Set(["staff"]));
  assert(result.deleteIds.length === 0, "ignored author must not be deleted even when targeted");
  assert(result.skippedIgnored === 2, "both ignored messages counted");
}));

suites.push(test("filterBatch: message exactly 14 days old is skipped, not deleted", () => {
  const boundary = Date.now() - MAX_MESSAGE_AGE_MS;
  const messages = [msg(1, "a", { createdTimestamp: boundary }), msg(2, "a", { createdTimestamp: boundary - 1 })];
  const result = filterBatch(messages, null, MAX_MESSAGE_AGE_MS);
  assert(result.deleteIds.length === 0, "boundary messages must not be bulk-deleted");
  assert(result.skippedOld === 2, "both counted as old");
}));

suites.push(test("purgeChannel: deletes all recent messages across pages and terminates", async () => {
  const list = makeMessageList(250, 1, "a");
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, null, 0);
  assert(stats.deleted === 250, `expected 250 deleted, got ${stats.deleted}`);
  assert(stats.batches === 3, "three bulk delete batches");
  assert(channel.deletedIds.size === 250, "all messages deleted");
}));

suites.push(test("purgeChannel: user filter pages past non-matching messages", async () => {
  const list = [];
  for (let i = 0; i < 300; i++) {
    list.push(msg(i, i % 3 === 0 ? "victim" : "other"));
  }
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, "victim", 0);
  assert(stats.deleted === 100, `expected 100 victim messages deleted, got ${stats.deleted}`);
  assert(stats.skippedOld === 0, "no old messages");
}));

suites.push(test("purgeChannel: stops at 14-day boundary and reports skippedOld", async () => {
  const old = Date.now() - MAX_MESSAGE_AGE_MS - 3_600_000;
  const recent = Date.now() - 60_000;
  const list = [
    msg(1, "a", { createdTimestamp: recent }),
    msg(2, "b", { createdTimestamp: recent }),
    msg(3, "a", { createdTimestamp: old }),
    msg(4, "a", { createdTimestamp: old }),
    msg(5, "a", { createdTimestamp: old }),
  ];
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, null, 0);
  assert(stats.deleted === 2, `expected 2 deleted, got ${stats.deleted}`);
  assert(stats.skippedOld === 3, `expected 3 old skipped, got ${stats.skippedOld}`);
}));

suites.push(test("purgeChannel: pinned messages survive a full purge", async () => {
  const list = [
    msg(1, "a"),
    msg(2, "a", { pinned: true }),
    msg(3, "b"),
    msg(4, "a", { pinned: true }),
  ];
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, null, 0);
  assert(stats.deleted === 2, `expected 2 deleted, got ${stats.deleted}`);
  assert(stats.pinned === 2, `expected 2 pins preserved, got ${stats.pinned}`);
  assert(channel.deletedIds.size === 2, "pins not in deleted set");
}));

suites.push(test("purgeChannel: ignored-role messages survive and are counted", async () => {
  const list = [
    msg(1, "staff"),
    msg(2, "normal"),
    msg(3, "staff"),
    msg(4, "normal"),
  ];
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, null, 0, () => {}, new Set(["staff"]));
  assert(stats.deleted === 2, `expected 2 deleted, got ${stats.deleted}`);
  assert(stats.ignored === 2, `expected 2 ignored, got ${stats.ignored}`);
  assert(channel.deletedIds.size === 2, "staff messages not in deleted set");
}));

suites.push(test("purgeChannel: empty channel terminates immediately", async () => {
  const channel = makeFakeChannel([]);
  const stats = await purgeChannel(channel, null, 0);
  assert(stats.deleted === 0, "nothing deleted");
  assert(stats.batches === 0, "no batches");
}));

suites.push(test("purgeChannel: exactly one page", async () => {
  const list = makeMessageList(100, 1, "a");
  const channel = makeFakeChannel(list);
  const stats = await purgeChannel(channel, null, 0);
  assert(stats.deleted === 100, `expected 100 deleted, got ${stats.deleted}`);
  assert(stats.batches === 1, "one batch");
}));

console.log("Purge unit tests");
console.log("-".repeat(64));
await Promise.all(suites);
console.log("-".repeat(64));
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
