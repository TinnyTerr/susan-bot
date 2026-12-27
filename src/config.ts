export function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`Missing required environment variable: ${name}`);
	return value;
}

export function optional(name: string, fallback: string): string {
	const value = process.env[name];
	return value === undefined || value === "" ? fallback : value;
}

export function roleList(name: string): string[] {
	const raw = process.env[name];
	if (!raw) return [];
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

export function bool(name: string, fallback: boolean): boolean {
	const raw = process.env[name];
	if (raw === undefined) return fallback;
	return raw.toLowerCase() === "true";
}

export function int(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) ? n : fallback;
}

export function float(name: string, fallback: number): number {
	const raw = process.env[name];
	if (!raw) return fallback;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) ? n : fallback;
}

export const config = {
	discordToken: required("DISCORD_TOKEN"),
	clientId: required("CLIENT_ID"),
	guildId: optional("GUILD_ID", ""),

	databasePath: optional("DATABASE_PATH", "./data/bot.sqlite"),

	// Comma-separated Discord user IDs that bypass every manager-role check
	// (events, quiplash, git update) regardless of their roles.
	adminUserIds: roleList("ADMIN_USER_IDS"),

	events: {
		defaultChannelId: optional("DEFAULT_EVENT_CHANNEL_ID", ""),
		timezone: optional("TIMEZONE", "UTC"),
		locale: optional("LOCALE", "en-US"),
		listMax: int("EVENT_LIST_MAX", 10),
		managerRoleIds: roleList("EVENT_MANAGER_ROLE_IDS"),
		// Emoji are opt-in: leave unset for plain text buttons and headers.
		rsvpEmoji: {
			yes: optional("RSVP_EMOJI_YES", ""),
			maybe: optional("RSVP_EMOJI_MAYBE", ""),
			no: optional("RSVP_EMOJI_NO", ""),
		},
		cleanupHours: int("EVENT_CLEANUP_HOURS", 24),
		cleanupPollIntervalMs: int("EVENT_CLEANUP_POLL_INTERVAL_MS", 60_000),
		advancedRsvpEnabled: bool("EVENT_ADVANCED_RSVP_ENABLED", true),
		// Minutes of inactivity before Discord auto-archives an event's thread.
		// Must be one of 60, 1440, 4320, 10080.
		threadAutoArchiveMinutes: int("EVENT_THREAD_AUTO_ARCHIVE_MINUTES", 10080),
	},

	cats: {
		// Directory containing one subfolder per cat (e.g. media/cats/susan/).
		mediaDir: optional("CAT_MEDIA_DIR", "./media/cats"),
		// Cat used when /cat is run without a name. Set blank to draw from all cats.
		defaultName: optional("CAT_DEFAULT_NAME", "susan"),
		// Discord's upload limit for bots in non-boosted servers is 10 MB.
		maxUploadBytes: int("CAT_MAX_UPLOAD_BYTES", 10 * 1024 * 1024),
	},

	quiplash: {
		defaultCategory: optional("QUIPLASH_DEFAULT_CATEGORY", "general"),
		randomDefaultCount: int("QUIPLASH_RANDOM_DEFAULT_COUNT", 10),
		randomMaxCount: int("QUIPLASH_RANDOM_MAX_COUNT", 50),
		latestDefaultCount: int("QUIPLASH_LATEST_DEFAULT_COUNT", 10),
		managerRoleIds: roleList("QUIPLASH_MANAGER_ROLE_IDS"),
		avoidRepeats: bool("QUIPLASH_AVOID_REPEATS", true),
		cooldownHours: int("QUIPLASH_COOLDOWN_HOURS", 24),
	},

	media: {
		// Required for /movie (free key from themoviedb.org). AniList and Deezer
		// need no key.
		tmdbApiKey: optional("TMDB_API_KEY", ""),
	},

	music: {
		// yt-dlp does all the actual fetching/streaming. Path or name on PATH.
		ytdlpPath: optional("YTDLP_PATH", "yt-dlp"),
		// Netscape cookies.txt for YouTube (age-gated / "confirm you're not a bot").
		ytdlpCookiesFile: optional("YTDLP_COOKIES_FILE", ""),
		// Optional: without these Spotify links fall back to scraping the embed page.
		spotifyClientId: optional("SPOTIFY_CLIENT_ID", ""),
		spotifyClientSecret: optional("SPOTIFY_CLIENT_SECRET", ""),
		// Optional: without these Apple links fall back to the public iTunes
		// lookup API (songs/albums) and page scraping (playlists).
		appleTeamId: optional("APPLE_MUSIC_TEAM_ID", ""),
		appleKeyId: optional("APPLE_MUSIC_KEY_ID", ""),
		applePrivateKeyPath: optional("APPLE_MUSIC_PRIVATE_KEY_PATH", ""),
		maxQueue: int("MUSIC_MAX_QUEUE", 500),
		maxPlaylistImport: int("MUSIC_MAX_PLAYLIST_IMPORT", 100),
		// Leave the voice channel after this long with nothing playing. 0 = never.
		idleLeaveSeconds: int("MUSIC_IDLE_LEAVE_SECONDS", 120),
	},

	sharding: {
		// Number of shard processes the manager (src/index.ts) spawns and
		// supervises. 1 is correct for almost every deployment (Discord only
		// requires more once a bot is in ~2500+ guilds) — this exists so the
		// supervisor architecture doesn't special-case the single-shard case.
		count: int("SHARD_COUNT", 1),
	},

	update: {
		// Comma-separated role IDs allowed to run /git update. Empty = anyone.
		managerRoleIds: roleList("UPDATE_MANAGER_ROLE_IDS"),
		// If "true", the bot periodically checks origin for new commits and
		// automatically pulls + restarts itself when it finds any.
		autoCheckEnabled: bool("AUTO_UPDATE_ENABLED", false),
		pollIntervalMs: int("AUTO_UPDATE_POLL_INTERVAL_MS", 5 * 60_000),
		// Run "bun install" after pulling, in case dependencies changed.
		autoInstall: bool("AUTO_UPDATE_INSTALL_DEPS", true),
	},

	logging: {
		// pino level: trace, debug, info, warn, error, fatal, or silent.
		level: optional("LOG_LEVEL", "info"),
		// Human-readable console output via pino-pretty. Set "false" for raw JSON
		// logs (e.g. when piping into a log aggregator).
		pretty: bool("LOG_PRETTY", true),
		// Channel git pulls/updates and errors are additionally posted to.
		// Leave blank to only log to the console.
		discordChannelId: optional("LOG_CHANNEL_ID", ""),
	},

	// Cat upload site (`bun run web`). Uploaders log in with Discord; files are
	// stored on the files server under one account (CAT_FILES_API_KEY).
	web: {
		port: int("WEB_PORT", 3080),
		host: optional("WEB_HOST", "127.0.0.1"),
		// Public base URL of this site; the Discord redirect is <publicUrl>/callback.
		publicUrl: optional("WEB_PUBLIC_URL", "http://localhost:3080").replace(
			/\/+$/,
			"",
		),
		// OAuth2 secret of the bot's own Discord application (CLIENT_ID is the client id).
		discordClientSecret: optional("DISCORD_CLIENT_SECRET", ""),
		sessionHours: int("WEB_SESSION_HOURS", 24 * 7),
		filesBase: optional(
			"CAT_FILES_BASE",
			"https://files.tinnyterr.com",
		).replace(/\/+$/, ""),
		filesApiKey: optional("CAT_FILES_API_KEY", ""),
		// Optional folder on the files server to upload into.
		filesDirectoryId: int("CAT_FILES_DIRECTORY_ID", 0),
		// Where uploads needing review are posted with approve/deny buttons.
		reviewChannelId: optional("CAT_REVIEW_CHANNEL_ID", ""),
		// Who can review uploads and allow/deny uploaders. Blank = ADMIN_USER_IDS only.
		managerRoleIds: roleList("CAT_MANAGER_ROLE_IDS"),
		// Cap on one user's uploads waiting for review.
		maxPendingPerUser: int("CAT_MAX_PENDING_PER_USER", 20),
	},

	video: {
		ffmpegPath: optional("FFMPEG_PATH", "ffmpeg"),
		ffprobePath: optional("FFPROBE_PATH", "ffprobe"),
		maxMessages: int("VIDEO_MAX_MESSAGES", 200),
		defaultSecondsPerWord: float("VIDEO_SECONDS_PER_WORD", 1),
		minSlideSeconds: float("VIDEO_MIN_SLIDE_SECONDS", 2),
		maxUploadBytes: int("VIDEO_MAX_UPLOAD_BYTES", 10 * 1024 * 1024),
	},

	vc: {
		trackBots: bool("VC_TRACK_BOTS", false),
		leaderboardLimit: int("VC_LEADERBOARD_LIMIT", 10),
	},

	mongo: {
		uri: optional("MONGODB_URI", "mongodb://100.100.1.3:27017"),
		dbName: optional("MONGODB_DB", "susan_bot"),
	},
};

export type Config = typeof config;
