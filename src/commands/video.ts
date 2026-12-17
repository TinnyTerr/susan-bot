import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AttachmentBuilder,
	ChannelType,
	type ChatInputCommandInteraction,
	MessageFlags,
	PermissionFlagsBits,
	SlashCommandBuilder,
	type TextBasedChannel,
} from "discord.js";
import { uploadToFiles } from "../catUploads";
import { config } from "../config";
import { logger } from "../logger";
import {
	buildConversationArchive,
	formatTimelineClock,
} from "../services/video/archive";
import { buildConversationVideo } from "../services/video/ffmpeg";
import {
	captureMessages,
	fetchChannelMessageRange,
	looksLikeMissingContentIntent,
	orderMessageRefs,
	parseMessageRef,
	sanitizeSlug,
	VideoRangeError,
} from "../services/video/messages";
import { isFfmpegAvailable } from "../services/video/probe";
import { defineCommand } from "../utils/defineCommand";

export type VideoCommandMode = "video" | "archive" | "both";

const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;

export const data = new SlashCommandBuilder()
	.setName("video")
	.setDescription(
		"Turn a range of messages between two message IDs into a Discord-style video or archive",
	)
	.setContexts(0)
	.addStringOption((o) =>
		o
			.setName("first_message")
			.setDescription("First message ID or Discord message link")
			.setRequired(true),
	)
	.addStringOption((o) =>
		o
			.setName("second_message")
			.setDescription("Second message ID or Discord message link")
			.setRequired(true),
	)
	.addStringOption((o) =>
		o
			.setName("mode")
			.setDescription(
				"Output format: MP4 video (default), ZIP archive, or both",
			)
			.setRequired(false)
			.addChoices(
				{ name: "video (MP4)", value: "video" },
				{ name: "archive (ZIP)", value: "archive" },
				{ name: "both (MP4 + ZIP)", value: "both" },
			),
	)
	.addNumberOption((o) =>
		o
			.setName("seconds_per_word")
			.setDescription(
				`How many seconds per word each message stays up (default: ${config.video.defaultSecondsPerWord})`,
			)
			.setRequired(false)
			.setMinValue(0.2)
			.setMaxValue(10),
	)
	.addChannelOption((o) =>
		o
			.setName("channel")
			.setDescription(
				"Channel containing the messages (defaults to this channel or the message link)",
			)
			.setRequired(false)
			.addChannelTypes(
				ChannelType.GuildText,
				ChannelType.GuildAnnouncement,
				ChannelType.PublicThread,
				ChannelType.PrivateThread,
				ChannelType.AnnouncementThread,
				ChannelType.GuildVoice,
			),
	);

function formatSizeMb(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function execute(interaction: ChatInputCommandInteraction) {
	const rawFirst = interaction.options.getString("first_message", true);
	const rawSecond = interaction.options.getString("second_message", true);
	const requestedMode =
		(interaction.options.getString("mode") as VideoCommandMode | null) ??
		"video";
	const secondsPerWord =
		interaction.options.getNumber("seconds_per_word") ??
		config.video.defaultSecondsPerWord;
	const explicitChannel = interaction.options.getChannel("channel");

	const firstRef = parseMessageRef(rawFirst);
	const secondRef = parseMessageRef(rawSecond);
	if (!firstRef || !secondRef) {
		await interaction.reply({
			content:
				"Invalid message ID or link. Pass two Discord message IDs (17–20 digits) or message links (`https://discord.com/channels/...`).",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	let ordered: ReturnType<typeof orderMessageRefs>;
	try {
		ordered = orderMessageRefs(firstRef, secondRef);
	} catch (err) {
		await interaction.reply({
			content: (err as Error).message,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (
		(firstRef.guildId && firstRef.guildId !== interaction.guildId) ||
		(secondRef.guildId && secondRef.guildId !== interaction.guildId)
	) {
		await interaction.reply({
			content: "Those message links belong to a different server.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (
		explicitChannel &&
		ordered.channelId &&
		explicitChannel.id !== ordered.channelId
	) {
		await interaction.reply({
			content:
				"The `channel` option doesn't match the channel in your message link.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const targetChannelId =
		explicitChannel?.id ?? ordered.channelId ?? interaction.channelId;
	const fetchedChannel =
		targetChannelId === interaction.channel?.id
			? interaction.channel
			: await interaction.client.channels
					.fetch(targetChannelId)
					.catch(() => null);

	if (
		!fetchedChannel?.isTextBased() ||
		!("messages" in fetchedChannel) ||
		("guildId" in fetchedChannel &&
			fetchedChannel.guildId !== interaction.guildId)
	) {
		await interaction.reply({
			content: "Couldn't access that text channel.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	// Ensure the invoking user actually has permission to read the target channel.
	if ("permissionsFor" in fetchedChannel) {
		const member =
			interaction.guild?.members.cache.get(interaction.user.id) ??
			(await interaction.guild?.members
				.fetch(interaction.user.id)
				.catch(() => null));
		const perms = member ? fetchedChannel.permissionsFor(member) : null;
		if (
			!perms?.has(PermissionFlagsBits.ViewChannel) ||
			!perms.has(PermissionFlagsBits.ReadMessageHistory)
		) {
			await interaction.reply({
				content:
					"You don't have permission to view message history in that channel.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
	}

	if (activeRenders >= MAX_CONCURRENT_RENDERS) {
		await interaction.reply({
			content:
				"Too many videos are rendering right now — wait a moment and try again.",
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	const ffmpegOk = isFfmpegAvailable();
	let effectiveMode: VideoCommandMode = requestedMode;
	let ffmpegFallbackNotice = "";
	if ((requestedMode === "video" || requestedMode === "both") && !ffmpegOk) {
		effectiveMode = "archive";
		ffmpegFallbackNotice =
			"\n(Note: `ffmpeg` isn't installed on this host, so I built a named and timed ZIP archive instead.)";
	}

	activeRenders++;
	let workDir: string | null = null;

	try {
		await interaction.deferReply();
		workDir = await mkdtemp(join(tmpdir(), "susan-video-"));

		const rawMessages = await fetchChannelMessageRange(
			fetchedChannel as TextBasedChannel,
			ordered.start.messageId,
			ordered.end.messageId,
			config.video.maxMessages,
		);

		if (looksLikeMissingContentIntent(rawMessages)) {
			await interaction.editReply({
				content:
					"Discord returned empty message contents for every message in that range. Enable **Message Content Intent** under **Bot -> Privileged Gateway Intents** in the Discord Developer Portal so I can read message text and attachments.",
				allowedMentions: { parse: [] },
			});
			return;
		}

		await interaction.editReply({
			content: `Capturing ${rawMessages.length} message${rawMessages.length === 1 ? "" : "s"} and downloading media...`,
			allowedMentions: { parse: [] },
		});

		const captured = await captureMessages(rawMessages, {
			secondsPerWord,
			minSlideSeconds: config.video.minSlideSeconds,
			workDir,
		});

		const totalDurationSec = captured[captured.length - 1]?.endOffsetSec ?? 0;
		const chanSlug = sanitizeSlug(
			captured[0]?.channelName ?? targetChannelId,
			20,
		);
		const baseFilename = `${chanSlug}_${ordered.start.messageId.slice(-6)}-${ordered.end.messageId.slice(-6)}`;

		const attachments: AttachmentBuilder[] = [];
		const extraLines: string[] = [];

		if (effectiveMode === "video" || effectiveMode === "both") {
			let lastProgressUpdate = 0;
			const builtVideo = await buildConversationVideo(captured, {
				workDir,
				minSlideSeconds: config.video.minSlideSeconds,
				maxBytes: config.video.maxUploadBytes,
				onProgress: (done, total) => {
					const now = Date.now();
					if (now - lastProgressUpdate > 3500 && done < total) {
						lastProgressUpdate = now;
						void interaction
							.editReply({
								content: `Rendering video (${done}/${total} slides)...`,
								allowedMentions: { parse: [] },
							})
							.catch(() => {});
					}
				},
			});

			const videoName = `${baseFilename}.mp4`;
			if (builtVideo.sizeBytes <= config.video.maxUploadBytes) {
				attachments.push(
					new AttachmentBuilder(builtVideo.videoPath, { name: videoName }),
				);
			} else if (config.web.filesApiKey) {
				const bytes = new Uint8Array(await readFile(builtVideo.videoPath));
				const stored = await uploadToFiles(bytes, videoName, "video/mp4");
				extraLines.push(
					`Video (${formatSizeMb(builtVideo.sizeBytes)}): ${stored.rawUrl}`,
				);
			} else {
				extraLines.push(
					`Video was ${formatSizeMb(builtVideo.sizeBytes)}, which is over Discord's ${formatSizeMb(config.video.maxUploadBytes)} upload limit (pick a shorter range or set \`CAT_FILES_API_KEY\`).`,
				);
				// Automatically attach the archive when the video alone can't be uploaded
				if (effectiveMode === "video") {
					effectiveMode = "both";
				}
			}
		}

		if (effectiveMode === "archive" || effectiveMode === "both") {
			const builtArchive = await buildConversationArchive(captured, {
				workDir,
				secondsPerWord,
			});
			const archiveName = `${baseFilename}_archive.zip`;
			if (builtArchive.sizeBytes <= config.video.maxUploadBytes) {
				attachments.push(
					new AttachmentBuilder(builtArchive.archivePath, {
						name: archiveName,
					}),
				);
			} else if (config.web.filesApiKey) {
				const bytes = new Uint8Array(await readFile(builtArchive.archivePath));
				const stored = await uploadToFiles(
					bytes,
					archiveName,
					"application/zip",
				);
				extraLines.push(
					`Archive (${formatSizeMb(builtArchive.sizeBytes)}): ${stored.rawUrl}`,
				);
			} else {
				extraLines.push(
					`Archive was ${formatSizeMb(builtArchive.sizeBytes)}, which is over Discord's ${formatSizeMb(config.video.maxUploadBytes)} upload limit.`,
				);
			}
		}

		const totalMedia = captured.reduce((sum, m) => sum + m.media.length, 0);
		const summary = [
			`<#${targetChannelId}>: ${captured.length} message${captured.length === 1 ? "" : "s"}, ${totalMedia} media item${totalMedia === 1 ? "" : "s"}, ${formatTimelineClock(totalDurationSec)} (${secondsPerWord}s/word).${ffmpegFallbackNotice}`,
			...extraLines,
		].join("\n");

		await interaction.editReply({
			content: summary,
			files: attachments,
			allowedMentions: { parse: [] },
		});
	} catch (err) {
		if (err instanceof VideoRangeError) {
			await interaction.editReply({
				content: err.message,
				allowedMentions: { parse: [] },
			});
			return;
		}
		logger.error({ err }, "/video failed");
		await interaction.editReply({
			content: `Couldn't build that: ${(err as Error).message}`,
			allowedMentions: { parse: [] },
		});
	} finally {
		activeRenders--;
		if (workDir) {
			await rm(workDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export default defineCommand({ data, execute });
