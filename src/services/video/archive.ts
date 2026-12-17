import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { CapturedMedia, CapturedMessage } from "./types";

export interface ZipEntryInput {
	path: string;
	data: Uint8Array;
	mtime?: Date;
	compress?: boolean;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
	const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
	const month = date.getUTCMonth() + 1;
	const day = date.getUTCDate();
	const hours = date.getUTCHours();
	const mins = date.getUTCMinutes();
	const secs = Math.floor(date.getUTCSeconds() / 2);

	const dosTime = (hours << 11) | (mins << 5) | secs;
	const dosDate = ((year - 1980) << 9) | (month << 5) | day;
	return { dosTime, dosDate };
}

export function createZipBytes(entries: ZipEntryInput[]): Uint8Array {
	const encoder = new TextEncoder();
	const localChunks: Uint8Array[] = [];
	const centralChunks: Uint8Array[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBytes = encoder.encode(entry.path.replace(/^\/+/, ""));
		const uncompressed = entry.data;
		const crc = Bun.hash.crc32(uncompressed) >>> 0;
		const shouldDeflate = entry.compress ?? false;
		const compressed = shouldDeflate
			? new Uint8Array(deflateRawSync(uncompressed))
			: uncompressed;
		const useDeflate =
			shouldDeflate && compressed.byteLength < uncompressed.byteLength;
		const payload = useDeflate ? compressed : uncompressed;
		const method = useDeflate ? 8 : 0;
		const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());

		const localHeader = new Uint8Array(30 + nameBytes.byteLength);
		const lv = new DataView(localHeader.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(4, 20, true);
		lv.setUint16(6, 0x0800, true); // UTF-8 filename
		lv.setUint16(8, method, true);
		lv.setUint16(10, dosTime, true);
		lv.setUint16(12, dosDate, true);
		lv.setUint32(14, crc, true);
		lv.setUint32(18, payload.byteLength, true);
		lv.setUint32(22, uncompressed.byteLength, true);
		lv.setUint16(26, nameBytes.byteLength, true);
		lv.setUint16(28, 0, true);
		localHeader.set(nameBytes, 30);

		const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
		const cv = new DataView(centralHeader.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(4, 20, true);
		cv.setUint16(6, 20, true);
		cv.setUint16(8, 0x0800, true);
		cv.setUint16(10, method, true);
		cv.setUint16(12, dosTime, true);
		cv.setUint16(14, dosDate, true);
		cv.setUint32(16, crc, true);
		cv.setUint32(20, payload.byteLength, true);
		cv.setUint32(24, uncompressed.byteLength, true);
		cv.setUint16(28, nameBytes.byteLength, true);
		cv.setUint16(30, 0, true);
		cv.setUint16(32, 0, true);
		cv.setUint16(34, 0, true);
		cv.setUint16(36, 0, true);
		cv.setUint32(38, 0, true);
		cv.setUint32(42, offset, true);
		centralHeader.set(nameBytes, 46);

		localChunks.push(localHeader, payload);
		centralChunks.push(centralHeader);
		offset += localHeader.byteLength + payload.byteLength;
	}

	const centralSize = centralChunks.reduce((sum, c) => sum + c.byteLength, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(4, 0, true);
	ev.setUint16(6, 0, true);
	ev.setUint16(8, entries.length, true);
	ev.setUint16(10, entries.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);
	ev.setUint16(20, 0, true);

	const totalSize = offset + centralSize + eocd.byteLength;
	const out = new Uint8Array(totalSize);
	let pos = 0;
	for (const chunk of localChunks) {
		out.set(chunk, pos);
		pos += chunk.byteLength;
	}
	for (const chunk of centralChunks) {
		out.set(chunk, pos);
		pos += chunk.byteLength;
	}
	out.set(eocd, pos);
	return out;
}

export function formatTimelineClock(seconds: number): string {
	const safe = Math.max(0, seconds);
	const mins = Math.floor(safe / 60);
	const rem = safe - mins * 60;
	const secWhole = Math.floor(rem);
	const tenths = Math.floor((rem - secWhole + 1e-6) * 10);
	return `${String(mins).padStart(2, "0")}:${String(secWhole).padStart(2, "0")}.${tenths}`;
}

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function mediaKindLabel(kind: CapturedMedia["kind"]): string {
	switch (kind) {
		case "voice":
			return "Voice message";
		case "audio":
			return "Audio";
		case "video":
			return "Video";
		case "gif":
			return "Animated GIF";
		case "image":
			return "Image";
		case "sticker":
			return "Sticker";
		default:
			return "Attachment";
	}
}

export function buildTranscriptText(
	messages: CapturedMessage[],
	secondsPerWord: number,
): string {
	const first = messages[0];
	const last = messages[messages.length - 1];
	const totalDur = last ? last.endOffsetSec : 0;

	const counts = {
		image: 0,
		video: 0,
		voice: 0,
		other: 0,
	};
	for (const m of messages) {
		for (const item of m.media) {
			if (
				item.kind === "image" ||
				item.kind === "sticker" ||
				item.kind === "gif"
			)
				counts.image++;
			else if (item.kind === "video") counts.video++;
			else if (item.kind === "voice" || item.kind === "audio") counts.voice++;
			else counts.other++;
		}
	}

	const lines: string[] = [
		"========================================================================",
		`DISCORD CONVERSATION ARCHIVE${first?.channelName ? ` — #${first.channelName}` : ""}`,
		"========================================================================",
		`Messages:       ${messages.length}${first && last ? ` (${first.id} -> ${last.id})` : ""}`,
		`Time span:      ${first ? first.isoTime : "-"} to ${last ? last.isoTime : "-"}`,
		`Total duration: ${formatTimelineClock(totalDur)} (${totalDur.toFixed(1)}s @ ${secondsPerWord}s/word)`,
		`Media items:    ${counts.image} image(s)/GIF(s), ${counts.video} video(s), ${counts.voice} voice/audio, ${counts.other} file(s)`,
		"========================================================================",
		"",
	];

	for (const msg of messages) {
		const num = String(msg.index).padStart(3, "0");
		const range = `${formatTimelineClock(msg.startOffsetSec)} - ${formatTimelineClock(msg.endOffsetSec)}`;
		const botTag = msg.isBot ? " [APP]" : "";
		lines.push(
			`[#${num}] [${range} | ${msg.totalDurationSec.toFixed(1)}s | ${msg.wordCount} word${msg.wordCount === 1 ? "" : "s"}] ${msg.isoTime} (${msg.formattedTime})`,
		);
		lines.push(
			`Author: ${msg.authorName} (@${msg.authorHandle})${botTag} (ID: ${msg.id})`,
		);
		if (msg.replyTo) {
			lines.push(
				`Reply to @${msg.replyTo.authorName}: "${msg.replyTo.snippet}"`,
			);
		}
		if (msg.cleanContent.trim()) {
			for (const textLine of msg.cleanContent.split("\n")) {
				lines.push(`  ${textLine}`);
			}
		}
		for (const emb of msg.embeds) {
			const header = [emb.authorName, emb.title].filter(Boolean).join(" — ");
			lines.push(`  [Embed] ${header || "(untitled)"}`);
			if (emb.description) {
				for (const dLine of emb.description.split("\n")) {
					lines.push(`    ${dLine}`);
				}
			}
			for (const field of emb.fields) {
				lines.push(`    * ${field.name}: ${field.value}`);
			}
		}
		for (const item of msg.media) {
			const durInfo =
				typeof item.durationSec === "number"
					? `, duration: ${item.durationSec.toFixed(1)}s`
					: "";
			const savedWhere = item.localPath
				? `media/${item.archiveName}`
				: `${item.url} (remote only)`;
			lines.push(
				`  [${mediaKindLabel(item.kind)}] ${savedWhere} (original: ${item.originalName}${durInfo})`,
			);
		}
		lines.push("");
	}

	return lines.join("\n");
}

export function buildArchiveManifest(
	messages: CapturedMessage[],
	secondsPerWord: number,
) {
	const first = messages[0];
	const last = messages[messages.length - 1];
	return {
		channelId: first?.channelId ?? null,
		channelName: first?.channelName ?? null,
		guildId: first?.guildId ?? null,
		startMessageId: first?.id ?? null,
		endMessageId: last?.id ?? null,
		messageCount: messages.length,
		secondsPerWord,
		totalDurationSec: last ? Number(last.endOffsetSec.toFixed(3)) : 0,
		generatedAt: new Date().toISOString(),
		messages: messages.map((m) => ({
			index: m.index,
			id: m.id,
			authorId: m.authorId,
			authorName: m.authorName,
			authorHandle: m.authorHandle,
			isBot: m.isBot,
			timestampMs: m.createdTimestamp,
			isoTime: m.isoTime,
			formattedTime: m.formattedTime,
			wordCount: m.wordCount,
			readingDurationSec: Number(m.readingDurationSec.toFixed(3)),
			totalDurationSec: Number(m.totalDurationSec.toFixed(3)),
			startOffsetSec: Number(m.startOffsetSec.toFixed(3)),
			endOffsetSec: Number(m.endOffsetSec.toFixed(3)),
			content: m.cleanContent,
			rawContent: m.rawContent,
			replyTo: m.replyTo
				? {
						messageId: m.replyTo.messageId,
						authorName: m.replyTo.authorName,
						snippet: m.replyTo.snippet,
					}
				: null,
			embeds: m.embeds,
			media: m.media.map((item) => ({
				kind: item.kind,
				name: item.archiveName,
				path: item.localPath ? `media/${item.archiveName}` : null,
				originalName: item.originalName,
				url: item.url,
				durationSec: item.durationSec ?? null,
				hasAudio: item.hasAudio ?? null,
				width: item.width ?? null,
				height: item.height ?? null,
				size: item.size ?? null,
			})),
		})),
	};
}

function buildArchiveHtml(
	messages: CapturedMessage[],
	secondsPerWord: number,
	includedAvatars: Set<string>,
): string {
	const first = messages[0];
	const last = messages[messages.length - 1];
	const totalDur = last ? last.endOffsetSec : 0;
	const title = first?.channelName
		? `#${escapeHtml(first.channelName)} — Conversation Archive`
		: "Discord Conversation Archive";

	const rowsHtml = messages
		.map((msg) => {
			const avatarSrc = includedAvatars.has(msg.authorId)
				? `avatars/${escapeHtml(msg.authorId)}.png`
				: "";
			const avatarEl = avatarSrc
				? `<img class="avatar" src="${avatarSrc}" alt="" />`
				: `<div class="avatar fallback">${escapeHtml((msg.authorName[0] ?? "?").toUpperCase())}</div>`;

			const replyEl = msg.replyTo
				? `<div class="reply">↳ <span class="reply-author">@${escapeHtml(msg.replyTo.authorName)}</span> ${escapeHtml(msg.replyTo.snippet)}</div>`
				: "";

			const appBadge = msg.isBot ? `<span class="app-badge">APP</span>` : "";

			const textEl = msg.cleanContent.trim()
				? `<div class="text">${escapeHtml(msg.cleanContent)}</div>`
				: "";

			const embedsEl = msg.embeds
				.map((emb) => {
					const border =
						emb.color && emb.color !== "#000000" ? emb.color : "#5865f2";
					const fieldsHtml = emb.fields
						.map(
							(f) =>
								`<div class="embed-field"><div class="embed-field-name">${escapeHtml(f.name)}</div><div>${escapeHtml(f.value)}</div></div>`,
						)
						.join("");
					return `<div class="embed" style="border-left-color:${escapeHtml(border)}">
						${emb.authorName ? `<div class="embed-author">${escapeHtml(emb.authorName)}</div>` : ""}
						${emb.title ? `<div class="embed-title">${escapeHtml(emb.title)}</div>` : ""}
						${emb.description ? `<div class="embed-desc">${escapeHtml(emb.description)}</div>` : ""}
						${fieldsHtml}
						${emb.footerText ? `<div class="embed-footer">${escapeHtml(emb.footerText)}</div>` : ""}
					</div>`;
				})
				.join("");

			const mediaEl = msg.media
				.map((item) => {
					const src = item.localPath
						? `media/${escapeHtml(item.archiveName)}`
						: escapeHtml(item.url);
					const durBadge =
						typeof item.durationSec === "number"
							? ` • ${item.durationSec.toFixed(1)}s`
							: "";
					const caption = `<div class="media-caption">${escapeHtml(mediaKindLabel(item.kind))}: <code>${escapeHtml(item.archiveName)}</code>${durBadge}</div>`;
					if (
						item.kind === "image" ||
						item.kind === "gif" ||
						item.kind === "sticker"
					) {
						return `<div class="media-block"><img class="media-img" src="${src}" alt="${escapeHtml(item.archiveName)}" />${caption}</div>`;
					}
					if (item.kind === "video") {
						return `<div class="media-block"><video class="media-video" controls preload="metadata" src="${src}"></video>${caption}</div>`;
					}
					if (item.kind === "voice" || item.kind === "audio") {
						return `<div class="media-block"><audio controls preload="metadata" src="${src}"></audio>${caption}</div>`;
					}
					return `<div class="media-block"><a class="file-link" href="${src}">${escapeHtml(item.archiveName)}</a>${caption}</div>`;
				})
				.join("");

			const timing = `${formatTimelineClock(msg.startOffsetSec)} – ${formatTimelineClock(msg.endOffsetSec)} (${msg.totalDurationSec.toFixed(1)}s • ${msg.wordCount}w)`;

			return `<article class="msg" id="m-${escapeHtml(msg.id)}">
				${avatarEl}
				<div class="msg-main">
					${replyEl}
					<header class="msg-head">
						<span class="author" style="color:${escapeHtml(msg.authorColor)}">${escapeHtml(msg.authorName)}</span>
						${appBadge}
						<span class="time">${escapeHtml(msg.formattedTime)}</span>
						<span class="timing">#${String(msg.index).padStart(3, "0")} • ${escapeHtml(timing)}</span>
					</header>
					${textEl}
					${embedsEl}
					${mediaEl}
				</div>
			</article>`;
		})
		.join("\n");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #313338; color: #dbdee1; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .topbar { position: sticky; top: 0; background: #2b2d31; border-bottom: 1px solid #1f2023; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; z-index: 5; }
  .topbar h1 { margin: 0; font-size: 17px; color: #f2f3f5; }
  .topbar .meta { font-size: 13px; color: #949ba4; }
  .feed { max-width: 920px; margin: 0 auto; padding: 20px 24px 64px; }
  .msg { display: flex; gap: 16px; padding: 12px 0; border-bottom: 1px solid rgba(255,255,255,0.04); }
  .avatar { width: 42px; height: 42px; border-radius: 50%; flex-shrink: 0; object-fit: cover; background: #5865f2; display: flex; align-items: center; justify-content: center; font-weight: 600; color: #fff; }
  .msg-main { flex: 1; min-width: 0; }
  .reply { font-size: 13px; color: #b5bac1; margin-bottom: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .reply-author { font-weight: 600; color: #f2f3f5; }
  .msg-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; margin-bottom: 4px; }
  .author { font-weight: 600; font-size: 16px; }
  .app-badge { background: #5865f2; color: #fff; font-size: 10px; font-weight: 700; padding: 2px 5px; border-radius: 4px; }
  .time { font-size: 12px; color: #949ba4; }
  .timing { font-size: 12px; color: #b5bac1; background: #232428; padding: 2px 7px; border-radius: 999px; font-family: ui-monospace, Menlo, monospace; }
  .text { white-space: pre-wrap; word-break: break-word; line-height: 1.42; font-size: 15px; }
  .embed { background: #2b2d31; border-left: 4px solid #5865f2; border-radius: 4px; padding: 10px 14px; margin-top: 8px; max-width: 560px; }
  .embed-author { font-size: 12px; font-weight: 600; color: #f2f3f5; margin-bottom: 4px; }
  .embed-title { font-size: 15px; font-weight: 600; color: #00a8fc; margin-bottom: 4px; }
  .embed-desc { font-size: 14px; white-space: pre-wrap; }
  .embed-field { margin-top: 6px; font-size: 13px; }
  .embed-field-name { font-weight: 600; color: #f2f3f5; }
  .embed-footer { margin-top: 6px; font-size: 11px; color: #949ba4; }
  .media-block { margin-top: 8px; }
  .media-img, .media-video { max-width: min(540px, 100%); max-height: 400px; border-radius: 8px; display: block; background: #1e1f22; }
  .media-caption { font-size: 12px; color: #949ba4; margin-top: 4px; }
  .file-link { color: #00a8fc; text-decoration: none; }
</style>
</head>
<body>
  <div class="topbar">
    <h1>${title}</h1>
    <div class="meta">${messages.length} messages • ${formatTimelineClock(totalDur)} total (${secondsPerWord}s/word)</div>
  </div>
  <main class="feed">
    ${rowsHtml}
  </main>
</body>
</html>`;
}

export async function buildConversationArchive(
	messages: CapturedMessage[],
	opts: { workDir: string; secondsPerWord: number; outputPath?: string },
): Promise<{ archivePath: string; sizeBytes: number; mediaCount: number }> {
	const encoder = new TextEncoder();
	const entries: ZipEntryInput[] = [];

	const includedAvatars = new Set<string>();
	for (const msg of messages) {
		if (msg.authorAvatarPath && !includedAvatars.has(msg.authorId)) {
			try {
				const bytes = new Uint8Array(await readFile(msg.authorAvatarPath));
				entries.push({
					path: `avatars/${msg.authorId}.png`,
					data: bytes,
					mtime: new Date(msg.createdTimestamp),
					compress: false,
				});
				includedAvatars.add(msg.authorId);
			} catch {
				// ignore missing avatar
			}
		}
	}

	let mediaCount = 0;
	for (const msg of messages) {
		for (const item of msg.media) {
			if (!item.localPath) continue;
			try {
				const bytes = new Uint8Array(await readFile(item.localPath));
				entries.push({
					path: `media/${item.archiveName}`,
					data: bytes,
					mtime: new Date(msg.createdTimestamp),
					compress: false,
				});
				mediaCount++;
			} catch {
				// ignore unreadable file
			}
		}
	}

	const transcript = buildTranscriptText(messages, opts.secondsPerWord);
	const manifest = JSON.stringify(
		buildArchiveManifest(messages, opts.secondsPerWord),
		null,
		2,
	);
	const html = buildArchiveHtml(messages, opts.secondsPerWord, includedAvatars);

	entries.unshift(
		{
			path: "transcript.txt",
			data: encoder.encode(transcript),
			compress: true,
		},
		{
			path: "manifest.json",
			data: encoder.encode(manifest),
			compress: true,
		},
		{
			path: "index.html",
			data: encoder.encode(html),
			compress: true,
		},
	);

	const zipBytes = createZipBytes(entries);
	const archivePath =
		opts.outputPath ?? join(opts.workDir, "conversation_archive.zip");
	await Bun.write(archivePath, zipBytes);

	return {
		archivePath,
		sizeBytes: zipBytes.byteLength,
		mediaCount,
	};
}
