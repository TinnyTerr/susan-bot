import { EmbedBuilder } from "discord.js";
import { discordTimestamp } from "./formatting";
import type {
	DuoLeaderboardEntry,
	LeaderboardSort,
	LiveVcMember,
	PairwiseVcStats,
	SessionHistoryItem,
	UserLeaderboardEntry,
	UserVcStats,
} from "./services/vcTracker";

const COLOR_INFO = 0x5865f2;

export function formatDurationMs(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const days = Math.floor(totalSeconds / 86_400);
	const hours = Math.floor((totalSeconds % 86_400) / 3_600);
	const minutes = Math.floor((totalSeconds % 3_600) / 60);
	const seconds = totalSeconds % 60;

	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function windowLabel(days?: number | null): string {
	if (!days || days <= 0) return "All time";
	return days === 1 ? "Last 24 hours" : `Last ${days} days`;
}

export function buildUserStatsEmbed(
	stats: UserVcStats,
	displayName: string,
	days?: number | null,
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle(`VC Stats: ${displayName}`)
		.setFooter({ text: windowLabel(days) });

	if (stats.sessionCount === 0) {
		embed.setDescription("No voice activity recorded in this window.");
		return embed;
	}

	const avgMs = Math.round(stats.totalMs / stats.sessionCount);
	const unmutedMs = Math.max(0, stats.totalMs - stats.activities.mute.totalMs);

	const overviewLines = [
		`Total time: **${formatDurationMs(stats.totalMs)}** (${stats.sessionCount} session${stats.sessionCount === 1 ? "" : "s"})`,
		`With others: **${formatDurationMs(stats.socialMs)}** | Solo: **${formatDurationMs(stats.soloMs)}**`,
		`Longest: **${formatDurationMs(stats.longestSessionMs)}** | Avg: **${formatDurationMs(avgMs)}**`,
	];

	if (stats.currentChannelId && stats.currentJoinedAt) {
		overviewLines.push(
			`Currently in <#${stats.currentChannelId}> (since ${discordTimestamp(stats.currentJoinedAt, "R")})`,
		);
	}

	embed.setDescription(overviewLines.join("\n"));

	const activityLines = [
		`Streaming: **${formatDurationMs(stats.activities.stream.totalMs)}** (${stats.activities.stream.count}x)`,
		`Camera: **${formatDurationMs(stats.activities.video.totalMs)}** (${stats.activities.video.count}x)`,
		`Unmuted: **${formatDurationMs(unmutedMs)}** | Muted: **${formatDurationMs(stats.activities.mute.totalMs)}** | Deafened: **${formatDurationMs(stats.activities.deaf.totalMs)}**`,
	];
	embed.addFields({ name: "Activity", value: activityLines.join("\n") });

	if (stats.companions.length > 0) {
		const topCompanions = stats.companions
			.slice(0, 8)
			.map(
				(c, idx) =>
					`${idx + 1}. <@${c.userId}> — **${formatDurationMs(c.totalMs)}** (${c.stints}x)`,
			)
			.join("\n");
		embed.addFields({ name: "Most Time With", value: topCompanions });
	}

	if (stats.channels.length > 0) {
		const topChannels = stats.channels
			.slice(0, 5)
			.map(
				(ch) =>
					`<#${ch.channelId}> — **${formatDurationMs(ch.totalMs)}** (${ch.sessions}x)`,
			)
			.join("\n");
		embed.addFields({ name: "Top Channels", value: topChannels });
	}

	return embed;
}

export function buildPairwiseEmbed(
	stats: PairwiseVcStats,
	nameA: string,
	nameB: string,
	days?: number | null,
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle(`VC Time Together: ${nameA} & ${nameB}`)
		.setFooter({ text: windowLabel(days) });

	if (stats.sharedMs === 0) {
		embed.setDescription(
			`<@${stats.userA}> and <@${stats.userB}> have no overlapping voice time in this window.`,
		);
		return embed;
	}

	const lines = [
		`Shared time: **${formatDurationMs(stats.sharedMs)}** (${stats.stints} stint${stats.stints === 1 ? "" : "s"})`,
		`Longest stint: **${formatDurationMs(stats.longestStintMs)}**`,
	];
	if (stats.lastTogetherAt) {
		lines.push(
			`Last together: ${discordTimestamp(stats.lastTogetherAt, "R")} (${discordTimestamp(stats.lastTogetherAt, "f")})`,
		);
	}
	if (stats.userAStreamMs > 0 || stats.userBStreamMs > 0) {
		lines.push(
			`Streamed while together: <@${stats.userA}> **${formatDurationMs(stats.userAStreamMs)}** | <@${stats.userB}> **${formatDurationMs(stats.userBStreamMs)}**`,
		);
	}
	embed.setDescription(lines.join("\n"));

	if (stats.channels.length > 0) {
		const chLines = stats.channels
			.slice(0, 8)
			.map(
				(c) =>
					`<#${c.channelId}> — **${formatDurationMs(c.sharedMs)}** (${c.stints}x)`,
			)
			.join("\n");
		embed.addFields({ name: "By Channel", value: chLines });
	}

	return embed;
}

export function buildUserLeaderboardEmbed(
	entries: UserLeaderboardEntry[],
	sortBy: Exclude<LeaderboardSort, "duos">,
	days?: number | null,
): EmbedBuilder {
	const titles: Record<Exclude<LeaderboardSort, "duos">, string> = {
		time: "VC Leaderboard: Total Time",
		stream: "VC Leaderboard: Streaming",
		video: "VC Leaderboard: Camera",
		sessions: "VC Leaderboard: Sessions",
	};

	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle(titles[sortBy])
		.setFooter({ text: windowLabel(days) });

	if (entries.length === 0) {
		embed.setDescription("No matching voice activity in this window.");
		return embed;
	}

	const lines = entries.map((e, i) => {
		const detail =
			sortBy === "stream"
				? `**${formatDurationMs(e.streamMs)}** streaming`
				: sortBy === "video"
					? `**${formatDurationMs(e.videoMs)}** camera`
					: sortBy === "sessions"
						? `**${e.sessions}** session${e.sessions === 1 ? "" : "s"} (${formatDurationMs(e.totalMs)})`
						: `**${formatDurationMs(e.totalMs)}** (${e.sessions}x)`;
		return `${i + 1}. <@${e.userId}> — ${detail}`;
	});
	embed.setDescription(lines.join("\n"));
	return embed;
}

export function buildDuoLeaderboardEmbed(
	entries: DuoLeaderboardEntry[],
	days?: number | null,
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle("VC Leaderboard: Top Duos")
		.setFooter({ text: windowLabel(days) });

	if (entries.length === 0) {
		embed.setDescription("No shared voice sessions recorded in this window.");
		return embed;
	}

	const lines = entries.map(
		(e, i) =>
			`${i + 1}. <@${e.userA}> & <@${e.userB}> — **${formatDurationMs(e.sharedMs)}** (${e.stints}x)`,
	);
	embed.setDescription(lines.join("\n"));
	return embed;
}

export function buildHistoryEmbed(
	userId: string,
	displayName: string,
	items: SessionHistoryItem[],
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle(`Recent VC Sessions: ${displayName}`);

	if (items.length === 0) {
		embed.setDescription(`<@${userId}> has no recorded VC sessions yet.`);
		return embed;
	}

	const lines = items.map((item) => {
		const status = item.leftAt
			? `${discordTimestamp(item.joinedAt, "f")} (${formatDurationMs(item.durationMs)})`
			: `since ${discordTimestamp(item.joinedAt, "R")} (live, ${formatDurationMs(item.durationMs)})`;
		const extras: string[] = [];
		if (item.streamMs > 0)
			extras.push(`stream ${formatDurationMs(item.streamMs)}`);
		if (item.videoMs > 0) extras.push(`cam ${formatDurationMs(item.videoMs)}`);
		const suffix = extras.length > 0 ? ` [${extras.join(", ")}]` : "";
		return `<#${item.channelId}> — ${status}${suffix}`;
	});

	embed.setDescription(lines.join("\n"));
	return embed;
}

export function buildLiveVcEmbed(
	members: LiveVcMember[],
	now = Date.now(),
): EmbedBuilder {
	const embed = new EmbedBuilder()
		.setColor(COLOR_INFO)
		.setTitle("Currently in Voice");

	if (members.length === 0) {
		embed.setDescription("Nobody is currently in a voice channel.");
		return embed;
	}

	const byChannel = new Map<string, LiveVcMember[]>();
	for (const m of members) {
		const list = byChannel.get(m.channelId);
		if (list) list.push(m);
		else byChannel.set(m.channelId, [m]);
	}

	for (const [channelId, list] of byChannel) {
		const value = list
			.map((m) => {
				const tags =
					m.activities.length > 0 ? ` [${m.activities.join(", ")}]` : "";
				return `<@${m.userId}> — ${formatDurationMs(now - m.joinedAt)} (since ${discordTimestamp(m.joinedAt, "R")})${tags}`;
			})
			.join("\n");
		embed.addFields({ name: `<#${channelId}>`, value });
	}

	return embed;
}
