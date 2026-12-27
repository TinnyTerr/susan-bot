# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Hangout Bot** is a Discord bot for scheduling events with RSVPs and managing Quiplash-style game prompts. Built with Bun + TypeScript using discord.js and bun:sqlite (local SQLite storage, no external database).

Built as a tribute to Susan, the owner's late cat.

Four main commands:

- **`/event`**: create/list/info/cancel events with two-tier RSVP system (basic Go/Maybe/No, or advanced with arrival/departure times and notes); `resend` (event managers only) reposts an event's embed as a new pinned message, strips buttons from and unpins the old one (so only the new message is live), useful when the pinned embed gets buried or lost
- **`/quiplash`**: add/import/list/remove game prompts by category, draw random prompts with repeat-avoidance via cooldown tracking; `latest` (quiplash managers only) posts/refreshes a pinned "latest prompts" board that's automatically re-edited whenever prompts are added, imported, or removed, and includes a "Top Contributors" leaderboard (by total prompts added, across all categories regardless of the board's own category filter) plus an "Add Prompt" button that opens a modal (prompt text + optional category) so prompts can be added without typing the slash command — see `quiplashView.ts` and `interactions/quiplash.ts`
- **`/cat`**: `show` (default-style usage) posts a random photo/video from a per-cat media folder (`CAT_MEDIA_DIR/<name>/`); defaults to `CAT_DEFAULT_NAME` (susan), `name:any` picks a random cat. Media can be local files or links: `add url:<link> name:<cat>` validates the URL (http(s), direct image/video extension, not a private/loopback host) and checks it's reachable, then appends it to `CAT_MEDIA_DIR/<name>/links.txt` (creating the cat folder if new) — links are posted directly as message content (Discord auto-embeds them) rather than downloaded. Optional `stretch:wide|tall|random` or `aspect:<ratio>` (`16:9`, `4x3`, `2.5`; 0.1–10, keeps pixel area roughly constant; mutually exclusive with `stretch`) on `show` restricts the pick to local .jpg/.png/.webp files and distorts it with the builtin `Bun.Image` (`resize(..., { fit: "fill" })`, longest side capped at 4096) before uploading — see `stretchImage()`. No database — reads the filesystem on each call.
- **`/git`**: `status` shows the current commit and whether origin has new commits; `update` (role-gated) pulls, reinstalls deps, and restarts the bot process (guarded against overlapping runs — see "Auto-update" below); `log`/`search`/`show` browse the commit history — paginated embeds with Prev/Next buttons (`gitlog:<mode>:<page>:<query>` custom IDs, handled in `interactions/git.ts`), `search` filters by commit message, `show <hash>` displays a single commit's message and changed files; `tree` renders the repo's file/directory structure at a given ref (defaults to `HEAD`) as an indented tree, via `git.getFileTree()` — the ref is validated against a strict pattern and confirmed to resolve with `rev-parse --verify` before being passed to `ls-tree`, since it comes straight from user input. All read-only subcommands reply ephemerally, and commit text is always rendered inside code blocks / with `allowedMentions: { parse: [] }` since commit messages are attacker-influenceable free text. See `gitView.ts` for embed building.

- **Cat upload site (`src/web/`, `bun run web`)**: separate Bun.serve process, not part of the shard manager, sharing the sqlite DB with the bot. Login is Discord OAuth2 (`web/oauth.ts`, `identify` scope, the bot's own app: `CLIENT_ID` + `DISCORD_CLIENT_SECRET`; token revoked after reading `users/@me`; `GUILD_ID` membership checked with the bot token). Storage is one files-server account (`CAT_FILES_API_KEY`): `catUploads.ts` uploads/deletes there (both single-shot and protocol-2 chunked `/api/files/upload/{init,chunk,finalize}`), tracks `cat_uploads` and `cat_uploaders` rows, and builds the review embed/buttons. `web/upload.ts` validates (extension, magic bytes, size, per-user pending cap), uploads, records the row, and posts it to `CAT_REVIEW_CHANNEL_ID` over Discord REST; the frontend is a React app (`web/client.tsx`, bundled on demand via `Bun.build()` in `pages.ts` and served at `/app.js`) that runs protocol-2 chunked uploads proxied through `/upload/{init,chunk,finalize,abort}`, where `upload.ts` binds the `upload_id` to the logged-in user, peeks the first 16 bytes of chunk 0 via `peekStreamHead()` to verify magic bytes (`looksLikeMedia()`) before streaming `req.body` through to the files server with `CAT_FILES_API_KEY`, and polls/replays finalize (`POST /upload` multipart remains as a no-JS fallback). Allowed uploaders' files are appended to `links.txt` immediately; others are `pending` until a manager clicks Approve / Approve with rename (modal: name + cat) / Approve + trust user / Deny (`interactions/catUploads.ts`; `reviewUpload()` is an atomic `WHERE status='pending'` claim so double clicks can't double-append). Denied files are deleted from the files server. `/cat review|allow|deny|reset|uploaders` gated by `canManageCatUploads()` (empty `CAT_MANAGER_ROLE_IDS` = admins only, unlike the other manager checks). `catLinks.ts` owns `links.txt` (`url[\tname[\tuploaderId]]`) and `normaliseCatName()`; `/cat show` captions links as `<name> from <@id>` with mentions suppressed. Denied users lose their session on the next request. `server.ts` sessions are in memory (HttpOnly SameSite=Lax cookie + Origin check on POSTs); `pages.ts` renders the HTML shell and bundles `client.tsx`.

- **`/anime`, `/movie`, `/music`**: lookup commands that search AniList (anime/manga, GraphQL, no key), TMDB (movies/TV, needs `TMDB_API_KEY`, replies ephemerally that it's unset otherwise) and Deezer (track/album/artist, no key). Each service in `src/services/` normalises results to `MediaResult` (`services/media.ts`); `mediaView.ts` renders the top hit as an embed with the rest under "Also"; `utils/replyWithLookup.ts` is the shared defer/search/error flow. No database, nothing stored.

- **`/play`, `/skip`, `/stop`, `/queue`**: voice playback (separate from the `/music` Deezer lookup). `/play` takes YouTube/Spotify/Apple Music links (tracks, albums, playlists), any other URL yt-dlp understands, or search words. `MusicManager` (`managers/MusicManager.ts`) holds one `GuildQueue` per guild (voice connection, `AudioPlayer`, queue, loop mode, idle-leave timer). Resolution is in `services/music/`: `resolve.ts` routes input; `spotify.ts` (client-credentials API, else embed-page scrape) and `apple.ts` (MusicKit JWT API, else iTunes lookup for songs/albums and JSON-LD scrape for playlists) turn links into metadata-only tracks carrying a `search` query; `ytdlp.ts` resolves YouTube/search. At play time each track is streamed via `yt-dlp -o -` (`bestaudio[acodec=opus]`) into `demuxProbe`, so no ffmpeg is needed as long as the source is WebM/Opus. Needs the `GuildVoiceStates` intent and yt-dlp on the host. Commands now receive the `ManagerRegistry` as a second `execute` argument.

- **`/video`**: takes two message IDs (or Discord message links, in either chronological order) and captures every message, attachment, embed, sticker, video, GIF, and voice message between them (`services/video/messages.ts`, verifying the caller has `ViewChannel` + `ReadMessageHistory` on the target channel). Supports three `mode` options:
  - `video` (default): renders one 1280×720 Discord-styled dark-mode slide per message via `@napi-rs/canvas` (`services/video/renderSlide.ts` — avatar, role-colored display name, `APP` badge, timestamp, reply preview, mention/code pills, custom server emojis, embeds, image grids, voice-message waveform cards) and encodes/concatenates MPEG-TS segments into an `.mp4` with `ffmpeg` (`services/video/ffmpeg.ts`). Pacing defaults to `VIDEO_SECONDS_PER_WORD` (1s/word, min `VIDEO_MIN_SLIDE_SECONDS` = 2s); slides are silent except video attachments and voice/audio messages, which play for their full duration with original audio. Falls back to `archive` automatically if `ffmpeg` isn't installed.
  - `archive`: builds a `.zip` (`services/video/archive.ts`, pure Bun/zlib ZIP writer) containing every downloaded image, GIF, video, and voice message named and timed chronologically (`media/<index>_<timestamp>_<author>_<kind>_<duration>_<name>.<ext>`), plus `transcript.txt`, `manifest.json`, and an offline Discord-themed `index.html` viewer.
  - `both`: attaches both the `.mp4` and `.zip`. Oversized outputs upload via `uploadToFiles()` when `CAT_FILES_API_KEY` is configured. Requires **Message Content Intent** enabled in the Discord Developer Portal so REST `messages.fetch` returns message text and attachments.

Tone: bot messages are plain text — no decorative emojis. RSVP emoji are opt-in via `RSVP_EMOJI_*` env vars (blank by default).

## Development Commands

```bash
bun run dev              # Auto-restart on changes
bun run start            # Run the bot
bun run deploy-commands  # Sync slash commands with Discord (useful before starting bot)
bun run web              # Cat upload site (Discord login, files-server storage)
```

All three commands use `src/index.ts` (dev/start) or `src/deploy-commands.ts` (deploy-commands) as entry points.

## Setup

1. Create Discord application + bot at https://discord.com/developers/applications — copy **token** and **application ID**
2. Invite bot to server with `applications.commands` + `bot` scopes (permissions: Send Messages, Embed Links, Read Message History)
3. `bun install`
4. `cp .env.example .env` and fill `DISCORD_TOKEN`, `CLIENT_ID`, `GUILD_ID` (guild ID speeds up command registration to ~5 sec instead of 1 hour)
5. `bun run dev` or `bun run start`

On startup, the bot syncs slash commands — any stale commands from older versions are deleted automatically.

## High-Level Architecture

**Shard Manager + Shard split (`src/index.ts`, `src/bot.ts`)**

`bun run dev`/`bun run start` run `src/index.ts`, which is a supervisor, not the Discord client. It spawns one child process per shard from `src/bot.ts` (count from `SHARD_COUNT`, default 1) via `Bun.spawn` with IPC enabled, and keeps them alive:

- On a clean exit requested by the shard itself (`process.send({ type: "restart" })`, used by `/git update` and auto-update — see `scheduleRestart()` in `src/update.ts`), the manager spawns a fresh shard process immediately.
- On an unexpected crash, the manager respawns after a short delay, with a crash-loop guard (gives up after 5 crashes within 60s).
- The manager itself is never replaced or restarted — this is why updates no longer leave an orphaned background process: only the shard child is killed and respawned, the supervisor watching it stays up the whole time.

**Shard (`src/bot.ts`, `src/client.ts`)**

- `bot.ts` is the shard entry: builds a `Bot`, starts it, and on `SIGTERM` (sent by the manager on shutdown or restart) stops it and exits cleanly
- `client.ts` `Bot` owns the discord.js `Client` (`SHARD_ID`/`SHARD_COUNT` env vars set by the manager, guild intents) and a `ManagerRegistry`; `start()` registers managers, runs `initAll()`, logs in, and runs `readyAll()` on `clientReady`; `stop()` runs `stopAll()` then destroys the client

**Managers (`src/core/`, `src/managers/`)** — same layout as the `discord-template` repo

- `core/Manager.ts`: base class (EventEmitter, pino child logger, `init()`/`ready()`/`stop()` hooks); `core/ManagerRegistry.ts`: holds managers by name plus a shared `bus`
- `CommandManager`: loads `src/commands/*.ts` (default export via `defineCommand()`), syncs them to Discord on ready (stale commands removed; `loadCommands()`/`syncCommands()` are also used by `deploy-commands.ts`), dispatches slash commands and autocomplete
- `InteractionManager`: loads `src/interactions/*.ts` (default export one or an array of `defineInteraction({ kind, prefix, execute })`) and routes buttons/modals by customId prefix
- `EventManager`: loads `src/events/*.ts` (`defineEvent()`), binds them to the client and mirrors each onto the bus as `discord:<event>`; `events/interactionCreate.ts` is the single dispatch point and owns interaction error handling
- `LogManager` (hands the client to `discordLogger.ts`), `CleanupManager` (event cleanup loop), `UpdateManager` (auto-update loop)
- To add a command/handler/event: drop a file in the matching folder, no registration elsewhere. Command files also keep named `data`/`execute` exports (tests import `execute`)

**Command System**

- `src/commands/*.ts` default-export a `Command` (`data`, `execute`, optional `autocomplete`); `cat.ts` provides `autocomplete` for cat-name suggestions

**Git Auto-Update (`src/git.ts`, `src/update.ts`, `src/commands/git.ts`)**

- `git.ts`: thin wrappers around `git` CLI calls (`fetch`, `rev-parse`, `log`, `status --porcelain`, `pull --ff-only`) via `Bun.spawnSync`
- `update.ts`: `checkForUpdates()` fetches + diffs local vs. `origin/<branch>`; `applyUpdate()` pulls (refuses if the working tree is dirty) and runs `bun install` if `AUTO_UPDATE_INSTALL_DEPS`; `scheduleRestart()` sends `{ type: "restart" }` over IPC to the shard manager (`src/index.ts`, our parent process) and exits — the manager spawns the replacement, so this works regardless of how the bot was started (`bun run start`, `bun run dev`, a process manager)
- `managers/UpdateManager.ts`: polls on `AUTO_UPDATE_POLL_INTERVAL_MS` when `AUTO_UPDATE_ENABLED=true` and applies+restarts automatically
- `commands/git.ts`: `/git status` (anyone) and `/git update` (gated by `UPDATE_MANAGER_ROLE_IDS`)
- Requires the deployment to be a git checkout with an `origin` remote

**Logging (`src/logger.ts`, `src/discordLogger.ts`)**

- `logger.ts`: single pino instance, level/pretty-print controlled by `LOG_LEVEL`/`LOG_PRETTY`; used throughout instead of `console.*`
- `discordLogger.ts`: `setLoggerClient()` (called once on ready) + `logToDiscordChannel(level, message)` mirrors git pulls, updates, and errors to `LOG_CHANNEL_ID` if set; no-op otherwise

**Database Layer (`src/db.ts`)**

- SQLite database initialized with WAL mode
- Tables: `events`, `rsvps`, `prompts`, `prompt_usage`, `quiplash_boards`, `cat_uploads`, `cat_uploaders`
- Exports TypeScript interfaces for all row types (EventRow, RsvpRow, PromptRow)
- All DB queries use bun:sqlite's query builder with typed generics — avoid raw SQL

**Configuration (`src/config.ts`)**

- Centralized config object populated from environment variables (see `.env.example`)
- All behavioral knobs live here: display settings, role-based permissions, RSVP emoji, cleanup intervals, Quiplash repeat-avoidance
- Parsing helpers: `required()`, `optional()`, `int()`, `roleList()`, `bool()`

**Cleanup (`src/managers/CleanupManager.ts`)**

- polls on `EVENT_CLEANUP_POLL_INTERVAL_MS` and deletes events (and their rsvps) whose `startTime` is older than `EVENT_CLEANUP_HOURS`; disabled when `EVENT_CLEANUP_HOURS` is 0

**Interactions (`src/interactions/rsvp.ts`)**

- Handles RSVP button clicks (yes/maybe/no) — updates `rsvps` table, edits embed to show counts
- Handles modal submission from advanced RSVP (arrival time, departure time, note)

**Utilities**

- `src/eventView.ts`: builds Discord embeds (`buildEventEmbed()`) and components (`buildEventComponents()`) for event messages
- `src/quiplashView.ts`: builds the "latest prompts" board embed (`buildLatestPromptsEmbed()`) and re-edits every stored board message for a guild/category (`refreshQuiplashBoards()`), backed by the `quiplash_boards` table (one row per pinned board, `category = NULL` means "all categories")
- `src/formatting.ts`: Discord timestamp formatting with relative/absolute modes
- `src/permissions.ts`: role-based access checks, plus `isAdmin()` for the bot-wide `ADMIN_USER_IDS` bypass

## Data Flow

1. User types slash command in Discord
2. `Events.InteractionCreate` fires in `bot.ts`
3. Command name looked up in `commands` map, `execute()` called
4. Command reads/writes `db` (events, rsvps, prompts tables)
5. Command builds Discord embed/components via `eventView.ts` and responds to interaction
6. For events: message posted to channel, `messageId` stored in `events` table for later updates; a discussion thread is started on that message and its `threadId` stored too, since the channel is expected to be read-only outside of threads
7. Button/modal interactions route to `interactions/rsvp.ts`, which edits the message in place

Cleanup loop runs independently: every `EVENT_CLEANUP_POLL_INTERVAL_MS`, deletes events (and rsvps) older than `EVENT_CLEANUP_HOURS`.

## Configuration & Environment Variables

All knobs in `.env` (see `.env.example`):

- **Discord**: `DISCORD_TOKEN`, `CLIENT_ID`, `GUILD_ID` (optional, for fast propagation)
- **Database**: `DATABASE_PATH` (defaults to `./data/bot.sqlite`)
- **Admin**: `ADMIN_USER_IDS` (comma-separated Discord user IDs) bypass every manager-role check bot-wide (events, quiplash, `/git update`)
- **Events**: timezone, locale, RSVP emoji, role-based permissions, cleanup interval, advanced RSVP toggle
- **Quiplash**: default category, random draw limits, manager roles, repeat-avoidance cooldown
- **Media**: `TMDB_API_KEY` (only `/movie` needs it)
- **Music playback**: `YTDLP_PATH`, `YTDLP_COOKIES_FILE`, `SPOTIFY_CLIENT_ID/SECRET`, `APPLE_MUSIC_TEAM_ID/KEY_ID/PRIVATE_KEY_PATH` (all optional), `MUSIC_MAX_QUEUE`, `MUSIC_MAX_PLAYLIST_IMPORT`, `MUSIC_IDLE_LEAVE_SECONDS`
- **Message video / archive**: `FFMPEG_PATH`, `FFPROBE_PATH`, `VIDEO_MAX_MESSAGES`, `VIDEO_SECONDS_PER_WORD`, `VIDEO_MIN_SLIDE_SECONDS`, `VIDEO_MAX_UPLOAD_BYTES`
- **VC Tracker (`/vc`) & MongoDB**: `MONGODB_URI` (defaults to `mongodb://100.100.1.3:27017`), `MONGODB_DB` (defaults to `susan_bot`), `VC_TRACK_BOTS`, `VC_LEADERBOARD_LIMIT`
- **Cats**: `CAT_MEDIA_DIR`, `CAT_DEFAULT_NAME`, `CAT_MAX_UPLOAD_BYTES`
- **Upload site**: `WEB_PORT`, `WEB_HOST`, `WEB_PUBLIC_URL`, `DISCORD_CLIENT_SECRET`, `WEB_SESSION_HOURS`, `CAT_FILES_BASE`, `CAT_FILES_API_KEY`, `CAT_FILES_DIRECTORY_ID`, `CAT_REVIEW_CHANNEL_ID`, `CAT_MANAGER_ROLE_IDS`, `CAT_MAX_PENDING_PER_USER`
- **Auto-update**: `UPDATE_MANAGER_ROLE_IDS`, `AUTO_UPDATE_ENABLED`, `AUTO_UPDATE_POLL_INTERVAL_MS`, `AUTO_UPDATE_INSTALL_DEPS`
- **Logging**: `LOG_LEVEL`, `LOG_PRETTY`, `LOG_CHANNEL_ID`
- Config object in `src/config.ts` is the single source of truth; it has no defaults beyond fallbacks in the parsing helpers

## Common Patterns

**Role-based Access** (cat upload moderation uses `canManageCatUploads()` instead — see above): Use `hasManagerRole(interaction, config.events.managerRoleIds)` or `config.quiplash.managerRoleIds`. If role list is empty, anyone can act. `hasManagerRole` always allows users whose ID is in `config.adminUserIds` (see `isAdmin()` in `src/permissions.ts`), regardless of role list.

**Timestamps**: Store milliseconds since epoch in DB (JavaScript native). Format for Discord with `discordTimestamp(ms, "f" | "R")` — "f" for absolute, "R" for relative ("in 2 hours").

**DB Queries**: Use bun:sqlite's typed query builder:

```typescript
db.query<EventRow, [number]>("SELECT * FROM events WHERE id = ?").get(eventId);
db.query<RsvpRow, [number]>("SELECT * FROM rsvps WHERE eventId = ?").all(
	eventId,
);
```

**Ephemeral Replies**: Use `MessageFlags.Ephemeral` for command errors/confirmations only visible to the user.

## Database Schema

- **events**: id, guildId, channelId, messageId, threadId, name, description, startTime, creatorId, createdAt, cancelled
- **rsvps**: eventId, userId, status (yes/maybe/no), arrival, departure, note, updatedAt
- **prompts**: id, guildId, category, text, addedBy, createdAt
- **prompt_usage**: promptId, usedAt (tracks when each prompt was drawn for cooldown logic)
- **quiplash_boards**: id, guildId, channelId, messageId, category (nullable — NULL means "all categories"), createdAt (tracks pinned `/quiplash latest` boards so they can be re-edited on every add/import/remove)
- **cat_uploads**: id, cat, name, uploaderId, uploaderName, fileId (files server), url (raw link), contentType, status (pending/approved/denied), reviewedBy ("auto" for trusted uploaders), reviewChannelId, reviewMessageId, createdAt
- **cat_uploaders**: userId, status (allowed/denied; no row = review), setBy, updatedAt

All timestamps are milliseconds since epoch. Foreign keys are not enforced (bun:sqlite doesn't enable them by default).

### MongoDB Collections (`src/mongo.ts`, `src/services/vcStore.ts`)

- **vc_sessions**: `guildId`, `userId`, `channelId`, `joinedAt`, `leftAt` (nullable) — tracks each voice channel join/leave/switch; reconciled on startup by `VcTrackerManager`
- **vc_activities**: `sessionId`, `guildId`, `userId`, `channelId`, `kind` (`stream` | `video` | `mute` | `deaf`), `startedAt`, `endedAt` (nullable) — tracks stream/camera/mute/deaf intervals within sessions; `/vc` (`stats`, `with`, `leaderboard`, `history`, `now`) derives pairwise co-presence, solo vs social time, and activity totals from these collections
