import { beforeEach, describe, expect, test } from "bun:test";
import type { ChatInputCommandInteraction } from "discord.js";
import { execute as vcExecute } from "../src/commands/vc";
import { MemoryVcStore } from "../src/services/vcStore";
import {
	getDuoLeaderboard,
	getLiveVcStatus,
	getPairwiseStats,
	getUserLeaderboard,
	getUserSessionHistory,
	getUserVcStats,
	reconcileGuildVoiceStates,
	recordVoiceStateChange,
	setVcStore,
	type VoiceStateSnapshot,
} from "../src/services/vcTracker";
import { formatDurationMs } from "../src/vcView";

const GUILD = "g1";
const CH1 = "c1";
const CH2 = "c2";

function snap(
	userId: string,
	channelId: string | null,
	opts: Partial<
		Pick<VoiceStateSnapshot, "isBot" | "stream" | "video" | "mute" | "deaf">
	> = {},
): VoiceStateSnapshot {
	return {
		guildId: GUILD,
		userId,
		channelId,
		isBot: opts.isBot ?? false,
		stream: opts.stream ?? false,
		video: opts.video ?? false,
		mute: opts.mute ?? false,
		deaf: opts.deaf ?? false,
	};
}

let store: MemoryVcStore;

beforeEach(() => {
	store = new MemoryVcStore();
	setVcStore(store);
});

describe("vcTracker recording & derived stats", () => {
	test("tracks join, leave, channel switch, and stream/video/mute/deaf intervals", async () => {
		// Alice joins CH1 at t=0, muted
		await recordVoiceStateChange(
			snap("alice", null),
			snap("alice", CH1, { mute: true }),
			0,
		);
		// Unmutes and starts streaming at t=10s
		await recordVoiceStateChange(
			snap("alice", CH1, { mute: true }),
			snap("alice", CH1, { stream: true }),
			10_000,
		);
		// Switches to CH2 at t=40s (still streaming, turns on camera)
		await recordVoiceStateChange(
			snap("alice", CH1, { stream: true }),
			snap("alice", CH2, { stream: true, video: true }),
			40_000,
		);
		// Leaves at t=70s
		await recordVoiceStateChange(
			snap("alice", CH2, { stream: true, video: true }),
			snap("alice", null),
			70_000,
		);

		const stats = await getUserVcStats(GUILD, "alice", { now: 70_000 });
		expect(stats.totalMs).toBe(70_000);
		expect(stats.soloMs).toBe(70_000);
		expect(stats.socialMs).toBe(0);
		expect(stats.sessionCount).toBe(2);
		expect(stats.longestSessionMs).toBe(40_000);
		expect(stats.currentChannelId).toBeNull();
		expect(stats.activities.mute).toEqual({ totalMs: 10_000, count: 1 });
		expect(stats.activities.stream).toEqual({ totalMs: 60_000, count: 2 });
		expect(stats.activities.video).toEqual({ totalMs: 30_000, count: 1 });
		expect(stats.activities.deaf).toEqual({ totalMs: 0, count: 0 });
		expect(stats.channels).toEqual([
			{ channelId: CH1, totalMs: 40_000, sessions: 1 },
			{ channelId: CH2, totalMs: 30_000, sessions: 1 },
		]);
	});

	test("computes exact pairwise co-presence, solo vs social time, and shared stream time", async () => {
		// Alice: [0, 100s] in CH1, streaming [20s, 60s]
		await recordVoiceStateChange(snap("alice", null), snap("alice", CH1), 0);
		await recordVoiceStateChange(
			snap("alice", CH1),
			snap("alice", CH1, { stream: true }),
			20_000,
		);
		await recordVoiceStateChange(
			snap("alice", CH1, { stream: true }),
			snap("alice", CH1),
			60_000,
		);
		await recordVoiceStateChange(
			snap("alice", CH1),
			snap("alice", null),
			100_000,
		);

		// Bob: [10s, 50s] in CH1, [70s, 90s] in CH1
		await recordVoiceStateChange(snap("bob", null), snap("bob", CH1), 10_000);
		await recordVoiceStateChange(snap("bob", CH1), snap("bob", null), 50_000);
		await recordVoiceStateChange(snap("bob", null), snap("bob", CH1), 70_000);
		await recordVoiceStateChange(snap("bob", CH1), snap("bob", null), 90_000);

		// Charlie: [30s, 40s] in CH1 (3-way overlap) and [0, 100s] in CH2 (different channel!)
		await recordVoiceStateChange(
			snap("charlie", null),
			snap("charlie", CH1),
			30_000,
		);
		await recordVoiceStateChange(
			snap("charlie", CH1),
			snap("charlie", CH2),
			40_000,
		);
		await recordVoiceStateChange(
			snap("charlie", CH2),
			snap("charlie", null),
			100_000,
		);

		const aliceStats = await getUserVcStats(GUILD, "alice", { now: 100_000 });
		// Alice is with Bob [10,50] (40s) and [70,90] (20s) = 60s social, 40s solo
		expect(aliceStats.socialMs).toBe(60_000);
		expect(aliceStats.soloMs).toBe(40_000);
		expect(aliceStats.companions).toEqual([
			{ userId: "bob", totalMs: 60_000, stints: 2 },
			{ userId: "charlie", totalMs: 10_000, stints: 1 },
		]);

		const pair = await getPairwiseStats(GUILD, "alice", "bob", {
			now: 100_000,
		});
		expect(pair.sharedMs).toBe(60_000);
		expect(pair.stints).toBe(2);
		expect(pair.longestStintMs).toBe(40_000);
		expect(pair.lastTogetherAt).toBe(90_000);
		// Alice streamed [20, 60]; overlap with Bob [10, 50] + [70, 90] is [20, 50] = 30s
		expect(pair.userAStreamMs).toBe(30_000);
		expect(pair.userBStreamMs).toBe(0);
	});

	test("clamps open sessions and time windows accurately", async () => {
		await recordVoiceStateChange(
			snap("alice", null),
			snap("alice", CH1, { stream: true }),
			1_000,
		);
		await recordVoiceStateChange(snap("bob", null), snap("bob", CH1), 2_000);

		const stats = await getUserVcStats(GUILD, "alice", {
			sinceMs: 3_000,
			now: 10_000,
		});
		expect(stats.totalMs).toBe(7_000);
		expect(stats.socialMs).toBe(7_000);
		expect(stats.activities.stream.totalMs).toBe(7_000);
		expect(stats.currentChannelId).toBe(CH1);

		const live = await getLiveVcStatus(GUILD);
		expect(live).toHaveLength(2);
		expect(live[0]?.activities).toEqual(["stream"]);
	});

	test("ignores bots when VC_TRACK_BOTS is false", async () => {
		await recordVoiceStateChange(
			snap("musicbot", null, { isBot: true }),
			snap("musicbot", CH1, { isBot: true }),
			1_000,
		);
		const live = await getLiveVcStatus(GUILD);
		expect(live).toHaveLength(0);
	});

	test("reconcileGuildVoiceStates preserves matching open sessions and closes stale ones", async () => {
		await recordVoiceStateChange(
			snap("alice", null),
			snap("alice", CH1),
			1_000,
		);
		await recordVoiceStateChange(snap("bob", null), snap("bob", CH1), 1_000);

		// Bot restarts at t=5000: Alice is still in CH1 (now streaming), Bob left, Charlie joined CH2
		await reconcileGuildVoiceStates(
			GUILD,
			[snap("alice", CH1, { stream: true }), snap("charlie", CH2)],
			5_000,
		);

		const live = await getLiveVcStatus(GUILD);
		expect(live.map((m) => m.userId).sort()).toEqual(["alice", "charlie"]);
		const aliceStats = await getUserVcStats(GUILD, "alice", { now: 10_000 });
		// Alice's session was preserved from t=1000
		expect(aliceStats.sessionCount).toBe(1);
		expect(aliceStats.totalMs).toBe(9_000);
		expect(aliceStats.activities.stream.totalMs).toBe(5_000);

		const bobStats = await getUserVcStats(GUILD, "bob", { now: 10_000 });
		expect(bobStats.totalMs).toBe(4_000);
		expect(bobStats.currentChannelId).toBeNull();
	});

	test("leaderboards and session history return expected ordering", async () => {
		await recordVoiceStateChange(
			snap("alice", null),
			snap("alice", CH1, { stream: true }),
			0,
		);
		await recordVoiceStateChange(snap("bob", null), snap("bob", CH1), 0);
		await recordVoiceStateChange(
			snap("alice", CH1, { stream: true }),
			snap("alice", null),
			30_000,
		);
		await recordVoiceStateChange(snap("bob", CH1), snap("bob", null), 20_000);

		const timeLb = await getUserLeaderboard(GUILD, "time", 10, { now: 30_000 });
		expect(timeLb.map((e) => e.userId)).toEqual(["alice", "bob"]);

		const streamLb = await getUserLeaderboard(GUILD, "stream", 10, {
			now: 30_000,
		});
		expect(streamLb.map((e) => e.userId)).toEqual(["alice"]);

		const duoLb = await getDuoLeaderboard(GUILD, 10, { now: 30_000 });
		expect(duoLb).toEqual([
			{ userA: "alice", userB: "bob", sharedMs: 20_000, stints: 1 },
		]);

		const history = await getUserSessionHistory(GUILD, "alice", 5, 30_000);
		expect(history).toHaveLength(1);
		expect(history[0]?.streamMs).toBe(30_000);
	});
});

describe("/vc command & formatting", () => {
	test("formatDurationMs formats seconds, minutes, hours, and days", () => {
		expect(formatDurationMs(0)).toBe("0s");
		expect(formatDurationMs(45_000)).toBe("45s");
		expect(formatDurationMs(150_000)).toBe("2m 30s");
		expect(formatDurationMs(3_720_000)).toBe("1h 2m");
		expect(formatDurationMs(90_000_000)).toBe("1d 1h");
	});

	test("/vc stats and /vc with reply with embeds", async () => {
		await recordVoiceStateChange(snap("u1", null), snap("u1", CH1), 1_000);
		await recordVoiceStateChange(snap("u2", null), snap("u2", CH1), 2_000);

		const replies: unknown[] = [];
		const makeInteraction = (sub: string, opts: Record<string, unknown> = {}) =>
			({
				guildId: GUILD,
				user: { id: "u1", username: "Alice" },
				options: {
					getSubcommand: () => sub,
					getUser: (name: string) => opts[name] ?? null,
					getInteger: (name: string) => opts[name] ?? null,
					getString: (name: string) => opts[name] ?? null,
				},
				deferReply: async () => {},
				editReply: async (payload: unknown) => {
					replies.push(payload);
				},
				reply: async (payload: unknown) => {
					replies.push(payload);
				},
			}) as unknown as ChatInputCommandInteraction;

		await vcExecute(makeInteraction("stats"));
		await vcExecute(
			makeInteraction("with", { user: { id: "u2", username: "Bob" } }),
		);
		await vcExecute(makeInteraction("leaderboard", { by: "duos" }));
		await vcExecute(makeInteraction("history"));
		await vcExecute(makeInteraction("now"));

		expect(replies).toHaveLength(5);
	});
});
