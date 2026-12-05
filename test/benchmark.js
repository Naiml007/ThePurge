import { SpamTracker } from "../src/spamTracker";
import { mulberry32, median } from "./helpers.js";

const POOLS = (process.env.POOLS ?? "100,1000,5000,20000").split(",").map(Number);
const EVENTS = Number(process.env.EVENTS ?? 100_000);
const RUNS = Number(process.env.RUNS ?? 2);
const WINDOW_MS = 5_000;

function simulate(tracker, events, pool, rng, nowRef) {
  const fresh = Math.floor(events * 0.6);
  const spam = Math.floor(events * 0.25);
  const bursts = events - fresh - spam;

  let i = 0;
  for (; i < fresh; i++) {
    nowRef.now += 1;
    tracker.track(`u${i % pool}`, nowRef.now);
  }
  for (i = 0; i < spam; i++) {
    nowRef.now += 10;
    tracker.track(`u${Math.floor(rng() * pool)}`, nowRef.now);
  }
  for (i = 0; i < bursts; i++) {
    const user = `u${Math.floor(rng() * pool)}`;
    for (let m = 0; m < 5; m++) {
      nowRef.now += 20;
      tracker.track(user, nowRef.now);
    }
  }
}

function bench(limit, pool, warmupEvents = 20_000) {
  const tracker = new SpamTracker({ limit });
  const rng = mulberry32(0xdead);
  const nowRef = { now: 1_700_000_000_000 };
  simulate(tracker, warmupEvents, pool, rng, nowRef);

  const samples = [];
  for (let run = 0; run < RUNS; run++) {
    const start = performance.now();
    simulate(tracker, EVENTS, pool, rng, nowRef);
    const elapsedMs = performance.now() - start;
    samples.push(EVENTS / (elapsedMs / 1000));
  }
  return median(samples);
}

console.log(`Throughput benchmark (messages/second, median of ${RUNS} runs, ${EVENTS.toLocaleString()} events)`);
console.log("=".repeat(78));
console.log(`${"user pool".padEnd(12)} | ${"limit=5".padEnd(14)} | ${"limit=1".padEnd(14)} | ratio (5/1)`);
console.log("-".repeat(78));

const rows = [];
for (const pool of POOLS) {
  const limit5 = bench(5, pool);
  const limit1 = bench(1, pool);
  rows.push({ pool, limit5, limit1 });
  console.log(
    `${String(pool).padEnd(12)} | ${limit5.toLocaleString(undefined, { maximumFractionDigits: 0 }).padEnd(14)} | ${limit1.toLocaleString(undefined, { maximumFractionDigits: 0 }).padEnd(14)} | ${(limit5 / limit1).toFixed(2)}x`,
  );
}

console.log("-".repeat(78));
const first = rows[0];
const last = rows[rows.length - 1];
console.log(
  `Scaling check (limit=5): pool ${first.pool} -> ${last.pool} (${last.pool / first.pool}x) changed throughput ${(last.limit5 / first.limit5).toFixed(2)}x`,
);
console.log(
  last.limit5 < first.limit5 * 0.5
    ? "Note: throughput drops sharply with pool size - cleanup sweep is O(tracked users) per message"
    : "Note: throughput is roughly stable across pool sizes",
);
