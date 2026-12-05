# discord-spam-bot-js

TypeScript/Bun port of the [Rust discord-spam-bot](../discord-spam-bot). Instantly bans any user who sends a message in a target channel (edit `MESSAGE_LIMIT` in `src/spamTracker.ts` to require N messages within the window instead).

## Setup

```sh
bun install
cp .env.example .env   # fill in DISCORD_TOKEN, TARGET_CHANNEL_ID, LOG_CHANNEL_ID
bun start              # Bun runs the TypeScript sources directly - no build step
```

## Behavior

- Watches a single target channel (from `TARGET_CHANNEL_ID`).
- Bans users who send `MESSAGE_LIMIT` (1) messages within `TIME_WINDOW` (5 seconds) — instant ban by default.
- A per-user cooldown (`BAN_COOLDOWN_MS`, 5 minutes) suppresses duplicate ban attempts for messages already in flight after a ban.
- Never bans bots or members holding an ignored role (set `IGNORED_ROLES` in `.env`).
- Deletes the triggering message plus the user's other recent messages within the time window.
- Bans with 1 day of message deletion and sends a `🚨 Automatic Ban` (or `⚠️ Ban failed`) report to `LOG_CHANNEL_ID`.
- `/purge` deletes messages in all eligible text channels (optionally filter by user or select a channel to limit the scan).
- `/ping` reports websocket latency and uptime.

## Production deployment

### Environment

| Variable | Required | Description |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token from the Discord Developer Portal |
| `TARGET_CHANNEL_ID` | yes | Channel the spam bot watches |
| `LOG_CHANNEL_ID` | no | Channel for ban/purge reports (startup warns if unset) |
| `PURGE_BATCH_DELAY_MS` | no | Delay between purge batches, default `1000` ms. Increase to `2000`-`5000` ms to reduce load during large purges (slower completion). |

### Required permissions

Invite the bot with `applications.commands`, and grant these on the server/channels:

- **Ban Members** (server) — auto-ban
- **Manage Messages** (target + purge channels) — delete/bulk-delete
- **Read Message History** (target + purge channels) — fetch messages
- **View Channel** (target + log channels)
- **Send Messages** (log channel)

The bot runs startup diagnostics on connect and logs a `[CONFIG]` list of any missing pieces — fix those before relying on it.

### Process supervision (pm2)

pm2 is included as a dev dependency, so `bun install` provides it on every boot. It uses the `bun` interpreter:

```sh
pm2 start ecosystem.config.js   # local dev
```

**On a hosting panel (wispbyte/Pterodactyl-style), pm2 must run in no-daemon mode** or the panel terminates it when the console session ends. Use this startup command:

```sh
if [[ -d .git ]] && [[ 0 == "1" ]]; then git pull; fi; if [[ ! -z ${BUN_PACKAGES} ]]; then bun install ${BUN_PACKAGES}; fi; if [[ ! -z ${RMBUN_PACKAGES} ]]; then bun remove ${RMBUN_PACKAGES}; fi; if [ -f /home/container/package.json ]; then bun install; fi; bunx pm2 delete all 2>/dev/null; bunx pm2 start ecosystem.config.js --no-daemon
```

The `--no-daemon` flag keeps pm2 attached to the console so the panel supervises it, and `pm2 delete all` clears any stale process table from a previous boot. Logs appear in the panel console; the bot handles SIGTERM with a clean shutdown on panel stop/restart. `pm2 save`/`pm2 startup` are not needed in containers.

### CPU limits (1-core hosts)

The bot is low-CPU by design: spam tracking is O(tracked users) per message with a 5s window, and purge deletes in 100-message batches with a 1s pause between them. If your host kills processes above a CPU threshold, keep `PURGE_BATCH_DELAY_MS` at or above `1000` and avoid running a purge during peak load — a full-guild purge pages through every channel sequentially and will take minutes on a large server.

## Tests

```sh
bun run test              # unit + concurrency + fuzz + purge
bun run typecheck         # strict TypeScript check (no emit)
bun run test:memory-leak  # GC-driven heap growth check
bun run test:benchmark    # throughput scaling
```