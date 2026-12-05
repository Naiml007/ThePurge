import { SpamTracker, TIME_WINDOW_MS } from "../src/spamTracker";
import { assert, mulberry32 } from "./helpers.js";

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

function referenceTriggers(events, limit, windowMs) {
  const state = new Map();
  let triggers = 0;
  for (const { user, now } of events) {
    for (const [id, list] of state) {
      if (now - Math.max(...list) >= windowMs) state.delete(id);
    }
    const list = state.get(user) ?? [];
    list.push(now);
    for (let i = list.length - 1; i >= 0; i--) {
      if (now - list[i] >= windowMs) list.splice(i, 1);
    }
    if (list.length >= limit) {
      state.delete(user);
      triggers++;
    } else {
      state.set(user, list);
    }
  }
  return triggers;
}

async function fireMessages(tracker, tasks, options) {
  const { limit, windowMs } = options;
  const log = [];
  const state = new Map();
  let banCount = 0;
  const banLog = new Map();
  const refUserCounts = new Map();

  const deliveries = [];
  for (const task of tasks) {
    deliveries.push((async () => {
      await new Promise((resolve) => setTimeout(resolve, task.delay));
      const now = task.now;
      const user = task.user;
      const triggered = tracker.track(user, now);
      log.push({ user, now });
      if (triggered) {
        banCount++;
        banLog.set(user, (banLog.get(user) ?? 0) + 1);
      }
      const list = state.get(user) ?? [];
      list.push(now);
      for (const [id, refList] of state) {
        if (now - Math.max(...refList) >= windowMs) state.delete(id);
      }
      for (let i = list.length - 1; i >= 0; i--) {
        if (now - list[i] >= windowMs) list.splice(i, 1);
      }
      if (list.length >= limit) {
        state.delete(user);
        refUserCounts.set(user, (refUserCounts.get(user) ?? 0) + 1);
      } else {
        state.set(user, list);
      }
    })());
  }

  await Promise.all(deliveries);

  const expected = referenceTriggers(log, limit, windowMs);
  const expectedSize = state.size;
  return { banCount, expected, banLog, refUserCounts, expectedSize, actualSize: tracker.size };
}

console.log("Concurrency stress tests (overlapping async message handlers)");
console.log("-".repeat(64));

const suites = [];

suites.push(test("limit=5: 20 concurrent messages from one user produce exactly 1 ban per 5 messages", async () => {
  const tracker = new SpamTracker({ limit: 5, windowMs: 5_000 });
  const tasks = [];
  for (let i = 0; i < 20; i++) {
    tasks.push({ user: "u1", now: 1_000_000 + i, delay: Math.floor(Math.random() * 3) });
  }
  const r = await fireMessages(tracker, tasks, { limit: 5, windowMs: 5_000 });
assert(r.banCount === 4, `expected 4 bans (20 msgs / limit 5, reset on trigger), got ${r.banCount}`);
  assert(r.banCount === r.expected, `ban count ${r.banCount} != reference ${r.expected}`);
  assert(
    JSON.stringify([...r.banLog]) === JSON.stringify([...r.refUserCounts]),
    `per-user ban counts ${JSON.stringify([...r.banLog])} != reference ${JSON.stringify([...r.refUserCounts])}`,
  );
}));

suites.push(test("100 users x 10 concurrent messages: ban count matches reference", async () => {
  const tracker = new SpamTracker({ limit: 5, windowMs: 5_000 });
  const tasks = [];
  for (let u = 0; u < 100; u++) {
    for (let m = 0; m < 10; m++) {
      tasks.push({ user: `u${u}`, now: 1_000_000 + u * 100 + m, delay: Math.floor(Math.random() * 5) });
    }
  }
const r = await fireMessages(tracker, tasks, { limit: 5, windowMs: 5_000 });
  assert(r.banCount === r.expected, `expected ${r.expected} bans, got ${r.banCount}`);
  assert(
    JSON.stringify([...r.banLog]) === JSON.stringify([...r.refUserCounts]),
    `per-user ban counts differ from reference`,
  );
  assert(r.actualSize === r.expectedSize, `tracker size ${r.actualSize} != reference ${r.expectedSize}`);
}));

suites.push(test("mixed flood: ban count matches sequential replay of actual delivery order", async () => {
  const tracker = new SpamTracker({ limit: 5, windowMs: 5_000 });
  const rng = mulberry32(42);
  const tasks = [];
  let now = 2_000_000;
  for (let i = 0; i < 500; i++) {
    const user = `u${Math.floor(rng() * 50)}`;
    now += Math.floor(rng() * 2_000);
    tasks.push({ user, now, delay: Math.floor(rng() * 8) });
  }
const r = await fireMessages(tracker, tasks, { limit: 5, windowMs: 5_000 });
  assert(r.banCount === r.expected, `expected ${r.expected} bans, got ${r.banCount}`);
  assert(
    JSON.stringify([...r.banLog]) === JSON.stringify([...r.refUserCounts]),
    `per-user ban counts differ from reference`,
  );
  assert(r.actualSize === r.expectedSize, `tracker size ${r.actualSize} != reference ${r.expectedSize}`);
}));

suites.push(test("limit=1: every concurrent message triggers and map stays empty", async () => {
  const tracker = new SpamTracker({ limit: 1, windowMs: 5_000 });
  const tasks = [];
  for (let i = 0; i < 500; i++) {
    tasks.push({ user: `u${i % 50}`, now: 1_000_000 + i, delay: Math.floor(Math.random() * 3) });
  }
  const r = await fireMessages(tracker, tasks, { limit: 1, windowMs: 5_000 });
assert(r.banCount === tasks.length, `expected ${tasks.length} bans, got ${r.banCount}`);
  assert(r.actualSize === 0, "map must stay empty under limit 1");
}));

suites.push(test("interleaved windows: concurrent traffic across multiple 5s windows", async () => {
  const tracker = new SpamTracker({ limit: 5, windowMs: 5_000 });
  const tasks = [];
  let now = 3_000_000;
  const rng = mulberry32(7);
  for (let i = 0; i < 1_000; i++) {
    now += Math.floor(rng() * 1_200);
    tasks.push({ user: `u${Math.floor(rng() * 25)}`, now, delay: Math.floor(rng() * 6) });
  }
const r = await fireMessages(tracker, tasks, { limit: 5, windowMs: 5_000 });
  assert(r.banCount === r.expected, `expected ${r.expected} bans, got ${r.banCount}`);
  assert(
    JSON.stringify([...r.banLog]) === JSON.stringify([...r.refUserCounts]),
    `per-user ban counts differ from reference`,
  );
  assert(r.actualSize === r.expectedSize, `tracker size ${r.actualSize} != reference ${r.expectedSize}`);
}));

console.log("-".repeat(64));
await Promise.all(suites);
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
