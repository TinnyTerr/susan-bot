import {
	type Canvas,
	createCanvas,
	type Image,
	loadImage,
	type SKRSContext2D,
} from "@napi-rs/canvas";
import type {
	CapturedEmbed,
	CapturedMedia,
	CapturedMessage,
	InlineToken,
} from "./types";

export const SLIDE_WIDTH = 1280;
export const SLIDE_HEIGHT = 720;

const FONT_SANS =
	'"Helvetica Neue", "Segoe UI", "Noto Sans", "DejaVu Sans", Arial, sans-serif';
const FONT_MONO =
	'"SF Mono", "JetBrains Mono", "DejaVu Sans Mono", Menlo, Consolas, monospace';

const COLORS = {
	bg: "#313338",
	topBar: "#2b2d31",
	topBarBorder: "#1f2023",
	cardBg: "#2b2d31",
	mediaFrameBg: "#1e1f22",
	textPrimary: "#dbdee1",
	textHeading: "#f2f3f5",
	textMuted: "#949ba4",
	textSecondary: "#b5bac1",
	blurple: "#5865f2",
	mentionBg: "rgba(88, 101, 242, 0.30)",
	mentionText: "#c9cdfb",
	codeBg: "#232428",
	codeText: "#e3e5e8",
	replySpine: "#4e5058",
	link: "#00a8fc",
};

export interface VideoOverlayBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface SlideRenderSpec {
	message: CapturedMessage;
	totalMessages: number;
	subSlideLabel?: string;
	mode:
		| { kind: "static"; visuals: CapturedMedia[]; files: CapturedMedia[] }
		| { kind: "audio"; media: CapturedMedia }
		| { kind: "video"; media: CapturedMedia };
}

export interface SlideRenderResult {
	pngBytes: Uint8Array;
	videoBox?: VideoOverlayBox;
}

async function safeLoadImage(path?: string): Promise<Image | null> {
	if (!path) return null;
	try {
		return await loadImage(path);
	} catch {
		return null;
	}
}

function even(n: number): number {
	const rounded = Math.round(n);
	return rounded % 2 === 0 ? rounded : rounded - 1;
}

function drawRoundedRect(
	ctx: SKRSContext2D,
	x: number,
	y: number,
	w: number,
	h: number,
	r: number,
) {
	const radius = Math.max(0, Math.min(r, w / 2, h / 2));
	ctx.beginPath();
	ctx.roundRect(x, y, w, h, radius);
}

function formatDurationClock(sec?: number): string {
	if (!sec || !Number.isFinite(sec) || sec <= 0) return "0:00";
	const total = Math.max(1, Math.round(sec));
	const mins = Math.floor(total / 60);
	const secs = total % 60;
	return `${mins}:${String(secs).padStart(2, "0")}`;
}

function formatBytes(bytes?: number): string {
	if (!bytes || bytes <= 0) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function avatarFallbackColor(id: string): string {
	const palette = ["#5865f2", "#3ba55c", "#faa61a", "#ed4245", "#eb459e"];
	let hash = 0;
	for (let i = 0; i < id.length; i++) {
		hash = (hash * 31 + id.charCodeAt(i)) | 0;
	}
	return palette[Math.abs(hash) % palette.length]!;
}

async function drawCircularAvatar(
	ctx: SKRSContext2D,
	img: Image | null,
	fallbackName: string,
	fallbackId: string,
	x: number,
	y: number,
	size: number,
) {
	ctx.save();
	ctx.beginPath();
	ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
	ctx.closePath();
	ctx.clip();

	if (img) {
		ctx.drawImage(img, x, y, size, size);
	} else {
		ctx.fillStyle = avatarFallbackColor(fallbackId);
		ctx.fillRect(x, y, size, size);
		ctx.fillStyle = "#ffffff";
		ctx.font = `600 ${Math.round(size * 0.46)}px ${FONT_SANS}`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		const initial = (fallbackName.trim()[0] ?? "?").toUpperCase();
		ctx.fillText(initial, x + size / 2, y + size / 2 + 1);
	}
	ctx.restore();
}

type MeasuredPiece =
	| {
			kind: "word";
			text: string;
			width: number;
			pill?: "mention" | "code";
	  }
	| {
			kind: "emoji";
			name: string;
			img: Image | null;
			width: number;
	  }
	| { kind: "newline"; blockquote?: boolean };

interface LayoutLine {
	pieces: Exclude<MeasuredPiece, { kind: "newline" }>[];
	blockquote: boolean;
}

function breakLongWord(
	ctx: SKRSContext2D,
	word: string,
	maxWidth: number,
): string[] {
	if (ctx.measureText(word).width <= maxWidth) return [word];
	const chunks: string[] = [];
	let current = "";
	for (const ch of word) {
		const next = current + ch;
		if (current.length > 0 && ctx.measureText(next).width > maxWidth) {
			chunks.push(current);
			current = ch;
		} else {
			current = next;
		}
	}
	if (current) chunks.push(current);
	return chunks;
}

async function layoutRichTokens(
	ctx: SKRSContext2D,
	tokens: InlineToken[],
	fontSize: number,
	maxWidth: number,
): Promise<LayoutLine[]> {
	const emojiSize = Math.round(fontSize * 1.15);
	const emojiImages = new Map<string, Image | null>();
	for (const tok of tokens) {
		if (tok.type === "emoji" && !emojiImages.has(tok.id)) {
			emojiImages.set(tok.id, await safeLoadImage(tok.localPath));
		}
	}

	const lines: LayoutLine[] = [];
	let currentPieces: Exclude<MeasuredPiece, { kind: "newline" }>[] = [];
	let currentWidth = 0;
	let currentBlockquote = false;
	let atLineStart = true;

	const flushLine = (nextQuote = false) => {
		lines.push({ pieces: currentPieces, blockquote: currentBlockquote });
		currentPieces = [];
		currentWidth = 0;
		currentBlockquote = nextQuote;
		atLineStart = true;
	};

	const pushPiece = (piece: Exclude<MeasuredPiece, { kind: "newline" }>) => {
		const avail = currentBlockquote ? maxWidth - 18 : maxWidth;
		if (
			currentPieces.length > 0 &&
			currentWidth + piece.width > avail &&
			!(piece.kind === "word" && /^\s+$/.test(piece.text))
		) {
			// Trim trailing spaces on wrapped line
			while (
				currentPieces.length > 0 &&
				currentPieces[currentPieces.length - 1]?.kind === "word" &&
				/^\s+$/.test(
					(currentPieces[currentPieces.length - 1] as { text: string }).text,
				)
			) {
				currentPieces.pop();
			}
			lines.push({ pieces: currentPieces, blockquote: currentBlockquote });
			currentPieces = [];
			currentWidth = 0;
		}
		if (
			currentPieces.length === 0 &&
			piece.kind === "word" &&
			/^\s+$/.test(piece.text)
		) {
			return;
		}
		currentPieces.push(piece);
		currentWidth += piece.width;
		atLineStart = false;
	};

	for (const tok of tokens) {
		if (tok.type === "emoji") {
			const img = emojiImages.get(tok.id) ?? null;
			if (img) {
				pushPiece({
					kind: "emoji",
					name: tok.name,
					img,
					width: emojiSize + 4,
				});
			} else {
				ctx.font = `400 ${fontSize}px ${FONT_SANS}`;
				const fallback = `:${tok.name}:`;
				pushPiece({
					kind: "word",
					text: fallback,
					width: ctx.measureText(fallback).width,
				});
			}
			continue;
		}

		if (tok.type === "mention") {
			ctx.font = `500 ${fontSize}px ${FONT_SANS}`;
			const w = ctx.measureText(tok.text).width + 10;
			pushPiece({
				kind: "word",
				text: tok.text,
				width: w,
				pill: "mention",
			});
			continue;
		}

		if (tok.code) {
			const codeSize = Math.round(fontSize * 0.9);
			ctx.font = `400 ${codeSize}px ${FONT_MONO}`;
			const chunks = breakLongWord(ctx, tok.text, maxWidth - 24);
			for (const ch of chunks) {
				pushPiece({
					kind: "word",
					text: ch,
					width: ctx.measureText(ch).width + 12,
					pill: "code",
				});
			}
			continue;
		}

		// Plain text (may include newlines and "> " blockquotes)
		const rawLines = tok.text.split("\n");
		for (let l = 0; l < rawLines.length; l++) {
			if (l > 0) {
				flushLine(false);
			}
			let segment = rawLines[l]!;
			if (atLineStart && segment.startsWith("> ")) {
				currentBlockquote = true;
				segment = segment.slice(2);
			}
			ctx.font = `400 ${fontSize}px ${FONT_SANS}`;
			const parts = segment.match(/\S+|\s+/g) ?? [];
			for (const part of parts) {
				if (/^\s+$/.test(part)) {
					pushPiece({
						kind: "word",
						text: " ",
						width: ctx.measureText(" ").width,
					});
				} else {
					const broken = breakLongWord(ctx, part, maxWidth - 20);
					for (const b of broken) {
						pushPiece({
							kind: "word",
							text: b,
							width: ctx.measureText(b).width,
						});
					}
				}
			}
		}
	}

	if (currentPieces.length > 0 || lines.length === 0) {
		if (tokens.length > 0) {
			lines.push({ pieces: currentPieces, blockquote: currentBlockquote });
		}
	}

	return lines;
}

function drawRichLines(
	ctx: SKRSContext2D,
	lines: LayoutLine[],
	x: number,
	startY: number,
	fontSize: number,
	lineHeight: number,
	maxBottomY: number,
): number {
	let y = startY;
	const emojiSize = Math.round(fontSize * 1.15);

	for (let i = 0; i < lines.length; i++) {
		if (y + lineHeight > maxBottomY) {
			ctx.font = `400 ${fontSize}px ${FONT_SANS}`;
			ctx.fillStyle = COLORS.textMuted;
			ctx.textAlign = "left";
			ctx.textBaseline = "alphabetic";
			ctx.fillText("…", x, y);
			return y + Math.round(lineHeight * 0.5);
		}

		const line = lines[i]!;
		let cursorX = x;
		if (line.blockquote) {
			ctx.fillStyle = COLORS.replySpine;
			drawRoundedRect(ctx, x, y - fontSize + 2, 4, lineHeight - 2, 2);
			ctx.fill();
			cursorX += 16;
		}

		ctx.textAlign = "left";
		ctx.textBaseline = "alphabetic";

		for (const piece of line.pieces) {
			if (piece.kind === "emoji" && piece.img) {
				ctx.drawImage(
					piece.img,
					cursorX + 2,
					y - emojiSize + 4,
					emojiSize,
					emojiSize,
				);
				cursorX += piece.width;
			} else if (piece.kind === "word") {
				if (piece.pill === "mention") {
					ctx.fillStyle = COLORS.mentionBg;
					drawRoundedRect(
						ctx,
						cursorX,
						y - fontSize - 1,
						piece.width,
						fontSize + 7,
						4,
					);
					ctx.fill();
					ctx.font = `500 ${fontSize}px ${FONT_SANS}`;
					ctx.fillStyle = COLORS.mentionText;
					ctx.fillText(piece.text, cursorX + 5, y);
				} else if (piece.pill === "code") {
					const codeSize = Math.round(fontSize * 0.9);
					ctx.fillStyle = COLORS.codeBg;
					drawRoundedRect(
						ctx,
						cursorX,
						y - fontSize - 1,
						piece.width,
						fontSize + 7,
						4,
					);
					ctx.fill();
					ctx.font = `400 ${codeSize}px ${FONT_MONO}`;
					ctx.fillStyle = COLORS.codeText;
					ctx.fillText(piece.text, cursorX + 6, y - 1);
				} else {
					ctx.font = `400 ${fontSize}px ${FONT_SANS}`;
					ctx.fillStyle = COLORS.textPrimary;
					ctx.fillText(piece.text, cursorX, y);
				}
				cursorX += piece.width;
			}
		}

		y += lineHeight;
	}

	return y;
}

function wrapPlainText(
	ctx: SKRSContext2D,
	text: string,
	maxWidth: number,
	maxLines: number,
): string[] {
	const out: string[] = [];
	for (const para of text.split("\n")) {
		const words = para.split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			out.push("");
			if (out.length >= maxLines) return out.slice(0, maxLines);
			continue;
		}
		let current = "";
		for (const w of words) {
			const candidate = current ? `${current} ${w}` : w;
			if (current && ctx.measureText(candidate).width > maxWidth) {
				out.push(current);
				if (out.length >= maxLines) {
					out[maxLines - 1] = `${out[maxLines - 1]}…`;
					return out;
				}
				current = w;
			} else {
				current = candidate;
			}
		}
		if (current) {
			out.push(current);
			if (out.length >= maxLines) return out.slice(0, maxLines);
		}
	}
	return out;
}

function drawEmbedCard(
	ctx: SKRSContext2D,
	embed: CapturedEmbed,
	x: number,
	y: number,
	maxWidth: number,
	maxBottomY: number,
): number {
	const availH = maxBottomY - y;
	if (availH < 64) return y;

	const padX = 16;
	const innerW = Math.min(640, maxWidth) - padX * 2 - 4;
	const linesToDraw: {
		text: string;
		font: string;
		color: string;
		lineH: number;
	}[] = [];

	if (embed.authorName) {
		linesToDraw.push({
			text: embed.authorName,
			font: `600 14px ${FONT_SANS}`,
			color: COLORS.textHeading,
			lineH: 20,
		});
	}
	if (embed.title) {
		ctx.font = `600 17px ${FONT_SANS}`;
		for (const l of wrapPlainText(ctx, embed.title, innerW, 2)) {
			linesToDraw.push({
				text: l,
				font: `600 17px ${FONT_SANS}`,
				color: COLORS.link,
				lineH: 23,
			});
		}
	}
	if (embed.description) {
		ctx.font = `400 15px ${FONT_SANS}`;
		for (const l of wrapPlainText(ctx, embed.description, innerW, 5)) {
			linesToDraw.push({
				text: l,
				font: `400 15px ${FONT_SANS}`,
				color: COLORS.textPrimary,
				lineH: 21,
			});
		}
	}
	for (const field of embed.fields.slice(0, 4)) {
		linesToDraw.push({
			text: field.name,
			font: `600 14px ${FONT_SANS}`,
			color: COLORS.textHeading,
			lineH: 19,
		});
		ctx.font = `400 14px ${FONT_SANS}`;
		for (const l of wrapPlainText(ctx, field.value, innerW, 2)) {
			linesToDraw.push({
				text: l,
				font: `400 14px ${FONT_SANS}`,
				color: COLORS.textSecondary,
				lineH: 19,
			});
		}
	}
	if (embed.footerText) {
		linesToDraw.push({
			text: embed.footerText,
			font: `400 12px ${FONT_SANS}`,
			color: COLORS.textMuted,
			lineH: 18,
		});
	}

	let totalH = 22;
	const fitted: typeof linesToDraw = [];
	for (const item of linesToDraw) {
		if (totalH + item.lineH > availH) break;
		fitted.push(item);
		totalH += item.lineH;
	}
	if (fitted.length === 0) return y;

	const cardW = Math.min(640, maxWidth);
	ctx.fillStyle = COLORS.cardBg;
	drawRoundedRect(ctx, x, y, cardW, totalH, 6);
	ctx.fill();

	// Left accent stripe
	ctx.save();
	drawRoundedRect(ctx, x, y, cardW, totalH, 6);
	ctx.clip();
	ctx.fillStyle =
		embed.color && embed.color !== "#000000" ? embed.color : COLORS.blurple;
	ctx.fillRect(x, y, 4, totalH);
	ctx.restore();

	let cursorY = y + 12;
	ctx.textAlign = "left";
	ctx.textBaseline = "top";
	for (const item of fitted) {
		ctx.font = item.font;
		ctx.fillStyle = item.color;
		ctx.fillText(item.text, x + 4 + padX, cursorY);
		cursorY += item.lineH;
	}

	return y + totalH + 10;
}

function drawVoiceOrAudioCard(
	ctx: SKRSContext2D,
	media: CapturedMedia,
	x: number,
	y: number,
	maxWidth: number,
): number {
	const cardW = Math.min(520, maxWidth);
	const cardH = 82;

	ctx.fillStyle = COLORS.cardBg;
	drawRoundedRect(ctx, x, y, cardW, cardH, 16);
	ctx.fill();

	// Blurple circular play button
	const btnX = x + 18;
	const btnY = y + 19;
	const btnSize = 44;
	ctx.fillStyle = COLORS.blurple;
	ctx.beginPath();
	ctx.arc(btnX + btnSize / 2, btnY + btnSize / 2, btnSize / 2, 0, Math.PI * 2);
	ctx.fill();

	// White play triangle
	ctx.fillStyle = "#ffffff";
	ctx.beginPath();
	ctx.moveTo(btnX + 18, btnY + 13);
	ctx.lineTo(btnX + 18, btnY + 31);
	ctx.lineTo(btnX + 32, btnY + 22);
	ctx.closePath();
	ctx.fill();

	// Waveform bars
	const bars =
		media.waveform && media.waveform.length > 0
			? media.waveform
			: Array.from(
					{ length: 44 },
					(_, i) => 0.2 + 0.65 * Math.abs(Math.sin(i * 0.45 + 1.1)),
				);
	const waveStartX = btnX + btnSize + 16;
	const durationText = formatDurationClock(media.durationSec);
	ctx.font = `600 15px ${FONT_MONO}`;
	const durWidth = ctx.measureText(durationText).width;
	const waveAvailW = cardW - (waveStartX - x) - durWidth - 36;
	const barCount = Math.min(bars.length, Math.max(16, Math.floor(waveAvailW / 6)));
	const step = waveAvailW / barCount;

	for (let i = 0; i < barCount; i++) {
		const amp = bars[Math.floor((i / barCount) * bars.length)] ?? 0.3;
		const barH = Math.max(5, Math.round(amp * 38));
		const bx = waveStartX + i * step;
		const by = y + (cardH - barH) / 2;
		ctx.fillStyle = COLORS.blurple;
		drawRoundedRect(ctx, bx, by, 3.5, barH, 2);
		ctx.fill();
	}

	// Duration label
	ctx.fillStyle = COLORS.textSecondary;
	ctx.font = `600 15px ${FONT_MONO}`;
	ctx.textAlign = "right";
	ctx.textBaseline = "middle";
	ctx.fillText(durationText, x + cardW - 18, y + cardH / 2);

	// Label below card for non-voice audio files
	if (media.kind === "audio") {
		ctx.fillStyle = COLORS.textMuted;
		ctx.font = `400 13px ${FONT_SANS}`;
		ctx.textAlign = "left";
		ctx.textBaseline = "top";
		ctx.fillText(media.originalName, x + 4, y + cardH + 6);
		return y + cardH + 26;
	}

	return y + cardH + 10;
}

function drawFileAttachmentCards(
	ctx: SKRSContext2D,
	files: CapturedMedia[],
	x: number,
	y: number,
	maxWidth: number,
	maxBottomY: number,
): number {
	let cursorY = y;
	for (const file of files) {
		if (cursorY + 56 > maxBottomY) break;
		const cardW = Math.min(440, maxWidth);
		ctx.fillStyle = COLORS.cardBg;
		drawRoundedRect(ctx, x, cursorY, cardW, 52, 8);
		ctx.fill();

		// File badge
		ctx.fillStyle = COLORS.replySpine;
		drawRoundedRect(ctx, x + 12, cursorY + 10, 28, 32, 4);
		ctx.fill();

		ctx.fillStyle = COLORS.link;
		ctx.font = `500 15px ${FONT_SANS}`;
		ctx.textAlign = "left";
		ctx.textBaseline = "top";
		ctx.fillText(file.originalName.slice(0, 42), x + 52, cursorY + 10);

		const sizeStr = formatBytes(file.size);
		if (sizeStr) {
			ctx.fillStyle = COLORS.textMuted;
			ctx.font = `400 12px ${FONT_SANS}`;
			ctx.fillText(sizeStr, x + 52, cursorY + 30);
		}
		cursorY += 60;
	}
	return cursorY;
}

async function drawStaticVisuals(
	ctx: SKRSContext2D,
	visuals: CapturedMedia[],
	x: number,
	y: number,
	maxWidth: number,
	maxBottomY: number,
): Promise<void> {
	const availH = maxBottomY - y;
	if (availH < 60 || visuals.length === 0) return;

	const loaded: { media: CapturedMedia; img: Image | null }[] = [];
	for (const v of visuals.slice(0, 4)) {
		loaded.push({ media: v, img: await safeLoadImage(v.localPath) });
	}

	const validImgs = loaded.filter(
		(item): item is { media: CapturedMedia; img: Image } => item.img !== null,
	);
	if (validImgs.length === 0) {
		drawFileAttachmentCards(ctx, visuals, x, y, maxWidth, maxBottomY);
		return;
	}

	if (validImgs.length === 1) {
		const { media, img } = validImgs[0]!;
		const capW = media.kind === "sticker" ? Math.min(180, maxWidth) : maxWidth;
		const capH = media.kind === "sticker" ? Math.min(180, availH) : availH;
		const scale = Math.min(capW / img.width, capH / img.height, 2);
		const drawW = Math.max(1, Math.round(img.width * scale));
		const drawH = Math.max(1, Math.round(img.height * scale));

		ctx.save();
		drawRoundedRect(ctx, x, y, drawW, drawH, 8);
		ctx.clip();
		ctx.fillStyle = COLORS.mediaFrameBg;
		ctx.fillRect(x, y, drawW, drawH);
		ctx.drawImage(img, x, y, drawW, drawH);
		ctx.restore();
		return;
	}

	// 2 to 4 images: Discord-style 2-column grid
	const gap = 8;
	const cols = 2;
	const rows = validImgs.length <= 2 ? 1 : 2;
	const cellW = Math.floor((Math.min(820, maxWidth) - gap) / cols);
	const cellH = Math.floor((availH - (rows - 1) * gap) / rows);

	for (let i = 0; i < validImgs.length; i++) {
		const { img } = validImgs[i]!;
		const col = i % cols;
		const row = Math.floor(i / cols);
		const cx = x + col * (cellW + gap);
		const cy = y + row * (cellH + gap);

		ctx.save();
		drawRoundedRect(ctx, cx, cy, cellW, cellH, 8);
		ctx.clip();
		ctx.fillStyle = COLORS.mediaFrameBg;
		ctx.fillRect(cx, cy, cellW, cellH);

		// Fit inside cell preserving aspect ratio (contain so nothing important crops)
		const scale = Math.min(cellW / img.width, cellH / img.height);
		const dw = Math.round(img.width * scale);
		const dh = Math.round(img.height * scale);
		const dx = cx + Math.round((cellW - dw) / 2);
		const dy = cy + Math.round((cellH - dh) / 2);
		ctx.drawImage(img, dx, dy, dw, dh);
		ctx.restore();
	}
}

function computeVideoOverlayBox(
	media: CapturedMedia,
	x: number,
	y: number,
	maxWidth: number,
	maxBottomY: number,
): VideoOverlayBox {
	const availW = Math.max(160, maxWidth);
	const availH = Math.max(120, maxBottomY - y);

	const srcW = media.width && media.width > 0 ? media.width : 16;
	const srcH = media.height && media.height > 0 ? media.height : 9;
	const scale = Math.min(availW / srcW, availH / srcH, 1.5);

	const width = Math.max(120, even(Math.min(availW, srcW * scale)));
	const height = Math.max(90, even(Math.min(availH, srcH * scale)));

	return {
		x: even(x),
		y: even(y),
		width,
		height,
	};
}

export async function renderDiscordSlide(
	spec: SlideRenderSpec,
): Promise<SlideRenderResult> {
	const canvas: Canvas = createCanvas(SLIDE_WIDTH, SLIDE_HEIGHT);
	const ctx = canvas.getContext("2d");
	const { message } = spec;

	// 1. Discord dark background
	ctx.fillStyle = COLORS.bg;
	ctx.fillRect(0, 0, SLIDE_WIDTH, SLIDE_HEIGHT);

	// 2. Top Discord channel header bar
	const topBarH = 48;
	ctx.fillStyle = COLORS.topBar;
	ctx.fillRect(0, 0, SLIDE_WIDTH, topBarH);
	ctx.fillStyle = COLORS.topBarBorder;
	ctx.fillRect(0, topBarH, SLIDE_WIDTH, 1);

	ctx.font = `600 20px ${FONT_SANS}`;
	ctx.fillStyle = COLORS.textMuted;
	ctx.textAlign = "left";
	ctx.textBaseline = "middle";
	ctx.fillText("#", 36, topBarH / 2);

	ctx.font = `600 17px ${FONT_SANS}`;
	ctx.fillStyle = COLORS.textHeading;
	ctx.fillText(message.channelName ?? "chat", 56, topBarH / 2);

	const counterText = spec.subSlideLabel
		? `${message.index} / ${spec.totalMessages} (${spec.subSlideLabel})`
		: `${message.index} / ${spec.totalMessages}`;
	ctx.font = `500 14px ${FONT_SANS}`;
	ctx.fillStyle = COLORS.textMuted;
	ctx.textAlign = "right";
	ctx.fillText(counterText, SLIDE_WIDTH - 36, topBarH / 2);

	// Layout coordinates
	const avatarX = 48;
	const avatarSize = 52;
	const contentX = avatarX + avatarSize + 20;
	const contentMaxW = SLIDE_WIDTH - contentX - 56;
	let cursorY = topBarH + 28;

	// 3. Reply preview header (if replying to another message)
	if (message.replyTo) {
		const spineStartX = avatarX + avatarSize / 2;
		const spineTopY = cursorY + 11;
		const spineBottomY = cursorY + 34;

		ctx.strokeStyle = COLORS.replySpine;
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.moveTo(spineStartX, spineBottomY);
		ctx.lineTo(spineStartX, spineTopY + 6);
		ctx.quadraticCurveTo(spineStartX, spineTopY, spineStartX + 6, spineTopY);
		ctx.lineTo(contentX - 8, spineTopY);
		ctx.stroke();

		const replyAvatar = await safeLoadImage(message.replyTo.authorAvatarPath);
		await drawCircularAvatar(
			ctx,
			replyAvatar,
			message.replyTo.authorName,
			message.replyTo.messageId,
			contentX,
			cursorY + 2,
			18,
		);

		let rx = contentX + 24;
		ctx.font = `600 15px ${FONT_SANS}`;
		ctx.fillStyle = message.replyTo.authorColor;
		ctx.textAlign = "left";
		ctx.textBaseline = "middle";
		const rAuthor = `@${message.replyTo.authorName}`;
		ctx.fillText(rAuthor, rx, spineTopY);
		rx += ctx.measureText(rAuthor).width + 8;

		ctx.font = `400 15px ${FONT_SANS}`;
		ctx.fillStyle = COLORS.textSecondary;
		ctx.fillText(message.replyTo.snippet, rx, spineTopY);

		cursorY += 34;
	}

	// 4. Author avatar + username + APP badge + timestamp
	const authorAvatar = await safeLoadImage(message.authorAvatarPath);
	await drawCircularAvatar(
		ctx,
		authorAvatar,
		message.authorName,
		message.authorId,
		avatarX,
		cursorY,
		avatarSize,
	);

	let headerX = contentX;
	const headerBaselineY = cursorY + 21;
	ctx.font = `600 22px ${FONT_SANS}`;
	ctx.fillStyle = message.authorColor;
	ctx.textAlign = "left";
	ctx.textBaseline = "alphabetic";
	ctx.fillText(message.authorName, headerX, headerBaselineY);
	headerX += ctx.measureText(message.authorName).width + 10;

	if (message.isBot) {
		ctx.fillStyle = COLORS.blurple;
		drawRoundedRect(ctx, headerX, headerBaselineY - 17, 42, 20, 4);
		ctx.fill();
		ctx.font = `700 12px ${FONT_SANS}`;
		ctx.fillStyle = "#ffffff";
		ctx.textAlign = "center";
		ctx.fillText("APP", headerX + 21, headerBaselineY - 3);
		ctx.textAlign = "left";
		headerX += 52;
	}

	ctx.font = `400 14px ${FONT_SANS}`;
	ctx.fillStyle = COLORS.textMuted;
	ctx.fillText(message.formattedTime, headerX, headerBaselineY - 1);

	let bodyY = cursorY + 52;
	const slideBottomLimit = SLIDE_HEIGHT - 28;

	const hasVisualMedia =
		spec.mode.kind === "video" ||
		spec.mode.kind === "audio" ||
		(spec.mode.kind === "static" &&
			(spec.mode.visuals.length > 0 || spec.mode.files.length > 0));

	const reservedMediaHeight =
		spec.mode.kind === "video"
			? 290
			: spec.mode.kind === "audio"
				? 120
				: spec.mode.visuals.length > 0
					? 270
					: spec.mode.files.length > 0
						? 80
						: 0;

	const maxTextAndEmbedBottom = hasVisualMedia
		? Math.max(bodyY + 90, slideBottomLimit - reservedMediaHeight)
		: slideBottomLimit;

	// 5. Message text content (auto-shrink slightly if long)
	if (message.tokens.length > 0 && message.cleanContent.trim().length > 0) {
		const isLong = message.cleanContent.length > 320;
		const fontSize = isLong ? 18 : 22;
		const lineHeight = isLong ? 25 : 31;

		const lines = await layoutRichTokens(
			ctx,
			message.tokens,
			fontSize,
			contentMaxW,
		);
		bodyY = drawRichLines(
			ctx,
			lines,
			contentX,
			bodyY,
			fontSize,
			lineHeight,
			maxTextAndEmbedBottom,
		);
		bodyY += 4;
	} else {
		bodyY -= 14;
	}

	// 6. Embeds
	for (const emb of message.embeds) {
		if (bodyY + 68 > maxTextAndEmbedBottom) break;
		bodyY = drawEmbedCard(
			ctx,
			emb,
			contentX,
			bodyY,
			contentMaxW,
			maxTextAndEmbedBottom,
		);
	}

	// 7. Media section
	const mediaTopY = Math.max(bodyY + 6, cursorY + 38);
	let videoBox: VideoOverlayBox | undefined;

	if (spec.mode.kind === "audio") {
		drawVoiceOrAudioCard(
			ctx,
			spec.mode.media,
			contentX,
			mediaTopY,
			contentMaxW,
		);
	} else if (spec.mode.kind === "video") {
		videoBox = computeVideoOverlayBox(
			spec.mode.media,
			contentX,
			mediaTopY,
			contentMaxW,
			slideBottomLimit,
		);
		ctx.fillStyle = COLORS.mediaFrameBg;
		drawRoundedRect(
			ctx,
			videoBox.x,
			videoBox.y,
			videoBox.width,
			videoBox.height,
			8,
		);
		ctx.fill();
	} else {
		let nextY = mediaTopY;
		if (spec.mode.files.length > 0) {
			nextY = drawFileAttachmentCards(
				ctx,
				spec.mode.files,
				contentX,
				nextY,
				contentMaxW,
				spec.mode.visuals.length > 0
					? Math.max(nextY + 60, slideBottomLimit - 220)
					: slideBottomLimit,
			);
		}
		if (spec.mode.visuals.length > 0) {
			await drawStaticVisuals(
				ctx,
				spec.mode.visuals,
				contentX,
				nextY,
				contentMaxW,
				slideBottomLimit,
			);
		}
	}

	const pngBytes = new Uint8Array(await canvas.encode("png"));
	return { pngBytes, videoBox };
}
