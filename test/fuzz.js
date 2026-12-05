import { SpamTracker, TIME_WINDOW_MS } from "../src/spamTracker";
import { assert, mulberry32 } from "./helpers.js";

const SEEDS = 25;
const EVENTS_PER_SEED = 20_000;
const MAX_USERS = 200;

function makeStream(rng, events, maxUsers) {
  const users = Array.from({ length: maxUsers }, (_, i) => `u${i}`);
  const stream = [];
  let now = 1_000_000_000_000;
  let mode = 0;
  for (let i = 0; i < events; i++) {
    const roll = rng();
    if (roll < 0.05) {
      now += TIME_WINDOW_MS + Math.floor(rng() * 30_000);
      mode = 0;
    } else if (roll < 0.2) {
      now += Math.floor(rng() * 500);
      mode = 1;
    } else if (roll < 0.35) {
      now += Math.floor(rng() * 1_500);
      mode = 2;
    } else {
      now += Math.floor(rng() * 25);
      mode = 3;
    }
    let user;
    switch (mode) {
      case 0:
        user = `spike-${Math.floor(rng() * 5)}`;
        break;
      case 1:
        user = users[Math.floor(rng() * 10)];
        break;
      case 2:
        user = users[Math.floor(rng() * 50)];
        break;
      default:
        user = users[Math.floor(rng() * maxUsers)];
        break;
    }
    stream.push({ user, now });
  }
  return stream;
}

function referenceTrack(state, user, now, limit, windowMs) {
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
    return true;
  }
  state.set(user, list);
  return false;
}

function runSeed(seed, limit, windowMs) {
  const rng = mulberry32(seed);
  const tracker = new SpamTracker({ limit, windowMs });
  const stream = makeStream(rng, EVENTS_PER_SEED, MAX_USERS);
  const state = new Map();

  let triggers = 0;
  let sizeMismatch = 0;
  let triggerMismatch = 0;

  for (let i = 0; i < stream.length; i++) {
    const { user, now } = stream[i];
    const actual = tracker.track(user, now);
    const ref = referenceTrack(state, user, now, limit, windowMs);
    if (actual !== ref) {
      triggerMismatch++;
      if (triggerMismatch <= 3) {
        console.error(
          `    mismatch at event ${i}: user ${user} now ${now} -> tracker ${actual}, reference ${ref}`,
        );
      }
    }
    if (actual) triggers++;

    if (tracker.size !== state.size) {
      sizeMismatch++;
      if (sizeMismatch <= 3) {
        console.error(
          `    size mismatch at event ${i}: tracker ${tracker.size}, reference ${state.size}`,
        );
      }
    }
  }

  for (let k = 0; k < 20; k++) {
    tracker.track(`drain-${k}`, 9_999_999_000_000 + k * (windowMs + 1));
  }
  return { triggers, sizeMismatch, triggerMismatch, drainedSize: tracker.size };
}

console.log("Fuzz tests (random message streams vs independent reference model)");
console.log("=".repeat(64));
console.log(`Seeds: ${SEEDS} | events/seed: ${EVENTS_PER_SEED} | users: ${MAX_USERS}`);
console.log("-".repeat(64));

let totalMismatch = 0;
let totalSizeMismatch = 0;
let drains = 0;

for (let seed = 1; seed <= SEEDS; seed++) {
  const limit = 1 + (seed % 8);
  const windowMs = 500 + (seed * 997) % 20_000;
  const result = runSeed(seed, limit, windowMs);
  totalMismatch += result.triggerMismatch;
  totalSizeMismatch += result.sizeMismatch;
  if (result.drainedSize <= 1) drains++;
  console.log(
    `  seed ${String(seed).padStart(2)} | limit ${String(limit).padStart(2)} | window ${String(windowMs).padStart(5)}ms | triggers ${String(result.triggers).padStart(5)} | mismatches ${result.triggerMismatch}/${result.sizeMismatch} | drained ${result.drainedSize}`,
  );
}

console.log("-".repeat(64));
console.log(`Trigger mismatches: ${totalMismatch} | size mismatches: ${totalSizeMismatch} | clean drains: ${drains}/${SEEDS}`);

const pass = totalMismatch === 0 && totalSizeMismatch === 0 && drains === SEEDS;
console.log(pass ? "Verdict: PASS - tracker matches reference on all random streams" : "Verdict: FAIL - discrepancies found");
process.exitCode = pass ? 0 : 1;