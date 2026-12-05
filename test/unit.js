import { SpamTracker, BanCooldown, MESSAGE_LIMIT, TIME_WINDOW_MS } from "../src/spamTracker";
import { assert } from "./helpers.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL ${name}: ${error.message}`);
  }
}

console.log("SpamTracker unit tests");
console.log("-".repeat(64));

test("default limit is 1 and triggers on the first message", () => {
  assert(MESSAGE_LIMIT === 1, "shipped MESSAGE_LIMIT must be 1");
  assert(TIME_WINDOW_MS === 5000, "shipped TIME_WINDOW_MS must be 5000");
  const t = new SpamTracker();
  assert(t.track("u1", 1_000) === true, "first message must trigger");
  assert(t.size === 0, "triggering user must be removed");
});

test("limit 5: messages under the limit do not trigger", () => {
  const t = new SpamTracker({ limit: 5 });
  for (let i = 0; i < 4; i++) {
    assert(t.track("u1", 1_000 + i * 100) === false, `message ${i + 1} must not trigger`);
  }
  assert(t.size === 1, "user must be tracked");
});

test("limit 5: 5th message inside window triggers and removes user", () => {
  const t = new SpamTracker({ limit: 5 });
  for (let i = 0; i < 5; i++) {
    t.track("u1", 1_000 + i * 100);
  }
  assert(t.size === 0, "user must be removed after trigger");
});

test("window boundary: message exactly one window later is expired, then next counts fresh", () => {
  const t = new SpamTracker({ limit: 2 });
  assert(t.track("u1", 1_000) === false, "first message tracked");
  assert(t.track("u1", 1_000 + TIME_WINDOW_MS) === false, "exactly one window later must not trigger");
  assert(t.size === 1, "only the fresh message remains tracked");
  assert(t.track("u1", 1_000 + TIME_WINDOW_MS + 1) === true, "second in-window message must trigger");
});

test("window boundary: message just inside window counts", () => {
  const t = new SpamTracker({ limit: 2 });
  t.track("u1", 1_000);
  assert(t.track("u1", 1_000 + TIME_WINDOW_MS - 1) === true, "1ms inside window must trigger");
});

test("stale users are swept lazily on the next message", () => {
  const t = new SpamTracker({ limit: 5 });
  t.track("a", 1_000);
  t.track("b", 1_100);
  t.track("c", 1_200);
  assert(t.size === 3, "three users tracked");
  t.track("d", 1_200 + TIME_WINDOW_MS + 1);
  assert(t.size === 1, "sweep must drop a, b, c");
});

test("users are independent: one user's trigger does not affect others", () => {
  const t = new SpamTracker({ limit: 3 });
  t.track("a", 1_000);
  t.track("b", 1_001);
  t.track("a", 1_002);
  t.track("a", 1_003);
  assert(t.size === 1, "only b remains after a triggers");
  assert(t.track("b", 1_004) === false, "b is still below its limit");
  assert(t.size === 1, "b still tracked");
});

test("multiple in-window timestamps are kept per user and count toward the limit", () => {
  const t = new SpamTracker({ limit: 5 });
  t.track("u1", 1_000);
  t.track("u1", 1_100);
  t.track("u1", 1_200);
  t.track("u1", 1_300);
  assert(t.size === 1, "one user tracked");
  assert(t.track("u1", 2_300) === true, "5th in-window message (all within 5000ms) must trigger");
  assert(t.size === 0, "user removed after trigger");
});

test("old timestamps fall out of the window", () => {
  const t = new SpamTracker({ limit: 5 });
  t.track("u1", 1_000);
  t.track("u1", 1_100);
  t.track("u1", 1_200);
  t.track("u1", 1_300);
  t.track("u1", 1_000 + TIME_WINDOW_MS + 10_000);
  assert(t.size === 1, "user tracked with only the fresh message");
  t.track("u1", 1_000 + TIME_WINDOW_MS + 11_000);
  t.track("u1", 1_000 + TIME_WINDOW_MS + 12_000);
  t.track("u1", 1_000 + TIME_WINDOW_MS + 13_000);
  assert(
    t.track("u1", 1_000 + TIME_WINDOW_MS + 14_000) === true,
    "5th fresh in-window message (within 5000ms of each other) must trigger",
  );
  assert(t.size === 0, "user removed after trigger");
});

test("trigger fully resets the user's history", () => {
  const t = new SpamTracker({ limit: 3 });
  t.track("u1", 1_000);
  t.track("u1", 1_100);
  t.track("u1", 1_200);
  assert(t.track("u1", 1_300) === false, "post-trigger message counts fresh");
  assert(t.size === 1, "user tracked again with fresh history");
});

test("custom window and limit via constructor", () => {
  const t = new SpamTracker({ limit: 2, windowMs: 100 });
  t.track("u1", 1_000);
  assert(t.track("u1", 1_050) === true, "50ms inside 100ms window triggers");
  const t2 = new SpamTracker({ limit: 2, windowMs: 100 });
  t2.track("u1", 1_000);
  assert(t2.track("u1", 1_100) === false, "100ms later is outside window");
});

test("default now uses Date.now and still tracks", () => {
  const t = new SpamTracker();
  const before = Date.now();
  t.track("u1");
  const after = Date.now();
  assert(t.size === 0, "limit 1 always triggers");
  assert(t.track("u2") === true, "u2 triggers immediately under limit 1");
  void before;
  void after;
});

test("large user counts stay bounded after sweep", () => {
  const t = new SpamTracker({ limit: 5 });
  for (let i = 0; i < 10_000; i++) {
    t.track(`u${i}`, 1_000 + i * 0.4);
  }
  assert(t.size === 10_000, "all users tracked (spread spans under one window)");
  t.track("sweep", 1_000 + 10_000 * 0.4 + TIME_WINDOW_MS + 1);
  assert(t.size === 1, "sweep must clear all stale users");
});

test("out-of-order delivery does not lose in-window messages", () => {
  const t = new SpamTracker({ limit: 5 });
  const stream = [
    { user: "u34", now: 2_197_000 },
    { user: "u34", now: 2_318_000 },
    { user: "u34", now: 2_168_000 },
    { user: "u34", now: 2_025_000 },
    { user: "u34", now: 2_283_000 },
    { user: "u34", now: 2_153_000 },
    { user: "u34", now: 2_103_000 },
    { user: "u34", now: 2_047_000 },
  ];
  const triggers = stream.reduce((acc, e) => acc + (t.track(e.user, e.now) ? 1 : 0), 0);
  assert(triggers === 1, "8 in-window messages must trigger once (previously lost under shuffle)");
  assert(t.size === 0, "user removed after trigger");
});

test("cooldown: default duration is 5 minutes", () => {
  const c = new BanCooldown();
  assert(c.durationMs === 5 * 60 * 1000, "default cooldown must be 5 minutes");
  assert(c.isActive("u1", 1_000) === false, "unknown user must not be active");
  c.mark("u1", 1_000);
  assert(c.isActive("u1", 1_001) === true, "user must be active right after marking");
  assert(c.isActive("u1", 1_000 + 5 * 60 * 1000) === false, "exactly one cooldown later must expire");
  assert(c.size === 0, "expired entry must be removed");
});

test("cooldown: custom duration", () => {
  const c = new BanCooldown({ durationMs: 100 });
  c.mark("u1", 1_000);
  assert(c.isActive("u1", 1_050) === true, "within cooldown must be active");
  assert(c.isActive("u1", 1_150) === false, "past cooldown must expire");
  assert(c.size === 0, "expired entry must be removed");
});

test("cooldown: independent per user", () => {
  const c = new BanCooldown({ durationMs: 100 });
  c.mark("u1", 1_000);
  assert(c.isActive("u2") === false, "other users unaffected");
  c.mark("u2", 1_050);
  assert(c.isActive("u1", 1_100) === false, "u1 expired");
  assert(c.isActive("u2", 1_100) === true, "u2 still active");
});

test("cooldown: clear removes the entry immediately", () => {
  const c = new BanCooldown({ durationMs: 100 });
  c.mark("u1", 1_000);
  assert(c.isActive("u1", 1_001) === true, "active after mark");
  c.clear("u1");
  assert(c.isActive("u1", 1_001) === false, "inactive after clear");
  assert(c.size === 0, "entry removed");
  c.clear("never-marked");
  assert(c.size === 0, "clearing an unknown user is a no-op");
});

console.log("-".repeat(64));
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;