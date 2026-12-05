# GUIDELINES.md

Parity rules for the TypeScript port. The bot must behave exactly like the JS bot (`discord-spam-bot-js` before the port). If you intentionally change one of these, update this file and the tests in the same commit.

## Spam auto-ban flow (src/index.ts)

Order of checks in `handleMessage`:

1. Ignore bots (`author.bot`).
2. Ignore every channel except `TARGET_CHANNEL_ID`.
3. Require a guild message and a cached `member`.
4. Skip members holding any `IGNORED_ROLES` role.
5. Skip users with an active `BanCooldown`.
6. `SpamTracker.track(userId)` must return `true` (`MESSAGE_LIMIT = 1`, `TIME_WINDOW_MS = 5000`).
7. Mark the cooldown **before** any await, so in-flight messages from the same user are suppressed.
8. Delete the triggering message; a failure is logged and the ban continues.
9. Delete the user's other messages: fetch the last 20 in the channel, keep only same author and `createdTimestamp >= now - TIME_WINDOW_MS`; per-message delete failures are logged and skipped.
10. Ban with `deleteMessageSeconds: 86400` and the reason string `Automatic spam detection: 1 messages within 5 seconds`.
11. On ban failure: clear the cooldown (so the next message retries immediately) and send the `⚠️ **Ban failed**` log. On success send the `🚨 **Automatic Ban**` log.

Other invariants:

- `SpamTracker` wipes a user's timestamps when they trigger, and lazily sweeps stale users on every `track` call (O(tracked users), 5s window is fine).
- `BanCooldown` expires at exactly `durationMs` (`>=`), default 5 minutes.
- Log/report strings, emoji and field labels stay byte-identical to the JS port.
- Startup diagnostics (`runStartupChecks`) only log `[CONFIG]` problems; they never abort boot.

## Purge (src/purge.ts)

- Deny with an ephemeral message unless the member has **Administrator** or **Manage Messages**.
- Ignored members are collected by scanning cached `roles`; fetch all members only when the `GuildMembers` intent is enabled. A user with an ignored role cannot be purged even when explicitly targeted.
- Channels purged: text-based, not a thread, bot has **Manage Messages** and **Read Message History**. An optional channel selection limits the scan; when omitted, all eligible channels are scanned.
- Batch size 100. Delay is `PURGE_BATCH_DELAY_MS` when it parses to a positive number, else `1000`. Progress edit every 5 channels. Inter-channel sleep is `min(BATCH_DELAY_MS, 250)`.
- `filterBatch` order: pinned preserved → ignored authors preserved → optional target-user filter → age check `now - createdTimestamp < 14 days` (strict `<`; a message exactly 14 days old is skipped).
- Call `bulkDelete(messageIds, true)` so Discord's `filterOld` re-check cannot fail the whole batch.
- Stop paging when a fetch returns 0 messages or when the oldest fetched message is older than 14 days.
- Summary format is fixed: target, channels scanned, deleted, skipped older than 14 days, pinned preserved, plus protected-roles line only when `> 0`, plus failed-channels line only when non-empty. Send it to the interaction and, when `LOG_CHANNEL_ID` is set, to that channel.

## Commands

- Definitions live next to their implementation (`purgeCommand`/`runPurge`, `pingCommand`/`runPing`) and are listed in `COMMANDS` in `src/commands.ts`.
- Registration is per-guild only, for guilds in cache at startup: edit the command with the same name, otherwise create it. No global commands.
- All replies are ephemeral via `flags: MessageFlags.Ephemeral` (never `ephemeral: true`).
- `/ping` reports websocket ping and uptime as `Xd Yh Zm`.
- Command failures reply with `Command failed: <message>`; purge summary send failures are logged and do not fail the command.

## TypeScript rules

- `bun run typecheck` must pass with `strict` on; there is no emit and no build step.
- Source imports are extensionless; use `import type` for type-only imports.
- Use `errorMessage(error)` from `src/errors.ts` in every `catch` that needs text.
- Casts are allowed only where a runtime check already guarantees the narrower type (for example `target as GuildTextBasedChannel` after `isTextBased()`); never blanket-`any`.
- Keep env parsing identical: comma split, `trim()`, drop empty strings; `IGNORED_ROLES` is read in both index and purge.

## Verification

```sh
bun run typecheck
bun run test
bun run test:memory-leak   # optional, slow
bun run test:benchmark     # optional, throughput check
```

Manual smoke test: start the bot, confirm `Startup checks: OK`, post in the target channel with a non-staff account, confirm ban + log, then run `/ping` and `/purge @user`.
