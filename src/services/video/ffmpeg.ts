import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../../config";
import { logger } from "../../logger";
import {
	renderDiscordSlide,
	type SlideRenderSpec,
	type VideoOverlayBox,
} from "./renderSlide";
import type { CapturedMedia, CapturedMessage } from "./types";

export interface BuildVideoOptions {
	workDir: string;
	minSlideSeconds: number;
	outputPath?: string;
	maxBytes?: number;
	onProgress?: (done: number, total: number) => void;
}

interface PlannedSegment {
	spec: SlideRenderSpec;
	durationSec: number;
}

function planMessageSegments(
	messages: CapturedMessage[],
	minSlideSeconds: number,
): PlannedSegment[] {
	const segments: PlannedSegment[] = [];
	const totalMessages = messages.length;

	for (const msg of messages) {
		const playable = msg.media.filter(
			(m) =>
				(m.kind === "video" ||
					m.kind === "gif" ||
					m.kind === "voice" ||
					m.kind === "audio") &&
				Boolean(m.localPath),
		);
		const staticVisuals = msg.media.filter(
			(m) =>
				(m.kind === "image" || m.kind === "sticker") && Boolean(m.localPath),
		);
		const files = msg.media.filter(
			(m) =>
				m.kind === "file" ||
				(!m.localPath && m.kind !== "voice" && m.kind !== "audio"),
		);

		const visualFloor =
			staticVisuals.length > 1
				? Math.max(msg.readingDurationSec, staticVisuals.length * 1.75)
				: msg.readingDurationSec;

		if (playable.length === 0) {
			segments.push({
				spec: {
					message: msg,
					totalMessages,
					mode: { kind: "static", visuals: staticVisuals, files },
				},
				durationSec: Math.max(minSlideSeconds, visualFloor),
			});
			continue;
		}

		const subSegments: {
			mode: SlideRenderSpec["mode"];
			durationSec: number;
		}[] = [];

		if (
			staticVisuals.length > 0 &&
			playable.some((p) => p.kind === "video" || p.kind === "gif")
		) {
			subSegments.push({
				mode: { kind: "static", visuals: staticVisuals, files },
				durationSec: Math.max(minSlideSeconds, visualFloor),
			});
		}

		for (const item of playable) {
			const mediaDur = item.durationSec ?? minSlideSeconds;
			const baseFloor =
				subSegments.length === 0 ? visualFloor : minSlideSeconds;
			const dur = Math.max(minSlideSeconds, baseFloor, mediaDur);

			if (item.kind === "voice" || item.kind === "audio") {
				subSegments.push({
					mode: { kind: "audio", media: item },
					durationSec: dur,
				});
			} else {
				subSegments.push({
					mode: { kind: "video", media: item },
					durationSec: dur,
				});
			}
		}

		for (const [i, sub] of subSegments.entries()) {
			segments.push({
				spec: {
					message: msg,
					totalMessages,
					subSlideLabel:
						subSegments.length > 1
							? `part ${i + 1}/${subSegments.length}`
							: undefined,
					mode: sub.mode,
				},
				durationSec: sub.durationSec,
			});
		}
	}

	return segments;
}

async function runFfmpeg(args: string[], cwd?: string): Promise<void> {
	const proc = Bun.spawn(
		[config.video.ffmpegPath, "-hide_banner", "-loglevel", "error", ...args],
		{
			cwd,
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const stderr = await new Response(proc.stderr).text();
	const code = await proc.exited;
	if (code !== 0) {
		throw new Error(`ffmpeg exited with code ${code}: ${stderr.trim()}`);
	}
}

async function encodeStaticSegment(
	slidePngPath: string,
	durationSec: number,
	outTsPath: string,
): Promise<void> {
	const dur = durationSec.toFixed(3);
	await runFfmpeg([
		"-y",
		"-loop",
		"1",
		"-framerate",
		"30",
		"-t",
		dur,
		"-i",
		slidePngPath,
		"-f",
		"lavfi",
		"-t",
		dur,
		"-i",
		"anullsrc=channel_layout=stereo:sample_rate=48000",
		"-map",
		"0:v:0",
		"-map",
		"1:a:0",
		"-t",
		dur,
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"23",
		"-tune",
		"stillimage",
		"-pix_fmt",
		"yuv420p",
		"-r",
		"30",
		"-fps_mode",
		"cfr",
		"-c:a",
		"aac",
		"-b:a",
		"128k",
		"-ar",
		"48000",
		"-ac",
		"2",
		"-f",
		"mpegts",
		outTsPath,
	]);
}

async function encodeAudioSegment(
	slidePngPath: string,
	audioPath: string,
	durationSec: number,
	outTsPath: string,
): Promise<void> {
	const dur = durationSec.toFixed(3);
	await runFfmpeg([
		"-y",
		"-loop",
		"1",
		"-framerate",
		"30",
		"-t",
		dur,
		"-i",
		slidePngPath,
		"-i",
		audioPath,
		"-filter_complex",
		`[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${dur}[aout]`,
		"-map",
		"0:v:0",
		"-map",
		"[aout]",
		"-t",
		dur,
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"23",
		"-tune",
		"stillimage",
		"-pix_fmt",
		"yuv420p",
		"-r",
		"30",
		"-fps_mode",
		"cfr",
		"-c:a",
		"aac",
		"-b:a",
		"128k",
		"-ar",
		"48000",
		"-ac",
		"2",
		"-f",
		"mpegts",
		outTsPath,
	]);
}

async function encodeVideoSegment(
	slidePngPath: string,
	media: CapturedMedia,
	box: VideoOverlayBox,
	durationSec: number,
	outTsPath: string,
): Promise<void> {
	const dur = durationSec.toFixed(3);
	const mediaPath = media.localPath;
	if (!mediaPath) throw new Error("Missing localPath for video segment");
	const loopArgs = media.kind === "gif" ? ["-stream_loop", "-1"] : [];

	const vFilter = [
		`[1:v]scale=w=${box.width}:h=${box.height}:force_original_aspect_ratio=decrease`,
		`pad=${box.width}:${box.height}:(ow-iw)/2:(oh-ih)/2:color=#1e1f22`,
		"setsar=1",
		"fps=30",
		`tpad=stop_mode=clone:stop_duration=${dur}[vid]`,
	].join(",");

	const overlayFilter = `[0:v][vid]overlay=${box.x}:${box.y}:shortest=1,format=yuv420p[vout]`;

	if (media.hasAudio) {
		const aFilter = `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${dur}[aout]`;
		await runFfmpeg([
			"-y",
			"-loop",
			"1",
			"-framerate",
			"30",
			"-t",
			dur,
			"-i",
			slidePngPath,
			...loopArgs,
			"-i",
			mediaPath,
			"-filter_complex",
			`${vFilter};${overlayFilter};${aFilter}`,
			"-map",
			"[vout]",
			"-map",
			"[aout]",
			"-t",
			dur,
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-crf",
			"23",
			"-pix_fmt",
			"yuv420p",
			"-r",
			"30",
			"-fps_mode",
			"cfr",
			"-c:a",
			"aac",
			"-b:a",
			"128k",
			"-ar",
			"48000",
			"-ac",
			"2",
			"-f",
			"mpegts",
			outTsPath,
		]);
	} else {
		await runFfmpeg([
			"-y",
			"-loop",
			"1",
			"-framerate",
			"30",
			"-t",
			dur,
			"-i",
			slidePngPath,
			...loopArgs,
			"-i",
			mediaPath,
			"-f",
			"lavfi",
			"-t",
			dur,
			"-i",
			"anullsrc=channel_layout=stereo:sample_rate=48000",
			"-filter_complex",
			`${vFilter};${overlayFilter}`,
			"-map",
			"[vout]",
			"-map",
			"2:a:0",
			"-t",
			dur,
			"-c:v",
			"libx264",
			"-preset",
			"veryfast",
			"-crf",
			"23",
			"-pix_fmt",
			"yuv420p",
			"-r",
			"30",
			"-fps_mode",
			"cfr",
			"-c:a",
			"aac",
			"-b:a",
			"128k",
			"-ar",
			"48000",
			"-ac",
			"2",
			"-f",
			"mpegts",
			outTsPath,
		]);
	}
}

export async function buildConversationVideo(
	messages: CapturedMessage[],
	opts: BuildVideoOptions,
): Promise<{ videoPath: string; sizeBytes: number; segmentCount: number }> {
	const slidesDir = join(opts.workDir, "slides");
	const segmentsDir = join(opts.workDir, "segments");
	await Promise.all([
		mkdir(slidesDir, { recursive: true }),
		mkdir(segmentsDir, { recursive: true }),
	]);

	const planned = planMessageSegments(messages, opts.minSlideSeconds);
	const tsFiles: string[] = [];

	for (const [i, seg] of planned.entries()) {
		const tag = String(i + 1).padStart(4, "0");
		const pngPath = join(slidesDir, `slide_${tag}.png`);
		const tsName = `seg_${tag}.ts`;
		const tsPath = join(segmentsDir, tsName);

		const rendered = await renderDiscordSlide(seg.spec);
		await Bun.write(pngPath, rendered.pngBytes);

		try {
			if (seg.spec.mode.kind === "audio" && seg.spec.mode.media.localPath) {
				await encodeAudioSegment(
					pngPath,
					seg.spec.mode.media.localPath,
					seg.durationSec,
					tsPath,
				);
			} else if (
				seg.spec.mode.kind === "video" &&
				seg.spec.mode.media.localPath &&
				rendered.videoBox
			) {
				await encodeVideoSegment(
					pngPath,
					seg.spec.mode.media,
					rendered.videoBox,
					seg.durationSec,
					tsPath,
				);
			} else {
				await encodeStaticSegment(pngPath, seg.durationSec, tsPath);
			}
		} catch (err) {
			// If an exotic/corrupt attachment fails to decode in ffmpeg, fall back to
			// a silent static slide rather than failing the whole render.
			logger.warn(
				{ err, messageId: seg.spec.message.id },
				"Falling back to static slide after media encode failure",
			);
			await encodeStaticSegment(pngPath, seg.durationSec, tsPath);
		}

		tsFiles.push(tsName);
		opts.onProgress?.(i + 1, planned.length);
	}

	const concatListPath = join(segmentsDir, "concat.txt");
	const concatBody = tsFiles.map((name) => `file '${name}'`).join("\n");
	await Bun.write(concatListPath, concatBody);

	const outputPath = opts.outputPath ?? join(opts.workDir, "conversation.mp4");
	await runFfmpeg(
		[
			"-y",
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			"concat.txt",
			"-c",
			"copy",
			"-bsf:a",
			"aac_adtstoasc",
			"-movflags",
			"+faststart",
			outputPath,
		],
		segmentsDir,
	);

	const fileStats = await stat(outputPath);

	// If slightly over the upload threshold and no external files server is
	// configured, attempt a compact 540p re-encode so Discord accepts it.
	if (
		opts.maxBytes &&
		fileStats.size > opts.maxBytes &&
		fileStats.size <= opts.maxBytes * 3.5 &&
		!config.web.filesApiKey
	) {
		const compactPath = join(opts.workDir, "conversation_compact.mp4");
		try {
			await runFfmpeg([
				"-y",
				"-i",
				outputPath,
				"-vf",
				"scale=960:540",
				"-c:v",
				"libx264",
				"-preset",
				"veryfast",
				"-crf",
				"29",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				"-b:a",
				"96k",
				"-movflags",
				"+faststart",
				compactPath,
			]);
			const compactStats = await stat(compactPath);
			if (compactStats.size < fileStats.size) {
				return {
					videoPath: compactPath,
					sizeBytes: compactStats.size,
					segmentCount: planned.length,
				};
			}
		} catch (err) {
			logger.warn({ err }, "Compact re-encode failed, keeping original video");
		}
	}

	return {
		videoPath: outputPath,
		sizeBytes: fileStats.size,
		segmentCount: planned.length,
	};
}
