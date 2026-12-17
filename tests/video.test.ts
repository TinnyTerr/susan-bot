import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { Collection } from "discord.js";
import { config } from "../src/config";
import {
	buildArchiveManifest,
	buildConversationArchive,
	buildTranscriptText,
	formatTimelineClock,
} from "../src/services/video/archive";
import { buildConversationVideo } from "../src/services/video/ffmpeg";
import {
	buildArchiveMediaFilename,
	classifyAttachment,
	computeSlidePlanDurations,
	countWordsForTiming,
	decodeWaveform,
	fetchChannelMessageRange,
	looksLikeMissingContentIntent,
	orderMessageRefs,
	parseMessageRef,
	tokenizeDiscordContent,
	VideoRangeError,
} from "../src/services/video/messages";
import { isFfmpegAvailable, probeMediaFile } from "../src/services/video/probe";
import {
	renderDiscordSlide,
	SLIDE_HEIGHT,
	SLIDE_WIDTH,
} from "../src/services/video/renderSlide";
import type { CapturedMessage } from "../src/services/video/types";

function makeSampleMessage(
	overrides: Partial<CapturedMessage> = {},
): CapturedMessage {
	const raw =
		overrides.rawContent ?? "hello <@123456789012345678> check `bun test` out";
	const { tokens, cleanContent } = tokenizeDiscordContent(raw, {
		resolveUser: () => "Alice",
	});
	return {
		id: "100000000000000001",
		index: 1,
		channelId: "200000000000000001",
		channelName: "general",
		guildId: "300000000000000001",
		authorId: "400000000000000001",
		authorName: "Tinny",
		authorHandle: "tinny",
		authorColor: "#57f287",
		authorAvatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
		isBot: false,
		createdTimestamp: Date.UTC(2026, 11, 17, 13, 28, 39),
		formattedTime: "Dec 17, 2026, 1:28 PM",
		isoTime: "2026-12-17T13:28:39.000Z",
		rawContent: raw,
		cleanContent,
		tokens,
		wordCount: 6,
		readingDurationSec: 6,
		totalDurationSec: 6,
		startOffsetSec: 0,
		endOffsetSec: 6,
		replyTo: null,
		embeds: [],
		media: [],
		...overrides,
	};
}

describe("parseMessageRef & orderMessageRefs", () => {
	test("parses raw snowflake IDs and Discord message links", () => {
		expect(parseMessageRef("  1234567890123456789 ")).toEqual({
			messageId: "1234567890123456789",
		});

		expect(
			parseMessageRef(
				"https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
			),
		).toEqual({
			guildId: "111111111111111111",
			channelId: "222222222222222222",
			messageId: "333333333333333333",
		});

		expect(
			parseMessageRef(
				"https://canary.discord.com/channels/@me/222222222222222222/333333333333333333/",
			),
		).toEqual({
			guildId: undefined,
			channelId: "222222222222222222",
			messageId: "333333333333333333",
		});

		expect(parseMessageRef("not-an-id")).toBeNull();
		expect(parseMessageRef("12345")).toBeNull();
	});

	test("swaps reversed IDs into chronological order and rejects cross-channel links", () => {
		const newer = parseMessageRef("200000000000000009");
		const older = parseMessageRef("200000000000000001");
		if (!newer || !older) throw new Error("Expected parsed message refs");
		const ordered = orderMessageRefs(newer, older);
		expect(ordered.start.messageId).toBe("200000000000000001");
		expect(ordered.end.messageId).toBe("200000000000000009");

		const linkA = parseMessageRef(
			"https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
		);
		const linkB = parseMessageRef(
			"https://discord.com/channels/111111111111111111/999999999999999999/444444444444444444",
		);
		if (!linkA || !linkB) throw new Error("Expected parsed links");
		expect(() => orderMessageRefs(linkA, linkB)).toThrow(VideoRangeError);
	});
});

describe("tokenizeDiscordContent & timing", () => {
	test("resolves mentions, channels, roles, custom emojis, and inline code", () => {
		const { tokens, cleanContent } = tokenizeDiscordContent(
			"hi <@123456789012345678> in <#222222222222222222> with <:susan:333333333333333333> and `git status`",
			{
				resolveUser: () => "Susan",
				resolveChannel: () => "cats",
			},
		);
		expect(cleanContent).toBe("hi @Susan in #cats with :susan: and git status");
		expect(
			tokens.some((t) => t.type === "mention" && t.text === "@Susan"),
		).toBe(true);
		expect(tokens.some((t) => t.type === "emoji" && t.name === "susan")).toBe(
			true,
		);
		expect(
			tokens.some(
				(t) => t.type === "text" && t.code && t.text === "git status",
			),
		).toBe(true);
	});

	test("counts words at 1s/word and honors voice/video durations", () => {
		const words = countWordsForTiming(
			"one two three four https://tenor.com/view/cat-123",
			[{ fields: [], title: "five six" }],
			new Set(["https://tenor.com/view/cat-123"]),
		);
		expect(words).toBe(6);

		// Voice message longer than reading duration stretches the slide
		const voicePlan = computeSlidePlanDurations(
			3,
			[
				{
					kind: "voice",
					url: "https://cdn.discordapp.com/voice.ogg",
					originalName: "voice-message.ogg",
					archiveName: "001_voice.ogg",
					localPath: "/tmp/fake.ogg",
					durationSec: 9.5,
				},
			],
			2,
		);
		expect(voicePlan.totalDurationSec).toBe(9.5);

		// Short looping GIF on an 8-word message stays up for the full 8s reading time
		const gifPlan = computeSlidePlanDurations(
			8,
			[
				{
					kind: "gif",
					url: "https://cdn.discordapp.com/anim.gif",
					originalName: "anim.gif",
					archiveName: "001_anim.gif",
					localPath: "/tmp/fake.gif",
					durationSec: 1.4,
				},
			],
			2,
		);
		expect(gifPlan.totalDurationSec).toBe(8);
	});

	test("classifies attachments and builds named+timed archive filenames", () => {
		const waveformBase64 = Buffer.from([0, 64, 128, 255]).toString("base64");
		const decoded = decodeWaveform(waveformBase64, 8);
		expect(decoded).toHaveLength(8);
		expect(decoded?.[decoded?.length - 1]).toBeCloseTo(1, 2);

		const classified = classifyAttachment(
			{
				url: "https://cdn.discordapp.com/attachments/1/2/voice-message.ogg",
				name: "voice-message.ogg",
				contentType: "audio/ogg",
				size: 12000,
				width: null,
				height: null,
				duration: 7.4,
				waveform: waveformBase64,
			},
			true,
		);
		expect(classified.kind).toBe("voice");
		expect(classified.durationSec).toBe(7.4);

		const archiveName = buildArchiveMediaFilename({
			messageIndex: 3,
			mediaIndex: 1,
			timestampMs: Date.UTC(2026, 11, 17, 13, 28, 39),
			authorName: "Alice Smith",
			kind: "voice",
			originalName: "voice-message.ogg",
			durationSec: 7.4,
		});
		expect(archiveName).toBe(
			"003_2026-12-17_13-28-39_alice-smith_voice-1_7.4s_voice-message.ogg",
		);
	});
});

describe("fetchChannelMessageRange", () => {
	test("paginates chronologically between start and end IDs and enforces cap", async () => {
		const fakeMsgs = [
			"100000000000000001",
			"100000000000000002",
			"100000000000000003",
			"100000000000000004",
			"100000000000000005",
		].map((id, i) => ({
			id,
			content: `msg ${i + 1}`,
			author: { bot: false },
			attachments: new Map(),
			embeds: [],
			stickers: new Map(),
		}));

		const byId = new Map(fakeMsgs.map((m) => [m.id, m]));
		const fakeChannel = {
			id: "900000000000000001",
			messages: {
				fetch: async (arg: string | { after: string; limit: number }) => {
					if (typeof arg === "string") {
						const found = byId.get(arg);
						if (!found) throw new Error("Unknown Message");
						return found;
					}
					const afterBig = BigInt(arg.after);
					const slice = fakeMsgs
						.filter((m) => BigInt(m.id) > afterBig)
						.slice(0, arg.limit)
						.reverse(); // Discord returns newest-first
					const col = new Collection<string, (typeof fakeMsgs)[number]>();
					for (const item of slice) col.set(item.id, item);
					return col;
				},
			},
		};

		const range = await fetchChannelMessageRange(
			fakeChannel as never,
			"100000000000000002",
			"100000000000000004",
			10,
		);
		expect(range.map((m) => m.id)).toEqual([
			"100000000000000002",
			"100000000000000003",
			"100000000000000004",
		]);

		await expect(
			fetchChannelMessageRange(
				fakeChannel as never,
				"100000000000000001",
				"100000000000000005",
				3,
			),
		).rejects.toThrow(VideoRangeError);

		expect(looksLikeMissingContentIntent(range as never)).toBe(false);
		expect(
			looksLikeMissingContentIntent([
				{
					content: "",
					author: { bot: false },
					attachments: { size: 0 },
					embeds: [],
					stickers: { size: 0 },
				},
			] as never),
		).toBe(true);
	});
});

describe("renderDiscordSlide & buildConversationArchive", () => {
	test("renders valid PNG slides for text, images, voice cards, and video boxes", async () => {
		const workDir = await mkdtemp(join(tmpdir(), "susan-video-test-"));
		try {
			// Create a real local PNG image to attach
			const imgCanvas = createCanvas(320, 200);
			const ictx = imgCanvas.getContext("2d");
			ictx.fillStyle = "#5865f2";
			ictx.fillRect(0, 0, 320, 200);
			const imgPath = join(workDir, "sample.png");
			await Bun.write(imgPath, await imgCanvas.encode("png"));

			const msg = makeSampleMessage({
				replyTo: {
					messageId: "100000000000000000",
					authorName: "Bob",
					authorColor: "#faa61a",
					snippet: "what happened earlier?",
				},
				embeds: [
					{
						title: "Event Tonight",
						description: "Quiplash at 8pm",
						color: "#5865f2",
						fields: [{ name: "Going", value: "Alice, Bob" }],
					},
				],
				media: [
					{
						kind: "image",
						url: "https://cdn.discordapp.com/sample.png",
						originalName: "sample.png",
						archiveName: "001_2026-12-17_13-28-39_tinny_image-1_sample.png",
						localPath: imgPath,
						width: 320,
						height: 200,
					},
				],
			});

			const staticSlide = await renderDiscordSlide({
				message: msg,
				totalMessages: 3,
				mode: { kind: "static", visuals: msg.media, files: [] },
			});
			// PNG magic header: 89 50 4E 47
			expect(staticSlide.pngBytes[0]).toBe(0x89);
			expect(staticSlide.pngBytes[1]).toBe(0x50);
			expect(staticSlide.pngBytes.byteLength).toBeGreaterThan(5000);

			const videoMedia = {
				kind: "video" as const,
				url: "https://cdn.discordapp.com/clip.mp4",
				originalName: "clip.mp4",
				archiveName: "002_2026-12-17_13-29-00_tinny_video-1_3.0s_clip.mp4",
				localPath: imgPath,
				width: 640,
				height: 360,
				durationSec: 3,
			};
			const videoSlide = await renderDiscordSlide({
				message: msg,
				totalMessages: 3,
				mode: { kind: "video", media: videoMedia },
			});
			expect(videoSlide.videoBox).toBeDefined();
			expect(videoSlide.videoBox?.width % 2).toBe(0);
			expect(videoSlide.videoBox?.height % 2).toBe(0);
			expect(videoSlide.videoBox?.width).toBeLessThanOrEqual(SLIDE_WIDTH);
			expect(videoSlide.videoBox?.height).toBeLessThanOrEqual(SLIDE_HEIGHT);

			// Build ZIP archive and verify transcript, manifest, and PKZIP header
			const archive = await buildConversationArchive([msg], {
				workDir,
				secondsPerWord: 1,
			});
			expect(archive.mediaCount).toBe(1);
			expect(archive.sizeBytes).toBeGreaterThan(500);

			const zipBytes = await Bun.file(archive.archivePath).bytes();
			// PK\x03\x04 signature
			expect(zipBytes[0]).toBe(0x50);
			expect(zipBytes[1]).toBe(0x4b);
			expect(zipBytes[2]).toBe(0x03);
			expect(zipBytes[3]).toBe(0x04);

			const transcript = buildTranscriptText([msg], 1);
			expect(transcript).toContain(
				"001_2026-12-17_13-28-39_tinny_image-1_sample.png",
			);
			expect(transcript).toContain("Tinny (@tinny)");
			expect(formatTimelineClock(65.4)).toBe("01:05.4");

			const manifest = buildArchiveManifest([msg], 1);
			expect(manifest.messageCount).toBe(1);
			expect(manifest.messages[0]?.media[0]?.path).toBe(
				"media/001_2026-12-17_13-28-39_tinny_image-1_sample.png",
			);
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	});
});

describe("buildConversationVideo (ffmpeg integration)", () => {
	test("composes silent text/image slides alongside audio voice & video slides", async () => {
		if (!isFfmpegAvailable()) return;

		const workDir = await mkdtemp(join(tmpdir(), "susan-ffmpeg-test-"));
		try {
			// 1. Sample PNG image
			const canvas = createCanvas(240, 160);
			const ctx = canvas.getContext("2d");
			ctx.fillStyle = "#3ba55c";
			ctx.fillRect(0, 0, 240, 160);
			const imgPath = join(workDir, "photo.png");
			await Bun.write(imgPath, await canvas.encode("png"));

			// 2. Sample 1.5s voice message (.ogg) via ffmpeg sine generator
			const voicePath = join(workDir, "voice.ogg");
			const voiceGen = Bun.spawnSync([
				config.video.ffmpegPath,
				"-y",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=1.5",
				"-c:a",
				"libopus",
				voicePath,
			]);
			expect(voiceGen.exitCode).toBe(0);

			// 3. Sample 1.5s video clip with audio (.mp4)
			const clipPath = join(workDir, "clip.mp4");
			const clipGen = Bun.spawnSync([
				config.video.ffmpegPath,
				"-y",
				"-f",
				"lavfi",
				"-i",
				"testsrc=duration=1.5:size=320x180:rate=30",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=660:duration=1.5",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				clipPath,
			]);
			expect(clipGen.exitCode).toBe(0);

			const m1 = makeSampleMessage({
				index: 1,
				id: "100000000000000001",
				readingDurationSec: 1.2,
				totalDurationSec: 1.2,
				startOffsetSec: 0,
				endOffsetSec: 1.2,
				media: [
					{
						kind: "image",
						url: "https://cdn.discordapp.com/photo.png",
						originalName: "photo.png",
						archiveName: "001_photo.png",
						localPath: imgPath,
					},
				],
			});

			const m2 = makeSampleMessage({
				index: 2,
				id: "100000000000000002",
				rawContent: "",
				cleanContent: "",
				tokens: [],
				wordCount: 0,
				readingDurationSec: 1,
				totalDurationSec: 1.5,
				startOffsetSec: 1.2,
				endOffsetSec: 2.7,
				media: [
					{
						kind: "voice",
						url: "https://cdn.discordapp.com/voice.ogg",
						originalName: "voice.ogg",
						archiveName: "002_voice.ogg",
						localPath: voicePath,
						durationSec: 1.5,
						hasAudio: true,
					},
				],
			});

			const m3 = makeSampleMessage({
				index: 3,
				id: "100000000000000003",
				rawContent: "watch this",
				cleanContent: "watch this",
				tokens: [{ type: "text", text: "watch this" }],
				wordCount: 2,
				readingDurationSec: 1.2,
				totalDurationSec: 1.5,
				startOffsetSec: 2.7,
				endOffsetSec: 4.2,
				media: [
					{
						kind: "video",
						url: "https://cdn.discordapp.com/clip.mp4",
						originalName: "clip.mp4",
						archiveName: "003_clip.mp4",
						localPath: clipPath,
						durationSec: 1.5,
						hasAudio: true,
						width: 320,
						height: 180,
					},
				],
			});

			const built = await buildConversationVideo([m1, m2, m3], {
				workDir,
				minSlideSeconds: 1,
			});
			expect(built.segmentCount).toBe(3);
			expect(built.sizeBytes).toBeGreaterThan(5000);

			const probed = await probeMediaFile(built.videoPath);
			expect(probed).not.toBeNull();
			expect(probed?.hasVideo).toBe(true);
			expect(probed?.hasAudio).toBe(true);
			expect(probed?.width).toBe(SLIDE_WIDTH);
			expect(probed?.height).toBe(SLIDE_HEIGHT);
			expect(probed?.durationSec).toBeGreaterThan(3.8);
			expect(probed?.durationSec).toBeLessThan(4.8);
		} finally {
			await rm(workDir, { recursive: true, force: true });
		}
	}, 30_000);
});
