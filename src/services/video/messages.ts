import { mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import {
	type Attachment,
	type Collection,
	type Message,
	MessageFlags,
	StickerFormatType,
	type TextBasedChannel,
} from "discord.js";
import { config } from "../../config";
import { logger } from "../../logger";
import { probeMediaFile } from "./probe";
import type {
	CapturedEmbed,
	CapturedMedia,
	CapturedMessage,
	CapturedReply,
	CaptureOptions,
	InlineToken,
	MediaKind,
	MessageRef,
} from "./types";

const SNOWFLAKE_RE = /^\d{17,21}$/;
const MESSAGE_LINK_RE =
	/^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d{17,21})\/(\d{17,21})\/?$/i;

const PRIVATE_HOSTNAME_RE =
	/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|0\.0\.0\.0)/i;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp"]);
const GIF_EXTS = new Set([".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v"]);
const AUDIO_EXTS = new Set([".ogg", ".mp3", ".wav", ".m4a", ".flac", ".opus"]);

export class VideoRangeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VideoRangeError";
	}
}

export function parseMessageRef(raw: string): MessageRef | null {
	const trimmed = raw.trim();
	if (SNOWFLAKE_RE.test(trimmed)) {
		return { messageId: trimmed };
	}
	const linkMatch = trimmed.match(MESSAGE_LINK_RE);
	if (linkMatch) {
		return {
			guildId: linkMatch[1] === "@me" ? undefined : linkMatch[1],
			channelId: linkMatch[2],
			messageId: linkMatch[3]!,
		};
	}
	return null;
}

export function orderMessageRefs(
	first: MessageRef,
	second: MessageRef,
): { start: MessageRef; end: MessageRef; channelId?: string } {
	if (
		first.channelId &&
		second.channelId &&
		first.channelId !== second.channelId
	) {
		throw new VideoRangeError(
			"Those two message links point to different channels. Pick two messages from the same channel.",
		);
	}
	const channelId = first.channelId ?? second.channelId;
	const a = BigInt(first.messageId);
	const b = BigInt(second.messageId);
	return a <= b
		? { start: first, end: second, channelId }
		: { start: second, end: first, channelId };
}

export async function fetchChannelMessageRange(
	channel: TextBasedChannel,
	startId: string,
	endId: string,
	maxMessages = config.video.maxMessages,
): Promise<Message[]> {
	let startMsg: Message;
	try {
		startMsg = await channel.messages.fetch(startId);
	} catch {
		throw new VideoRangeError(
			`Couldn't find message \`${startId}\` in <#${channel.id}>. Make sure both IDs belong to that channel and I have permission to view history.`,
		);
	}

	if (startId === endId) {
		return [startMsg];
	}

	let endMsg: Message;
	try {
		endMsg = await channel.messages.fetch(endId);
	} catch {
		throw new VideoRangeError(
			`Couldn't find message \`${endId}\` in <#${channel.id}>. Make sure both IDs belong to that channel and I have permission to view history.`,
		);
	}

	const endBig = BigInt(endId);
	const collected: Message[] = [startMsg];
	const seen = new Set<string>([startMsg.id]);
	let cursor = startId;

	while (true) {
		const batch: Collection<string, Message> = await channel.messages.fetch({
			after: cursor,
			limit: 100,
		});
		if (batch.size === 0) break;

		const sorted = [...batch.values()].sort((a, b) =>
			BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0,
		);

		let reachedEnd = false;
		for (const msg of sorted) {
			const idBig = BigInt(msg.id);
			if (idBig > endBig) {
				reachedEnd = true;
				break;
			}
			if (!seen.has(msg.id)) {
				seen.add(msg.id);
				collected.push(msg);
				if (collected.length > maxMessages) {
					throw new VideoRangeError(
						`That range spans more than ${maxMessages} messages. Pick two closer messages.`,
					);
				}
			}
			if (idBig === endBig) {
				reachedEnd = true;
				break;
			}
		}

		if (reachedEnd || batch.size < 100) break;
		cursor = sorted[sorted.length - 1]!.id;
	}

	if (!seen.has(endMsg.id)) {
		if (collected.length + 1 > maxMessages) {
			throw new VideoRangeError(
				`That range spans more than ${maxMessages} messages. Pick two closer messages.`,
			);
		}
		collected.push(endMsg);
	}

	return collected;
}

export function looksLikeMissingContentIntent(messages: Message[]): boolean {
	const humanMessages = messages.filter((m) => !m.author.bot);
	if (humanMessages.length === 0) return false;
	return humanMessages.every(
		(m) =>
			m.content === "" &&
			m.attachments.size === 0 &&
			m.embeds.length === 0 &&
			m.stickers.size === 0,
	);
}

export function decodeWaveform(
	base64Waveform: string | null | undefined,
	bars = 48,
): number[] | undefined {
	if (!base64Waveform) return undefined;
	try {
		const buf = Buffer.from(base64Waveform, "base64");
		if (buf.length === 0) return undefined;
		const out: number[] = [];
		for (let i = 0; i < bars; i++) {
			const idx = Math.min(
				buf.length - 1,
				Math.floor((i / bars) * buf.length),
			);
			out.push(Math.max(0.08, (buf[idx] ?? 0) / 255));
		}
		return out;
	} catch {
		return undefined;
	}
}

export interface ContentResolvers {
	resolveUser?: (id: string) => string | undefined;
	resolveChannel?: (id: string) => string | undefined;
	resolveRole?: (id: string) => string | undefined;
}

function formatDiscordTimestampTag(unixSec: number, style?: string): string {
	const date = new Date(unixSec * 1000);
	if (Number.isNaN(date.getTime())) return String(unixSec);
	const opts: Intl.DateTimeFormatOptions = {
		timeZone: config.events.timezone,
	};
	switch (style) {
		case "t":
			opts.hour = "numeric";
			opts.minute = "2-digit";
			break;
		case "T":
			opts.hour = "numeric";
			opts.minute = "2-digit";
			opts.second = "2-digit";
			break;
		case "d":
		case "D":
			opts.year = "numeric";
			opts.month = "short";
			opts.day = "numeric";
			break;
		default:
			opts.year = "numeric";
			opts.month = "short";
			opts.day = "numeric";
			opts.hour = "numeric";
			opts.minute = "2-digit";
			break;
	}
	return new Intl.DateTimeFormat(config.events.locale, opts).format(date);
}

const SPECIAL_TOKEN_RE =
	/(<@!?(\d{17,21})>|<#(\d{17,21})>|<@&(\d{17,21})>|<a?:([a-zA-Z0-9_]+):(\d{17,21})>|<t:(-?\d+)(?::([tTdDfFR]))?>|`([^`\n]+)`)/g;

export function tokenizeDiscordContent(
	raw: string,
	resolvers: ContentResolvers = {},
): { tokens: InlineToken[]; cleanContent: string } {
	if (!raw) return { tokens: [], cleanContent: "" };

	const tokens: InlineToken[] = [];
	const cleanParts: string[] = [];
	let lastIndex = 0;

	for (const match of raw.matchAll(SPECIAL_TOKEN_RE)) {
		const idx = match.index ?? 0;
		if (idx > lastIndex) {
			const plain = raw.slice(lastIndex, idx);
			tokens.push({ type: "text", text: plain });
			cleanParts.push(plain);
		}

		const [
			full,
			,
			userId,
			channelId,
			roleId,
			emojiName,
			emojiId,
			tsSec,
			tsStyle,
			codeSpan,
		] = match;

		if (userId) {
			const name = resolvers.resolveUser?.(userId) ?? `user-${userId.slice(-4)}`;
			const label = `@${name}`;
			tokens.push({ type: "mention", text: label });
			cleanParts.push(label);
		} else if (channelId) {
			const name = resolvers.resolveChannel?.(channelId) ?? "channel";
			const label = `#${name}`;
			tokens.push({ type: "mention", text: label });
			cleanParts.push(label);
		} else if (roleId) {
			const name = resolvers.resolveRole?.(roleId) ?? "role";
			const label = `@${name}`;
			tokens.push({ type: "mention", text: label });
			cleanParts.push(label);
		} else if (emojiName && emojiId) {
			tokens.push({
				type: "emoji",
				name: emojiName,
				id: emojiId,
				url: `https://cdn.discordapp.com/emojis/${emojiId}.png?size=64`,
			});
			cleanParts.push(`:${emojiName}:`);
		} else if (tsSec) {
			const formatted = formatDiscordTimestampTag(
				Number.parseInt(tsSec, 10),
				tsStyle,
			);
			tokens.push({ type: "mention", text: formatted });
			cleanParts.push(formatted);
		} else if (codeSpan !== undefined) {
			tokens.push({ type: "text", text: codeSpan, code: true });
			cleanParts.push(codeSpan);
		} else {
			tokens.push({ type: "text", text: full });
			cleanParts.push(full);
		}

		lastIndex = idx + full.length;
	}

	if (lastIndex < raw.length) {
		const tail = raw.slice(lastIndex);
		tokens.push({ type: "text", text: tail });
		cleanParts.push(tail);
	}

	return { tokens, cleanContent: cleanParts.join("") };
}

export function countWordsForTiming(
	cleanContent: string,
	embeds: CapturedEmbed[],
	strippedMediaUrls: Set<string> = new Set(),
): number {
	let text = cleanContent;
	for (const url of strippedMediaUrls) {
		text = text.replaceAll(url, " ");
	}
	const parts: string[] = [text];
	for (const emb of embeds) {
		if (emb.title) parts.push(emb.title);
		if (emb.description) parts.push(emb.description);
		for (const f of emb.fields) {
			parts.push(f.name, f.value);
		}
	}
	const combined = parts.join(" ").trim();
	if (!combined) return 0;
	return combined.split(/\s+/).filter(Boolean).length;
}

export function classifyAttachment(
	attachment: Pick<
		Attachment,
		"url" | "name" | "contentType" | "size" | "width" | "height" | "duration" | "waveform"
	>,
	isVoiceMessage: boolean,
): Omit<CapturedMedia, "archiveName"> {
	const ct = (attachment.contentType ?? "").toLowerCase();
	const ext = extname(
		attachment.name || safeUrlPathname(attachment.url),
	).toLowerCase();

	let kind: MediaKind = "file";
	if (isVoiceMessage || (attachment.waveform && (ct.startsWith("audio/") || AUDIO_EXTS.has(ext)))) {
		kind = "voice";
	} else if (ct.startsWith("audio/") || AUDIO_EXTS.has(ext)) {
		kind = "audio";
	} else if (ct === "image/gif" || GIF_EXTS.has(ext)) {
		kind = "gif";
	} else if (ct.startsWith("video/") || VIDEO_EXTS.has(ext)) {
		kind = "video";
	} else if (ct.startsWith("image/") || IMAGE_EXTS.has(ext)) {
		kind = "image";
	}

	return {
		kind,
		url: attachment.url,
		originalName: attachment.name || defaultFilenameForKind(kind, ext),
		contentType: attachment.contentType ?? undefined,
		size: attachment.size,
		width: attachment.width ?? undefined,
		height: attachment.height ?? undefined,
		durationSec:
			typeof attachment.duration === "number" && attachment.duration > 0
				? attachment.duration
				: undefined,
		hasAudio: kind === "voice" || kind === "audio" ? true : undefined,
		waveform: decodeWaveform(attachment.waveform),
	};
}

function safeUrlPathname(raw: string): string {
	try {
		return new URL(raw).pathname;
	} catch {
		return raw;
	}
}

function defaultFilenameForKind(kind: MediaKind, ext: string): string {
	if (ext) return `${kind}${ext}`;
	switch (kind) {
		case "image":
		case "sticker":
			return `${kind}.png`;
		case "gif":
			return "animation.gif";
		case "video":
			return "video.mp4";
		case "voice":
			return "voice-message.ogg";
		case "audio":
			return "audio.mp3";
		default:
			return "attachment.bin";
	}
}

export function sanitizeSlug(input: string, maxLen = 28): string {
	const cleaned = input
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, maxLen);
	return cleaned || "item";
}

export function formatTimestampForFilename(epochMs: number): string {
	const iso = new Date(epochMs).toISOString();
	// 2026-12-17T13:28:39.123Z -> 2026-12-17_13-28-39
	return iso.slice(0, 19).replace("T", "_").replace(/:/g, "-");
}

export function formatMessageTimestamp(epochMs: number): string {
	return new Intl.DateTimeFormat(config.events.locale, {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZone: config.events.timezone,
	}).format(new Date(epochMs));
}

export function buildArchiveMediaFilename(params: {
	messageIndex: number;
	mediaIndex: number;
	timestampMs: number;
	authorName: string;
	kind: MediaKind;
	originalName: string;
	durationSec?: number;
}): string {
	const msgNum = String(params.messageIndex).padStart(3, "0");
	const ts = formatTimestampForFilename(params.timestampMs);
	const author = sanitizeSlug(params.authorName, 20);
	const durTag =
		typeof params.durationSec === "number" && params.durationSec > 0
			? `_${params.durationSec.toFixed(1)}s`
			: "";
	const rawExt = extname(params.originalName).toLowerCase();
	const ext =
		rawExt && /^[.][a-z0-9]{1,6}$/.test(rawExt)
			? rawExt
			: extname(defaultFilenameForKind(params.kind, ""));
	const baseOrig = params.originalName.slice(
		0,
		rawExt ? params.originalName.length - rawExt.length : undefined,
	);
	const origSlug = sanitizeSlug(baseOrig, 24);
	const nameSuffix =
		origSlug && origSlug !== params.kind && origSlug !== "item"
			? `_${origSlug}`
			: "";

	return `${msgNum}_${ts}_${author}_${params.kind}-${params.mediaIndex}${durTag}${nameSuffix}${ext}`;
}

export function computeSlidePlanDurations(
	readingDurationSec: number,
	media: CapturedMedia[],
	minSlideSeconds: number,
): { subSlideDurations: number[]; totalDurationSec: number } {
	const playable = media.filter(
		(m) =>
			(m.kind === "video" ||
				m.kind === "gif" ||
				m.kind === "voice" ||
				m.kind === "audio") &&
			m.localPath,
	);
	const staticVisuals = media.filter(
		(m) => (m.kind === "image" || m.kind === "sticker") && m.localPath,
	);

	// Give multi-image messages slightly more time when there's very little text.
	const visualFloor =
		staticVisuals.length > 1
			? Math.max(readingDurationSec, staticVisuals.length * 1.75)
			: readingDurationSec;

	if (playable.length === 0) {
		const dur = Math.max(minSlideSeconds, visualFloor);
		return { subSlideDurations: [dur], totalDurationSec: dur };
	}

	const subSlideDurations: number[] = [];
	// If the message has both static images and playable videos/voice, show the
	// static images slide first so no image is missed before playing the clips.
	if (staticVisuals.length > 0 && playable.some((p) => p.kind === "video" || p.kind === "gif")) {
		subSlideDurations.push(Math.max(minSlideSeconds, visualFloor));
	}

	for (let i = 0; i < playable.length; i++) {
		const item = playable[i]!;
		const mediaDur = item.durationSec ?? minSlideSeconds;
		// First playable slide also satisfies the message's word reading duration
		// (e.g. a short looping GIF on an 8-word message stays up for 8s).
		const baseFloor =
			subSlideDurations.length === 0 ? visualFloor : minSlideSeconds;
		subSlideDurations.push(Math.max(minSlideSeconds, baseFloor, mediaDur));
	}

	const totalDurationSec = subSlideDurations.reduce((a, b) => a + b, 0);
	return { subSlideDurations, totalDurationSec };
}

function isSafeRemoteUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		if (u.protocol !== "http:" && u.protocol !== "https:") return false;
		if (PRIVATE_HOSTNAME_RE.test(u.hostname)) return false;
		return true;
	} catch {
		return false;
	}
}

async function downloadToFile(
	url: string,
	destPath: string,
	maxBytes = 75 * 1024 * 1024,
): Promise<boolean> {
	if (!isSafeRemoteUrl(url)) return false;
	try {
		const res = await fetch(url, {
			signal: AbortSignal.timeout(25_000),
		});
		if (!res.ok) return false;
		const contentLen = Number(res.headers.get("content-length") ?? "0");
		if (contentLen > maxBytes) return false;
		const buf = new Uint8Array(await res.arrayBuffer());
		if (buf.byteLength === 0 || buf.byteLength > maxBytes) return false;
		await Bun.write(destPath, buf);
		return true;
	} catch (err) {
		logger.warn({ err, url }, "Failed to download message media");
		return false;
	}
}

function extractMessageMedia(message: Message): {
	media: Omit<CapturedMedia, "archiveName">[];
	mediaUrlsInContent: Set<string>;
} {
	const items: Omit<CapturedMedia, "archiveName">[] = [];
	const seenUrls = new Set<string>();
	const mediaUrlsInContent = new Set<string>();
	const isVoice = message.flags.has(MessageFlags.IsVoiceMessage);

	const pushUnique = (item: Omit<CapturedMedia, "archiveName">) => {
		const key = item.url.split("?")[0] ?? item.url;
		if (seenUrls.has(key)) return;
		seenUrls.add(key);
		items.push(item);
	};

	for (const attachment of message.attachments.values()) {
		pushUnique(classifyAttachment(attachment, isVoice));
	}

	for (const sticker of message.stickers.values()) {
		if (sticker.format === StickerFormatType.Lottie) continue;
		const ext =
			sticker.format === StickerFormatType.GIF ? ".gif" : ".png";
		pushUnique({
			kind: sticker.format === StickerFormatType.GIF ? "gif" : "sticker",
			url: sticker.url,
			originalName: `${sanitizeSlug(sticker.name)}${ext}`,
		});
	}

	for (const embed of message.embeds) {
		const videoUrl = embed.video?.url ?? embed.video?.proxyURL;
		if (videoUrl) {
			const ext = extname(safeUrlPathname(videoUrl)).toLowerCase();
			pushUnique({
				kind: ext === ".gif" ? "gif" : "video",
				url: videoUrl,
				originalName: `embed-video${ext || ".mp4"}`,
				width: embed.video?.width ?? undefined,
				height: embed.video?.height ?? undefined,
			});
			if (embed.url && message.content.includes(embed.url)) {
				mediaUrlsInContent.add(embed.url);
			}
			// Tenor/Giphy GIF embeds carry both embed.video and a static preview
			// thumbnail — skip the static duplicate when we already have the video.
			continue;
		}

		const imageUrl = embed.image?.url ?? embed.image?.proxyURL;
		if (imageUrl) {
			const ext = extname(safeUrlPathname(imageUrl)).toLowerCase();
			pushUnique({
				kind: ext === ".gif" ? "gif" : "image",
				url: imageUrl,
				originalName: `embed-image${ext || ".png"}`,
				width: embed.image?.width ?? undefined,
				height: embed.image?.height ?? undefined,
			});
			if (embed.url && message.content.includes(embed.url)) {
				mediaUrlsInContent.add(embed.url);
			}
		} else {
			const thumbUrl = embed.thumbnail?.url ?? embed.thumbnail?.proxyURL;
			// Pure image/GIF link embeds (type "image" or "gifv", no title/desc) put
			// their image in thumbnail.
			if (thumbUrl && !embed.title && !embed.description) {
				const ext = extname(safeUrlPathname(thumbUrl)).toLowerCase();
				pushUnique({
					kind: ext === ".gif" ? "gif" : "image",
					url: thumbUrl,
					originalName: `embed-thumbnail${ext || ".png"}`,
					width: embed.thumbnail?.width ?? undefined,
					height: embed.thumbnail?.height ?? undefined,
				});
				if (embed.url && message.content.includes(embed.url)) {
					mediaUrlsInContent.add(embed.url);
				}
			}
		}
	}

	return { media: items, mediaUrlsInContent };
}

function extractReadableEmbeds(message: Message): CapturedEmbed[] {
	const out: CapturedEmbed[] = [];
	for (const emb of message.embeds) {
		const fields = (emb.fields ?? []).map((f) => ({
			name: f.name,
			value: f.value,
			inline: f.inline,
		}));
		if (
			!emb.title &&
			!emb.description &&
			!emb.author?.name &&
			fields.length === 0
		) {
			continue;
		}
		out.push({
			authorName: emb.author?.name ?? undefined,
			title: emb.title ?? undefined,
			description: emb.description ?? undefined,
			footerText: emb.footer?.text ?? undefined,
			color: emb.hexColor ?? undefined,
			fields,
		});
	}
	return out;
}

function getAuthorDisplay(message: Message): {
	name: string;
	handle: string;
	color: string;
	avatarUrl: string;
} {
	const name =
		message.member?.displayName ??
		message.author.globalName ??
		message.author.username;
	const rawColor = message.member?.displayHexColor;
	const color =
		rawColor && rawColor.toLowerCase() !== "#000000" ? rawColor : "#f2f3f5";
	const avatarUrl =
		message.member?.displayAvatarURL({ extension: "png", size: 128 }) ??
		message.author.displayAvatarURL({ extension: "png", size: 128 });
	return {
		name,
		handle: message.author.username,
		color,
		avatarUrl,
	};
}

export async function captureMessages(
	messages: Message[],
	opts: CaptureOptions,
): Promise<CapturedMessage[]> {
	const avatarsDir = join(opts.workDir, "avatars");
	const emojisDir = join(opts.workDir, "emojis");
	const mediaDir = join(opts.workDir, "media");
	await Promise.all([
		mkdir(avatarsDir, { recursive: true }),
		mkdir(emojisDir, { recursive: true }),
		mkdir(mediaDir, { recursive: true }),
	]);

	const probe = opts.probe ?? probeMediaFile;
	const messageById = new Map<string, Message>(
		messages.map((m) => [m.id, m]),
	);

	// Cache avatars and custom emojis across messages so a 50-message conversation
	// between 3 people only fetches 3 avatars instead of 50.
	const avatarCache = new Map<string, string | undefined>();
	const emojiCache = new Map<string, string | undefined>();

	const getAvatarPath = async (userId: string, url: string) => {
		if (avatarCache.has(userId)) return avatarCache.get(userId);
		const dest = join(avatarsDir, `${userId}.png`);
		const ok = await downloadToFile(url, dest, 5 * 1024 * 1024);
		const resolved = ok ? dest : undefined;
		avatarCache.set(userId, resolved);
		return resolved;
	};

	const getEmojiPath = async (emojiId: string, url: string) => {
		if (emojiCache.has(emojiId)) return emojiCache.get(emojiId);
		const dest = join(emojisDir, `${emojiId}.png`);
		const ok = await downloadToFile(url, dest, 2 * 1024 * 1024);
		const resolved = ok ? dest : undefined;
		emojiCache.set(emojiId, resolved);
		return resolved;
	};

	const captured: CapturedMessage[] = [];
	let timelineOffsetSec = 0;

	for (let idx = 0; idx < messages.length; idx++) {
		const msg = messages[idx]!;
		const index = idx + 1;
		const author = getAuthorDisplay(msg);

		const resolvers: ContentResolvers = {
			resolveUser: (id) => {
				const member = msg.guild?.members.cache.get(id);
				if (member) return member.displayName;
				const mentioned = msg.mentions.users.get(id);
				if (mentioned) return mentioned.globalName ?? mentioned.username;
				const otherMsg = messages.find((m) => m.author.id === id);
				if (otherMsg) return getAuthorDisplay(otherMsg).name;
				return undefined;
			},
			resolveChannel: (id) => {
				const ch =
					msg.guild?.channels.cache.get(id) ?? msg.mentions.channels.get(id);
				return ch && "name" in ch && typeof ch.name === "string"
					? ch.name
					: undefined;
			},
			resolveRole: (id) =>
				msg.guild?.roles.cache.get(id)?.name ??
				msg.mentions.roles.get(id)?.name,
		};

		const { tokens, cleanContent } = tokenizeDiscordContent(
			msg.content,
			resolvers,
		);

		// Download any custom Discord emojis referenced in this message.
		for (const tok of tokens) {
			if (tok.type === "emoji") {
				tok.localPath = await getEmojiPath(tok.id, tok.url);
			}
		}

		const authorAvatarPath = await getAvatarPath(
			msg.author.id,
			author.avatarUrl,
		);

		// Resolve reply preview if this message replies to an earlier message.
		let replyTo: CapturedReply | null = null;
		if (msg.reference?.messageId) {
			const refMsg = messageById.get(msg.reference.messageId);
			if (refMsg) {
				const refAuthor = getAuthorDisplay(refMsg);
				const refClean = tokenizeDiscordContent(
					refMsg.content,
					resolvers,
				).cleanContent.trim();
				const snippet =
					refClean ||
					(refMsg.attachments.size > 0
						? "Click to see attachment"
						: refMsg.embeds.length > 0
							? refMsg.embeds[0]?.title ?? "Embed"
							: "Original message");
				replyTo = {
					messageId: refMsg.id,
					authorName: refAuthor.name,
					authorColor: refAuthor.color,
					authorAvatarUrl: refAuthor.avatarUrl,
					authorAvatarPath: await getAvatarPath(
						refMsg.author.id,
						refAuthor.avatarUrl,
					),
					snippet: snippet.replace(/\s+/g, " ").slice(0, 90),
				};
			} else if (msg.mentions.repliedUser) {
				const ru = msg.mentions.repliedUser;
				const ruName = ru.globalName ?? ru.username;
				const ruAvatar = ru.displayAvatarURL({ extension: "png", size: 64 });
				replyTo = {
					messageId: msg.reference.messageId,
					authorName: ruName,
					authorColor: "#b5bac1",
					authorAvatarUrl: ruAvatar,
					authorAvatarPath: await getAvatarPath(ru.id, ruAvatar),
					snippet: "Original message",
				};
			}
		}

		const embeds = extractReadableEmbeds(msg);
		const { media: rawMedia, mediaUrlsInContent } = extractMessageMedia(msg);

		// Download media and probe durations/streams for video & audio items.
		const finalizedMedia: CapturedMedia[] = [];
		for (let mIdx = 0; mIdx < rawMedia.length; mIdx++) {
			const item = rawMedia[mIdx]!;
			const tempName = `dl_${index}_${mIdx + 1}${extname(item.originalName) || ".bin"}`;
			const tempPath = join(mediaDir, tempName);
			const downloaded = await downloadToFile(item.url, tempPath);

			let durationSec = item.durationSec;
			let hasAudio = item.hasAudio;
			let width = item.width;
			let height = item.height;

			if (
				downloaded &&
				(item.kind === "video" ||
					item.kind === "gif" ||
					item.kind === "voice" ||
					item.kind === "audio")
			) {
				const probed = await probe(tempPath);
				if (probed) {
					if (probed.durationSec) durationSec = probed.durationSec;
					hasAudio = item.kind === "gif" ? false : probed.hasAudio;
					if (probed.width) width = probed.width;
					if (probed.height) height = probed.height;
				}
			}

			const archiveName = buildArchiveMediaFilename({
				messageIndex: index,
				mediaIndex: mIdx + 1,
				timestampMs: msg.createdTimestamp,
				authorName: author.name,
				kind: item.kind,
				originalName: item.originalName,
				durationSec,
			});

			finalizedMedia.push({
				...item,
				archiveName,
				localPath: downloaded ? tempPath : undefined,
				durationSec,
				hasAudio,
				width,
				height,
			});
		}

		// Strip bare media URLs from content display & word count when Discord
		// already expanded them into displayed media (e.g. Tenor GIF URLs).
		let displayCleanContent = cleanContent;
		let displayTokens = tokens;
		if (mediaUrlsInContent.size > 0) {
			let trimmedRaw = msg.content;
			for (const u of mediaUrlsInContent) {
				trimmedRaw = trimmedRaw.replaceAll(u, "").trim();
			}
			const retokenized = tokenizeDiscordContent(trimmedRaw, resolvers);
			displayCleanContent = retokenized.cleanContent;
			displayTokens = retokenized.tokens;
			for (const tok of displayTokens) {
				if (tok.type === "emoji") {
					tok.localPath = await getEmojiPath(tok.id, tok.url);
				}
			}
		}

		const wordCount = countWordsForTiming(
			cleanContent,
			embeds,
			mediaUrlsInContent,
		);
		const readingDurationSec = Math.max(
			opts.minSlideSeconds,
			wordCount * opts.secondsPerWord,
		);
		const { totalDurationSec } = computeSlidePlanDurations(
			readingDurationSec,
			finalizedMedia,
			opts.minSlideSeconds,
		);

		const startOffsetSec = timelineOffsetSec;
		const endOffsetSec = timelineOffsetSec + totalDurationSec;
		timelineOffsetSec = endOffsetSec;

		const channelName =
			"name" in msg.channel && typeof msg.channel.name === "string"
				? msg.channel.name
				: undefined;

		captured.push({
			id: msg.id,
			index,
			channelId: msg.channelId,
			channelName,
			guildId: msg.guildId ?? undefined,
			authorId: msg.author.id,
			authorName: author.name,
			authorHandle: author.handle,
			authorColor: author.color,
			authorAvatarUrl: author.avatarUrl,
			authorAvatarPath,
			isBot: msg.author.bot,
			createdTimestamp: msg.createdTimestamp,
			formattedTime: formatMessageTimestamp(msg.createdTimestamp),
			isoTime: new Date(msg.createdTimestamp).toISOString(),
			rawContent: msg.content,
			cleanContent: displayCleanContent,
			tokens: displayTokens,
			wordCount,
			readingDurationSec,
			totalDurationSec,
			startOffsetSec,
			endOffsetSec,
			replyTo,
			embeds,
			media: finalizedMedia,
		});
	}

	return captured;
}
