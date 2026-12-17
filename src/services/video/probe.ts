import { config } from "../../config";
import type { MediaProbeResult } from "./types";

interface FfprobeStream {
	codec_type?: string;
	width?: number;
	height?: number;
	duration?: string;
}

interface FfprobeFormat {
	duration?: string;
}

interface FfprobeOutput {
	streams?: FfprobeStream[];
	format?: FfprobeFormat;
}

export function isFfmpegAvailable(): boolean {
	try {
		const res = Bun.spawnSync([config.video.ffmpegPath, "-version"], {
			stdout: "ignore",
			stderr: "ignore",
		});
		return res.exitCode === 0;
	} catch {
		return false;
	}
}

export async function probeMediaFile(
	filePath: string,
): Promise<MediaProbeResult | null> {
	try {
		const proc = Bun.spawn(
			[
				config.video.ffprobePath,
				"-v",
				"quiet",
				"-print_format",
				"json",
				"-show_format",
				"-show_streams",
				filePath,
			],
			{
				stdout: "pipe",
				stderr: "ignore",
			},
		);
		const stdout = await new Response(proc.stdout).text();
		const code = await proc.exited;
		if (code !== 0 || !stdout.trim()) return null;

		const parsed = JSON.parse(stdout) as FfprobeOutput;
		const streams = parsed.streams ?? [];
		const videoStream = streams.find((s) => s.codec_type === "video");
		const audioStream = streams.find((s) => s.codec_type === "audio");

		const rawDuration =
			parsed.format?.duration ??
			videoStream?.duration ??
			audioStream?.duration;
		const parsedDuration = rawDuration ? Number.parseFloat(rawDuration) : NaN;
		const durationSec =
			Number.isFinite(parsedDuration) && parsedDuration > 0
				? parsedDuration
				: undefined;

		return {
			durationSec,
			hasVideo: Boolean(videoStream),
			hasAudio: Boolean(audioStream),
			width: videoStream?.width,
			height: videoStream?.height,
		};
	} catch {
		return null;
	}
}
