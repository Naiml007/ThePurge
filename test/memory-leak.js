import { SpamTracker, TIME_WINDOW_MS } from "../src/spamTracker";

const PHASES = Number(process.env.PHASES ?? 16);
const EVENTS_PER_PHASE = Number(process.env.EVENTS_PER_PHASE ?? 40_000);
const USER_POOL = Number(process.env.USER_POOL ?? 2_000);
const WARMUP_EVENTS = Number(process.env.WARMUP_EVENTS ?? 20_000);

function gc() {
  if (typeof Bun !== "undefined") {
    Bun.gc(true);
  } else if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
}

function heapUsedMb() {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function sanityChecks() {
  const t1 = new SpamTracker();
  assert(t1.track("a", 1_000) === true, "limit 1 must trigger on first message");
  assert(t1.size === 0, "triggering user must be removed");

  const t = new SpamTracker({ limit: 5 });
  for (let i = 0; i < 4; i++) {
    assert(t.track("a", 1_000 + i) === false, "under limit must not trigger");
  }
  assert(t.size === 1, "pending users must be tracked");
  assert(t.track("a", 1_005) === true, "5th in-window message must trigger");
  assert(t.size === 0, "triggering user must be removed");
  t.track("b", 2_000);
  assert(t.size === 1, "pending users must be tracked");
  t.track("c", 2_000 + TIME_WINDOW_MS + 1);
  assert(t.size === 1, "stale entries must be swept on next message");
}

function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function simulate(tracker, events, userPool, rng, nowRef, counts) {
  const jumps = Math.floor(events * 0.15);
  const fresh = Math.floor(events * 0.6);
  const spam = Math.floor(events * 0.2);
  const bursts = events - jumps - fresh - spam;

  let i = 0;
  for (; i < jumps; i++) {
    nowRef.now += TIME_WINDOW_MS + Math.floor(rng() * 2_000);
    const userId = `u${Math.floor(rng() * userPool)}`;
    if (tracker.track(userId, nowRef.now)) counts.triggers++;
  }
  for (i = 0; i < spam; i++) {
    const userId = `u${Math.floor(rng() * userPool)}`;
    nowRef.now += 10;
    if (tracker.track(userId, nowRef.now)) counts.triggers++;
  }
  for (i = 0; i < bursts; i++) {
    const userId = `u${Math.floor(rng() * userPool)}`;
    for (let m = 0; m < 5; m++) {
      nowRef.now += 20;
      if (tracker.track(userId, nowRef.now)) counts.triggers++;
    }
  }
  for (; i < fresh; i++) {
    const userId = `u${i % userPool}`;
    nowRef.now += 1;
    if (tracker.track(userId, nowRef.now)) counts.triggers++;
  }
}

function linearSlope(values) {
  const n = values.length;
  const xs = Array.from({ length: n }, (_, k) => k);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = values.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let k = 0; k < n; k++) {
    num += (xs[k] - meanX) * (values[k] - meanY);
    den += (xs[k] - meanX) ** 2;
  }
  return den === 0 ? 0 : num / den;
}

function runScenario(name, options) {
  const { limit, phases = PHASES, events = EVENTS_PER_PHASE, pool = USER_POOL } = options;

  const tracker = new SpamTracker({ limit });
  const rng = mulberry32(0xc0ffee);
  const nowRef = { now: 1_700_000_000_000 };
  const counts = { triggers: 0 };

  simulate(tracker, WARMUP_EVENTS, pool, rng, nowRef, counts);
  const warmupHeap = heapUsedMb();

  console.log("");
  console.log(`Scenario: ${name}`);
  console.log("  phase | triggers | tracked | swept | heapPeak | heapSwept");
  console.log("-".repeat(64));

  const heaps = [];
  const sweptSizes = [];
  const peakSizes = [];
  for (let phase = 1; phase <= phases; phase++) {
    simulate(tracker, events, pool, rng, nowRef, counts);
    const peakSize = tracker.size;
    const heapPeak = heapUsedMb();
    nowRef.now += TIME_WINDOW_MS + 1;
    tracker.track(`sweep-${phase}`, nowRef.now);
    const afterSweep = tracker.size;
    const heap = heapUsedMb();
    heaps.push(heap);
    sweptSizes.push(afterSweep);
    peakSizes.push(peakSize);
    console.log(
      `${String(phase).padStart(6)} | ${String(counts.triggers).padStart(8)} | ${String(peakSize).padStart(7)} | ${String(afterSweep).padStart(6)} | ${heapPeak.toFixed(2).padStart(9)} | ${heap.toFixed(2)}`,
    );
  }

  for (let k = 0; k < 50; k++) {
    nowRef.now += TIME_WINDOW_MS + 1;
    tracker.track(`drain-${k}`, nowRef.now);
  }
  const drainedSize = tracker.size;
  const drainedHeap = heapUsedMb();

  const firstMedian = heaps.slice(0, 5).sort((a, b) => a - b)[2];
  const lastMedian = heaps.slice(-5).sort((a, b) => a - b)[2];
  const slope = linearSlope(heaps.slice(-10));
  const mapLeak = sweptSizes.some((s) => s > 5);
  const heapLeak = lastMedian - firstMedian > 10 && slope > 0.8;
  const pass = !mapLeak && !heapLeak && drainedSize <= 2;

  console.log("-".repeat(64));
  console.log(`Warm-up baseline heap:      ${warmupHeap.toFixed(2)} MB`);
  console.log(`Peak tracked entries:       ${Math.min(...peakSizes)}-${Math.max(...peakSizes)}`);
  console.log(`First-5 phase median heap:  ${firstMedian.toFixed(2)} MB`);
  console.log(`Last-5 phase median heap:   ${lastMedian.toFixed(2)} MB`);
  console.log(`Heap drift (last-first):    ${(lastMedian - firstMedian).toFixed(2)} MB`);
  console.log(`Slope (last 10 phases):     ${slope.toFixed(3)} MB/phase`);
  console.log(`Post-sweep tracked entries: ${Math.min(...sweptSizes)}-${Math.max(...sweptSizes)}`);
  console.log(`After drain:                ${drainedSize} tracked entries, ${drainedHeap.toFixed(2)} MB heap`);
  console.log(pass ? "Verdict: PASS - no memory leak detected" : "Verdict: LEAK DETECTED");
  return pass;
}

console.log("Discord spam bot - memory leak test");
console.log("=".repeat(64));
console.log(
  `Phases: ${PHASES} | events/phase: ${EVENTS_PER_PHASE.toLocaleString()} | user pool: ${USER_POOL.toLocaleString()} | window: ${TIME_WINDOW_MS}ms`,
);
console.log("=".repeat(64));

sanityChecks();
console.log("Sanity checks: PASS");

const limit5 = runScenario("accumulating users (limit=5, README behavior)", { limit: 5 });
const limit1 = runScenario("shipped default (limit=1)", { limit: 1, phases: 8, events: 20_000, pool: 500 });

console.log("");
console.log("=".repeat(64));
console.log(limit5 && limit1 ? "OVERALL: PASS - no memory leaks in either scenario" : "OVERALL: LEAK DETECTED");
process.exitCode = limit5 && limit1 ? 0 : 1;
