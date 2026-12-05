# AGENTS.md

Discord spam-protection bot: auto-bans users who message a target channel, plus `/purge` and `/ping` slash commands. TypeScript/Bun port of the Rust bot in the sibling `discord-spam-bot` directory.

## Commands

- Runtime is **Bun, not Node** — run everything with `bun`, never `npm`/`node` scripts.
- Bun runs the `.ts` sources directly; there is no build step and none should be added.
- `bun start` / `bun run dev` (watch mode) / `bun install`
- `bun run typecheck` (`tsc --noEmit`, strict) must pass before reporting done.
- Tests: `bun run test` (unit + concurrency + fuzz + purge suites). Run one suite with e.g. `bun run test/unit.js`. All tests are offline (no Discord connection). Test files are plain `.js` and import the TS sources extensionless.

## Environment

- Bun auto-loads `.env` (no dotenv import needed). `.env` is gitignored; keep `.env.example` in sync when adding vars.
- `DISCORD_TOKEN` and `TARGET_CHANNEL_ID` are required (src/index.ts throws at boot via `requireEnv` if missing).
- `IGNORED_ROLES` (comma-separated role IDs) is consumed in **two places**: src/index.ts (never auto-ban) and src/purge.ts. Empty value = no ignored roles.
- `LOG_CHANNEL_ID` optional; bot warns at startup if unset. `PURGE_BATCH_DELAY_MS` only affects purge batching.

## Architecture

- Entrypoint `src/index.ts`: spam auto-ban flow + startup diagnostics + interaction/message wiring.
- Slash commands live in `src/*.ts` exporting a `{name, description, options}` definition plus a `runX(interaction)` function; every command must be added to the `COMMANDS` array in `src/commands.ts` or it won't register.
- Commands are registered **per-guild** (guild commands), only for guilds in cache at startup — no global registration.
- Spam threshold is hardcoded in `src/spamTracker.ts`: `MESSAGE_LIMIT = 1`, `TIME_WINDOW_MS = 5s` (instant ban by default). Tests read the same exports.
- Purge respects Discord's 14-day bulk-delete limit (older messages skipped, pinned preserved); batch size/delay constants are exported from `src/purge.ts` for tests.
- `src/errors.ts` exists only to narrow `catch` values to a message; keep new catches using it.

## Conventions

- Imports inside `src/` are extensionless (`./purge`), matching `moduleResolution: "bundler"`; keep type-only imports as `import type`.
- discord.js is resolved at ^14.16.3 (14.27.x today). `ephemeral: true` is **deprecated** and prints a stack-trace warning — use `flags: MessageFlags.Ephemeral`. Call `isSendable()` before `.send()` (`isTextBased()` includes `PartialGroupDMChannel`, which cannot send).
- Prefer discord.js types. When a runtime guard has already proven a narrower type, cast once at that boundary (`channel as GuildTextBasedChannel`) rather than widening everything to `any`.
- Behavior must stay identical to the JS port; the invariants are spelled out in GUIDELINES.md.
- Do not commit `.env` or tokens; secrets belong only in the gitignored `.env`.

## Deployment

- pm2 via ecosystem.config.js (bun interpreter, `script: "src/index.ts"`, loads `.env` via `env_file`). On panel hosts pm2 must run `--no-daemon` (see README for the exact startup command); `pm2 save`/`startup` are not used in containers.
