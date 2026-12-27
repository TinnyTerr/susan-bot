import {
	type ChatInputCommandInteraction,
	MessageFlags,
	SlashCommandBuilder,
} from "discord.js";
import { config } from "../config";
import {
	getDuoLeaderboard,
	getLiveVcStatus,
	getPairwiseStats,
	getUserLeaderboard,
	getUserSessionHistory,
	getUserVcStats,
	type LeaderboardSort,
} from "../services/vcTracker";
import { defineCommand } from "../utils/defineCommand";
import {
	buildDuoLeaderboardEmbed,
	buildHistoryEmbed,
	buildLiveVcEmbed,
	buildPairwiseEmbed,
	buildUserLeaderboardEmbed,
	buildUserStatsEmbed,
} from "../vcView";

export const data = new SlashCommandBuilder()
	.setName("vc")
	.setDescription("Voice channel activity stats and time-together tracker")
	.addSubcommand((sub) =>
		sub
			.setName("stats")
			.setDescription("Show VC stats and top companions for a user")
			.addUserOption((o) =>
				o
					.setName("user")
					.setDescription("User to inspect (defaults to you)")
					.setRequired(false),
			)
			.addIntegerOption((o) =>
				o
					.setName("days")
					.setDescription("Limit to the last N days (omit for all time)")
					.setMinValue(1)
					.setMaxValue(3650)
					.setRequired(false),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("with")
			.setDescription("Check how much time two users spent in VC together")
			.addUserOption((o) =>
				o.setName("user").setDescription("First user").setRequired(true),
			)
			.addUserOption((o) =>
				o
					.setName("user2")
					.setDescription("Second user (defaults to you)")
					.setRequired(false),
			)
			.addIntegerOption((o) =>
				o
					.setName("days")
					.setDescription("Limit to the last N days (omit for all time)")
					.setMinValue(1)
					.setMaxValue(3650)
					.setRequired(false),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("leaderboard")
			.setDescription(
				"Show VC leaderboards for time, duos, streaming, or camera",
			)
			.addStringOption((o) =>
				o
					.setName("by")
					.setDescription("Metric to rank by")
					.addChoices(
						{ name: "Total time", value: "time" },
						{ name: "Top duos", value: "duos" },
						{ name: "Streaming time", value: "stream" },
						{ name: "Camera time", value: "video" },
						{ name: "Session count", value: "sessions" },
					)
					.setRequired(false),
			)
			.addIntegerOption((o) =>
				o
					.setName("days")
					.setDescription("Limit to the last N days (omit for all time)")
					.setMinValue(1)
					.setMaxValue(3650)
					.setRequired(false),
			)
			.addIntegerOption((o) =>
				o
					.setName("limit")
					.setDescription("Number of entries to show")
					.setMinValue(1)
					.setMaxValue(25)
					.setRequired(false),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("history")
			.setDescription("Show recent VC sessions for a user")
			.addUserOption((o) =>
				o
					.setName("user")
					.setDescription("User to inspect (defaults to you)")
					.setRequired(false),
			)
			.addIntegerOption((o) =>
				o
					.setName("limit")
					.setDescription("Number of sessions to show")
					.setMinValue(1)
					.setMaxValue(25)
					.setRequired(false),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("now")
			.setDescription("Show who is currently in voice channels"),
	);

export async function execute(
	interaction: ChatInputCommandInteraction,
): Promise<void> {
	const guildId = interaction.guildId;
	if (!guildId) {
		await interaction.reply({
			content: "This command can only be used in a server.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const sub = interaction.options.getSubcommand();
	const now = Date.now();

	if (sub === "stats") {
		const target = interaction.options.getUser("user") ?? interaction.user;
		const days = interaction.options.getInteger("days");
		const sinceMs = days ? now - days * 86_400_000 : undefined;
		await interaction.deferReply();
		const stats = await getUserVcStats(guildId, target.id, { sinceMs, now });
		const embed = buildUserStatsEmbed(stats, target.username, days);
		await interaction.editReply({
			embeds: [embed],
			allowedMentions: { parse: [] },
		});
		return;
	}

	if (sub === "with") {
		const user1 = interaction.options.getUser("user", true);
		const user2 = interaction.options.getUser("user2") ?? interaction.user;
		if (user1.id === user2.id) {
			await interaction.reply({
				content: "Pick two different users to compare.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		const days = interaction.options.getInteger("days");
		const sinceMs = days ? now - days * 86_400_000 : undefined;
		await interaction.deferReply();
		const stats = await getPairwiseStats(guildId, user1.id, user2.id, {
			sinceMs,
			now,
		});
		const embed = buildPairwiseEmbed(
			stats,
			user1.username,
			user2.username,
			days,
		);
		await interaction.editReply({
			embeds: [embed],
			allowedMentions: { parse: [] },
		});
		return;
	}

	if (sub === "leaderboard") {
		const by =
			(interaction.options.getString("by") as LeaderboardSort | null) ?? "time";
		const days = interaction.options.getInteger("days");
		const limit =
			interaction.options.getInteger("limit") ?? config.vc.leaderboardLimit;
		const sinceMs = days ? now - days * 86_400_000 : undefined;
		await interaction.deferReply();

		if (by === "duos") {
			const entries = await getDuoLeaderboard(guildId, limit, { sinceMs, now });
			const embed = buildDuoLeaderboardEmbed(entries, days);
			await interaction.editReply({
				embeds: [embed],
				allowedMentions: { parse: [] },
			});
			return;
		}

		const entries = await getUserLeaderboard(guildId, by, limit, {
			sinceMs,
			now,
		});
		const embed = buildUserLeaderboardEmbed(entries, by, days);
		await interaction.editReply({
			embeds: [embed],
			allowedMentions: { parse: [] },
		});
		return;
	}

	if (sub === "history") {
		const target = interaction.options.getUser("user") ?? interaction.user;
		const limit = interaction.options.getInteger("limit") ?? 10;
		await interaction.deferReply();
		const items = await getUserSessionHistory(guildId, target.id, limit, now);
		const embed = buildHistoryEmbed(target.id, target.username, items);
		await interaction.editReply({
			embeds: [embed],
			allowedMentions: { parse: [] },
		});
		return;
	}

	if (sub === "now") {
		await interaction.deferReply();
		const members = await getLiveVcStatus(guildId);
		const embed = buildLiveVcEmbed(members, now);
		await interaction.editReply({
			embeds: [embed],
			allowedMentions: { parse: [] },
		});
	}
}

export default defineCommand({ data, execute });
