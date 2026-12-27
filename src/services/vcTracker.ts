import type { VoiceState } from "discord.js";
import { config } from "../config";
import { MongoVcStore, type VcActivityKind, type VcStore } from "./vcStore";

export type { VcActivityKind } from "./vcStore";

export const ACTIVITY_KINDS: readonly VcActivityKind[] = [
	"stream",
	"video",
	"mute",
	"deaf",
];

let store: VcStore = new MongoVcStore();

export function setVcStore(nextStore: VcStore): void {
	store = nextStore;
}

export function getVcStore(): VcStore {
	return store;
}

// Serialize state updates per (guildId, userId) so rapid back-to-back events
// (e.g. join + mute) don't race against each other over async MongoDB calls.
const userQueues = new Map<string, Promise<void>>();

function enqueueUserWork(
	guildId: string,
	userId: string,
	fn: () => Promise<void>,
): Promise<void> {
	const key = `${guildId}:${userId}`;
	const prev = userQueues.get(key) ?? Promise.resolve();
	const next = prev.then(fn, fn).finally(() => {
		if (userQueues.get(key) === next) userQueues.delete(key);
	});
	userQueues.set(key, next);
	return next;
}

export interface VoiceStateSnapshot {
	guildId: string;
	userId: string;
	channelId: string | null;
	isBot: boolean;
	stream: boolean;
	video: boolean;
	mute: boolean;
	deaf: boolean;
}

export interface CompanionStat {
	userId: string;
	totalMs: number;
	stints: number;
}

export interface ChannelStat {
	channelId: string;
	totalMs: number;
	sessions: number;
}

export interface ActivityStat {
	totalMs: number;
	count: number;
}

export interface UserVcStats {
	userId: string;
	totalMs: number;
	soloMs: number;
	socialMs: number;
	sessionCount: number;
	longestSessionMs: number;
	currentChannelId: string | null;
	currentJoinedAt: number | null;
	activities: Record<VcActivityKind, ActivityStat>;
	companions: CompanionStat[];
	channels: ChannelStat[];
}

export interface PairwiseVcStats {
	userA: string;
	userB: string;
	sharedMs: number;
	stints: number;
	longestStintMs: number;
	lastTogetherAt: number | null;
	userAStreamMs: number;
	userBStreamMs: number;
	channels: { channelId: string; sharedMs: number; stints: number }[];
}

export type LeaderboardSort = "time" | "duos" | "stream" | "video" | "sessions";

export interface UserLeaderboardEntry {
	userId: string;
	totalMs: number;
	streamMs: number;
	videoMs: number;
	sessions: number;
}

export interface DuoLeaderboardEntry {
	userA: string;
	userB: string;
	sharedMs: number;
	stints: number;
}

export interface LiveVcMember {
	userId: string;
	channelId: string;
	joinedAt: number;
	activities: VcActivityKind[];
}

export interface SessionHistoryItem {
	id: string;
	channelId: string;
	joinedAt: number;
	leftAt: number | null;
	durationMs: number;
	streamMs: number;
	videoMs: number;
}

export interface QueryWindow {
	sinceMs?: number;
	now?: number;
}

export function shouldTrackMember(isBot: boolean): boolean {
	return config.vc.trackBots || !isBot;
}

export function snapshotFromVoiceState(state: VoiceState): VoiceStateSnapshot {
	return {
		guildId: state.guild.id,
		userId: state.id,
		channelId: state.channelId,
		isBot: Boolean(state.member?.user?.bot),
		stream: Boolean(state.streaming),
		video: Boolean(state.selfVideo),
		mute: Boolean(state.selfMute || state.serverMute),
		deaf: Boolean(state.selfDeaf || state.serverDeaf),
	};
}

function activityFlagsFromSnap(
	snap: VoiceStateSnapshot,
): Record<VcActivityKind, boolean> {
	return {
		stream: snap.stream,
		video: snap.video,
		mute: snap.mute,
		deaf: snap.deaf,
	};
}

async function syncSessionActivities(
	sessionId: string,
	guildId: string,
	userId: string,
	channelId: string,
	flags: Record<VcActivityKind, boolean>,
	now: number,
): Promise<void> {
	const openKinds = new Set(await store.findOpenActivityKinds(sessionId));

	for (const kind of ACTIVITY_KINDS) {
		const active = flags[kind];
		const isOpen = openKinds.has(kind);
		if (active && !isOpen) {
			await store.openActivity(
				sessionId,
				guildId,
				userId,
				channelId,
				kind,
				now,
			);
		} else if (!active && isOpen) {
			await store.closeOpenActivity(sessionId, kind, now);
		}
	}
}

export async function recordVoiceStateChange(
	oldSnap: VoiceStateSnapshot,
	newSnap: VoiceStateSnapshot,
	now = Date.now(),
): Promise<void> {
	const trackNew = shouldTrackMember(newSnap.isBot);
	const trackOld = shouldTrackMember(oldSnap.isBot);
	if (!trackNew && !trackOld) return;

	const { guildId, userId } = newSnap;
	await enqueueUserWork(guildId, userId, async () => {
		if (oldSnap.channelId !== newSnap.channelId) {
			await store.closeOpenSessionsForUser(guildId, userId, now);
			if (newSnap.channelId && trackNew) {
				const session = await store.openSession(
					guildId,
					userId,
					newSnap.channelId,
					now,
				);
				await syncSessionActivities(
					session.id,
					guildId,
					userId,
					newSnap.channelId,
					activityFlagsFromSnap(newSnap),
					now,
				);
			}
			return;
		}

		if (!newSnap.channelId) return;

		if (!trackNew) {
			await store.closeOpenSessionsForUser(guildId, userId, now);
			return;
		}

		let open = await store.findOpenSessionForUserChannel(
			guildId,
			userId,
			newSnap.channelId,
		);
		if (!open) {
			await store.closeOpenSessionsForUser(guildId, userId, now);
			open = await store.openSession(guildId, userId, newSnap.channelId, now);
		}

		await syncSessionActivities(
			open.id,
			guildId,
			userId,
			newSnap.channelId,
			activityFlagsFromSnap(newSnap),
			now,
		);
	});
}

export async function handleVoiceStateChange(
	oldState: VoiceState,
	newState: VoiceState,
	now = Date.now(),
): Promise<void> {
	await recordVoiceStateChange(
		snapshotFromVoiceState(oldState),
		snapshotFromVoiceState(newState),
		now,
	);
}

export async function reconcileGuildVoiceStates(
	guildId: string,
	activeSnaps: VoiceStateSnapshot[],
	now = Date.now(),
): Promise<void> {
	const activeByUser = new Map<string, VoiceStateSnapshot>();
	for (const snap of activeSnaps) {
		if (snap.channelId && shouldTrackMember(snap.isBot)) {
			activeByUser.set(snap.userId, snap);
		}
	}

	const openSessions = await store.findOpenSessionsByGuild(guildId);
	const keptUsers = new Set<string>();

	for (const session of openSessions) {
		const active = activeByUser.get(session.userId);
		if (
			!active ||
			active.channelId !== session.channelId ||
			keptUsers.has(session.userId)
		) {
			await store.closeSessionById(session.id, now);
			continue;
		}
		keptUsers.add(session.userId);
		await syncSessionActivities(
			session.id,
			guildId,
			session.userId,
			session.channelId,
			activityFlagsFromSnap(active),
			now,
		);
	}

	for (const [userId, active] of activeByUser) {
		if (keptUsers.has(userId) || !active.channelId) continue;
		const session = await store.openSession(
			guildId,
			userId,
			active.channelId,
			now,
		);
		await syncSessionActivities(
			session.id,
			guildId,
			userId,
			active.channelId,
			activityFlagsFromSnap(active),
			now,
		);
	}
}

interface ClampedSession {
	userId: string;
	channelId: string;
	start: number;
	end: number;
}

async function loadClampedSessions(
	guildId: string,
	windowStart: number,
	now: number,
): Promise<ClampedSession[]> {
	const rows = await store.findSessionsInWindow(guildId, windowStart, now);
	const result: ClampedSession[] = [];
	for (const row of rows) {
		const start = Math.max(row.joinedAt, windowStart);
		const end = Math.min(row.leftAt ?? now, now);
		if (end > start) {
			result.push({
				userId: row.userId,
				channelId: row.channelId,
				start,
				end,
			});
		}
	}
	return result;
}

async function loadClampedActivities(
	guildId: string,
	windowStart: number,
	now: number,
	userId?: string,
): Promise<
	{ userId: string; kind: VcActivityKind; start: number; end: number }[]
> {
	const rows = await store.findActivitiesInWindow(
		guildId,
		windowStart,
		now,
		userId,
	);
	const result: {
		userId: string;
		kind: VcActivityKind;
		start: number;
		end: number;
	}[] = [];
	for (const row of rows) {
		const start = Math.max(row.startedAt, windowStart);
		const end = Math.min(row.endedAt ?? now, now);
		if (end > start) {
			result.push({ userId: row.userId, kind: row.kind, start, end });
		}
	}
	return result;
}

interface SweepEvent {
	time: number;
	delta: 1 | -1;
	userId: string;
}

interface ChannelSweepResult {
	soloMsByUser: Map<string, number>;
	socialMsByUser: Map<string, number>;
	pairMs: Map<string, { totalMs: number; stints: number }>;
}

function pairKey(a: string, b: string): string {
	return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function sweepChannelSessions(sessions: ClampedSession[]): ChannelSweepResult {
	const soloMsByUser = new Map<string, number>();
	const socialMsByUser = new Map<string, number>();
	const pairMs = new Map<string, { totalMs: number; stints: number }>();

	const byChannel = new Map<string, ClampedSession[]>();
	for (const s of sessions) {
		const list = byChannel.get(s.channelId);
		if (list) list.push(s);
		else byChannel.set(s.channelId, [s]);
	}

	for (const channelSessions of byChannel.values()) {
		const events: SweepEvent[] = [];
		for (const s of channelSessions) {
			events.push({ time: s.start, delta: 1, userId: s.userId });
			events.push({ time: s.end, delta: -1, userId: s.userId });
		}
		// Process departures (-1) before arrivals (+1) at identical timestamps.
		events.sort((a, b) => a.time - b.time || a.delta - b.delta);

		const activeCounts = new Map<string, number>();
		let prevPairs = new Set<string>();
		let prevTime = events[0]?.time ?? 0;

		let i = 0;
		while (i < events.length) {
			const currTime = events[i]!.time;
			const dt = currTime - prevTime;

			if (dt > 0 && activeCounts.size > 0) {
				const activeUsers = [...activeCounts.keys()];
				if (activeUsers.length === 1) {
					const u = activeUsers[0]!;
					soloMsByUser.set(u, (soloMsByUser.get(u) ?? 0) + dt);
					prevPairs = new Set();
				} else {
					for (const u of activeUsers) {
						socialMsByUser.set(u, (socialMsByUser.get(u) ?? 0) + dt);
					}
					const nextPairs = new Set<string>();
					for (let a = 0; a < activeUsers.length; a++) {
						for (let b = a + 1; b < activeUsers.length; b++) {
							const key = pairKey(activeUsers[a]!, activeUsers[b]!);
							nextPairs.add(key);
							const existing = pairMs.get(key);
							if (existing) {
								existing.totalMs += dt;
								if (!prevPairs.has(key)) existing.stints += 1;
							} else {
								pairMs.set(key, { totalMs: dt, stints: 1 });
							}
						}
					}
					prevPairs = nextPairs;
				}
			} else if (dt > 0) {
				prevPairs = new Set();
			}

			while (i < events.length && events[i]!.time === currTime) {
				const ev = events[i]!;
				const next = (activeCounts.get(ev.userId) ?? 0) + ev.delta;
				if (next <= 0) activeCounts.delete(ev.userId);
				else activeCounts.set(ev.userId, next);
				i++;
			}
			prevTime = currTime;
		}
	}

	return { soloMsByUser, socialMsByUser, pairMs };
}

export async function getUserVcStats(
	guildId: string,
	userId: string,
	window: QueryWindow = {},
): Promise<UserVcStats> {
	const now = window.now ?? Date.now();
	const windowStart = window.sinceMs ?? 0;
	const [sessions, actRows, openSessions] = await Promise.all([
		loadClampedSessions(guildId, windowStart, now),
		loadClampedActivities(guildId, windowStart, now, userId),
		store.findOpenSessionsByGuild(guildId),
	]);

	const userSessions = sessions.filter((s) => s.userId === userId);
	let totalMs = 0;
	let longestSessionMs = 0;
	const channelMap = new Map<string, ChannelStat>();

	for (const s of userSessions) {
		const dur = s.end - s.start;
		totalMs += dur;
		if (dur > longestSessionMs) longestSessionMs = dur;
		const ch = channelMap.get(s.channelId);
		if (ch) {
			ch.totalMs += dur;
			ch.sessions += 1;
		} else {
			channelMap.set(s.channelId, {
				channelId: s.channelId,
				totalMs: dur,
				sessions: 1,
			});
		}
	}

	const sweep = sweepChannelSessions(sessions);
	const soloMs = sweep.soloMsByUser.get(userId) ?? 0;
	const socialMs = sweep.socialMsByUser.get(userId) ?? 0;

	const companions: CompanionStat[] = [];
	for (const [key, stat] of sweep.pairMs) {
		const [u1, u2] = key.split("\0") as [string, string];
		if (u1 === userId) {
			companions.push({
				userId: u2,
				totalMs: stat.totalMs,
				stints: stat.stints,
			});
		} else if (u2 === userId) {
			companions.push({
				userId: u1,
				totalMs: stat.totalMs,
				stints: stat.stints,
			});
		}
	}
	companions.sort((a, b) => b.totalMs - a.totalMs);

	const channels = [...channelMap.values()].sort(
		(a, b) => b.totalMs - a.totalMs,
	);

	const activities: Record<VcActivityKind, ActivityStat> = {
		stream: { totalMs: 0, count: 0 },
		video: { totalMs: 0, count: 0 },
		mute: { totalMs: 0, count: 0 },
		deaf: { totalMs: 0, count: 0 },
	};
	for (const act of actRows) {
		activities[act.kind].totalMs += act.end - act.start;
		activities[act.kind].count += 1;
	}

	const open = openSessions.find((s) => s.userId === userId);

	return {
		userId,
		totalMs,
		soloMs,
		socialMs,
		sessionCount: userSessions.length,
		longestSessionMs,
		currentChannelId: open?.channelId ?? null,
		currentJoinedAt: open?.joinedAt ?? null,
		activities,
		companions,
		channels,
	};
}

function overlapIntervalSum(
	intervals: { start: number; end: number }[],
	coIntervals: { start: number; end: number }[],
): number {
	let sum = 0;
	for (const a of intervals) {
		for (const b of coIntervals) {
			const s = Math.max(a.start, b.start);
			const e = Math.min(a.end, b.end);
			if (e > s) sum += e - s;
		}
	}
	return sum;
}

export async function getPairwiseStats(
	guildId: string,
	userA: string,
	userB: string,
	window: QueryWindow = {},
): Promise<PairwiseVcStats> {
	const now = window.now ?? Date.now();
	const windowStart = window.sinceMs ?? 0;

	const [allSessions, streamAAll, streamBAll] = await Promise.all([
		loadClampedSessions(guildId, windowStart, now),
		loadClampedActivities(guildId, windowStart, now, userA),
		loadClampedActivities(guildId, windowStart, now, userB),
	]);

	const sessions = allSessions.filter(
		(s) => s.userId === userA || s.userId === userB,
	);

	const byChannel = new Map<
		string,
		{ a: ClampedSession[]; b: ClampedSession[] }
	>();
	for (const s of sessions) {
		let entry = byChannel.get(s.channelId);
		if (!entry) {
			entry = { a: [], b: [] };
			byChannel.set(s.channelId, entry);
		}
		if (s.userId === userA) entry.a.push(s);
		else entry.b.push(s);
	}

	let sharedMs = 0;
	let stints = 0;
	let longestStintMs = 0;
	let lastTogetherAt: number | null = null;
	const channels: { channelId: string; sharedMs: number; stints: number }[] =
		[];
	const coIntervals: { start: number; end: number }[] = [];

	for (const [channelId, { a, b }] of byChannel) {
		if (a.length === 0 || b.length === 0) continue;
		const overlaps: { start: number; end: number }[] = [];
		for (const sa of a) {
			for (const sb of b) {
				const start = Math.max(sa.start, sb.start);
				const end = Math.min(sa.end, sb.end);
				if (end > start) overlaps.push({ start, end });
			}
		}
		if (overlaps.length === 0) continue;

		overlaps.sort((x, y) => x.start - y.start);
		const merged: { start: number; end: number }[] = [overlaps[0]!];
		for (let i = 1; i < overlaps.length; i++) {
			const prev = merged[merged.length - 1]!;
			const curr = overlaps[i]!;
			if (curr.start <= prev.end) {
				prev.end = Math.max(prev.end, curr.end);
			} else {
				merged.push(curr);
			}
		}

		let chShared = 0;
		for (const m of merged) {
			const dur = m.end - m.start;
			chShared += dur;
			sharedMs += dur;
			stints += 1;
			if (dur > longestStintMs) longestStintMs = dur;
			if (lastTogetherAt === null || m.end > lastTogetherAt) {
				lastTogetherAt = m.end;
			}
			coIntervals.push(m);
		}
		channels.push({ channelId, sharedMs: chShared, stints: merged.length });
	}

	channels.sort((a, b) => b.sharedMs - a.sharedMs);

	const streamA = streamAAll.filter((act) => act.kind === "stream");
	const streamB = streamBAll.filter((act) => act.kind === "stream");

	return {
		userA,
		userB,
		sharedMs,
		stints,
		longestStintMs,
		lastTogetherAt,
		userAStreamMs: overlapIntervalSum(streamA, coIntervals),
		userBStreamMs: overlapIntervalSum(streamB, coIntervals),
		channels,
	};
}

export async function getDuoLeaderboard(
	guildId: string,
	limit = config.vc.leaderboardLimit,
	window: QueryWindow = {},
): Promise<DuoLeaderboardEntry[]> {
	const now = window.now ?? Date.now();
	const windowStart = window.sinceMs ?? 0;
	const sessions = await loadClampedSessions(guildId, windowStart, now);
	const sweep = sweepChannelSessions(sessions);

	const entries: DuoLeaderboardEntry[] = [];
	for (const [key, stat] of sweep.pairMs) {
		const [userA, userB] = key.split("\0") as [string, string];
		entries.push({
			userA,
			userB,
			sharedMs: stat.totalMs,
			stints: stat.stints,
		});
	}
	entries.sort((a, b) => b.sharedMs - a.sharedMs);
	return entries.slice(0, limit);
}

export async function getUserLeaderboard(
	guildId: string,
	sortBy: Exclude<LeaderboardSort, "duos"> = "time",
	limit = config.vc.leaderboardLimit,
	window: QueryWindow = {},
): Promise<UserLeaderboardEntry[]> {
	const now = window.now ?? Date.now();
	const windowStart = window.sinceMs ?? 0;
	const [sessions, activities] = await Promise.all([
		loadClampedSessions(guildId, windowStart, now),
		loadClampedActivities(guildId, windowStart, now),
	]);

	const map = new Map<string, UserLeaderboardEntry>();
	const ensure = (userId: string) => {
		let entry = map.get(userId);
		if (!entry) {
			entry = { userId, totalMs: 0, streamMs: 0, videoMs: 0, sessions: 0 };
			map.set(userId, entry);
		}
		return entry;
	};

	for (const s of sessions) {
		const entry = ensure(s.userId);
		entry.totalMs += s.end - s.start;
		entry.sessions += 1;
	}

	for (const act of activities) {
		if (act.kind !== "stream" && act.kind !== "video") continue;
		const entry = ensure(act.userId);
		const dur = act.end - act.start;
		if (act.kind === "stream") entry.streamMs += dur;
		else entry.videoMs += dur;
	}

	const entries = [...map.values()];
	entries.sort((a, b) => {
		if (sortBy === "stream") return b.streamMs - a.streamMs;
		if (sortBy === "video") return b.videoMs - a.videoMs;
		if (sortBy === "sessions") return b.sessions - a.sessions;
		return b.totalMs - a.totalMs;
	});

	if (sortBy === "stream") {
		return entries.filter((e) => e.streamMs > 0).slice(0, limit);
	}
	if (sortBy === "video") {
		return entries.filter((e) => e.videoMs > 0).slice(0, limit);
	}
	return entries.slice(0, limit);
}

export async function getUserSessionHistory(
	guildId: string,
	userId: string,
	limit = 10,
	now = Date.now(),
): Promise<SessionHistoryItem[]> {
	const sessions = await store.findUserSessions(guildId, userId, limit);
	return Promise.all(
		sessions.map(async (s) => {
			const acts = await store.findActivitiesForSession(s.id, [
				"stream",
				"video",
			]);
			let streamMs = 0;
			let videoMs = 0;
			for (const a of acts) {
				const dur = (a.endedAt ?? now) - a.startedAt;
				if (a.kind === "stream") streamMs += dur;
				else if (a.kind === "video") videoMs += dur;
			}
			return {
				id: s.id,
				channelId: s.channelId,
				joinedAt: s.joinedAt,
				leftAt: s.leftAt,
				durationMs: (s.leftAt ?? now) - s.joinedAt,
				streamMs,
				videoMs,
			};
		}),
	);
}

export async function getLiveVcStatus(
	guildId: string,
): Promise<LiveVcMember[]> {
	const openSessions = await store.findOpenSessionsByGuild(guildId);
	return Promise.all(
		openSessions.map(async (s) => ({
			userId: s.userId,
			channelId: s.channelId,
			joinedAt: s.joinedAt,
			activities: await store.findOpenActivityKinds(s.id),
		})),
	);
}
