export type MediaKind =
	| "image"
	| "gif"
	| "video"
	| "voice"
	| "audio"
	| "sticker"
	| "file";

export interface CapturedMedia {
	kind: MediaKind;
	url: string;
	originalName: string;
	archiveName: string;
	localPath?: string;
	contentType?: string;
	size?: number;
	width?: number;
	height?: number;
	durationSec?: number;
	hasAudio?: boolean;
	waveform?: number[];
}

export interface CapturedEmbedField {
	name: string;
	value: string;
	inline?: boolean;
}

export interface CapturedEmbed {
	authorName?: string;
	title?: string;
	description?: string;
	footerText?: string;
	color?: string;
	fields: CapturedEmbedField[];
}

export interface CapturedReply {
	messageId: string;
	authorName: string;
	authorColor: string;
	authorAvatarUrl?: string;
	authorAvatarPath?: string;
	snippet: string;
}

export type InlineToken =
	| { type: "text"; text: string; code?: boolean }
	| { type: "mention"; text: string }
	| {
			type: "emoji";
			name: string;
			id: string;
			url: string;
			localPath?: string;
	  };

export interface CapturedMessage {
	id: string;
	index: number;
	channelId: string;
	channelName?: string;
	guildId?: string;
	authorId: string;
	authorName: string;
	authorHandle: string;
	authorColor: string;
	authorAvatarUrl: string;
	authorAvatarPath?: string;
	isBot: boolean;
	createdTimestamp: number;
	formattedTime: string;
	isoTime: string;
	rawContent: string;
	cleanContent: string;
	tokens: InlineToken[];
	wordCount: number;
	readingDurationSec: number;
	totalDurationSec: number;
	startOffsetSec: number;
	endOffsetSec: number;
	replyTo: CapturedReply | null;
	embeds: CapturedEmbed[];
	media: CapturedMedia[];
}

export interface MessageRef {
	messageId: string;
	channelId?: string;
	guildId?: string;
}

export interface CaptureOptions {
	secondsPerWord: number;
	minSlideSeconds: number;
	workDir: string;
	probe?: (path: string) => Promise<MediaProbeResult | null>;
}

export interface MediaProbeResult {
	durationSec?: number;
	hasVideo: boolean;
	hasAudio: boolean;
	width?: number;
	height?: number;
}
