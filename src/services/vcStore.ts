import { type Db, ObjectId } from "mongodb";
import { getMongoDb } from "../mongo";

export type VcActivityKind = "stream" | "video" | "mute" | "deaf";

export interface VcSessionRecord {
	id: string;
	guildId: string;
	userId: string;
	channelId: string;
	joinedAt: number;
	leftAt: number | null;
}

export interface VcActivityRecord {
	id: string;
	sessionId: string;
	guildId: string;
	userId: string;
	channelId: string;
	kind: VcActivityKind;
	startedAt: number;
	endedAt: number | null;
}

export interface VcStore {
	ensureIndexes(): Promise<void>;
	openSession(
		guildId: string,
		userId: string,
		channelId: string,
		joinedAt: number,
	): Promise<VcSessionRecord>;
	closeOpenSessionsForUser(
		guildId: string,
		userId: string,
		leftAt: number,
	): Promise<void>;
	closeSessionById(sessionId: string, leftAt: number): Promise<void>;
	findOpenSessionForUserChannel(
		guildId: string,
		userId: string,
		channelId: string,
	): Promise<VcSessionRecord | null>;
	findOpenSessionsByGuild(guildId: string): Promise<VcSessionRecord[]>;
	findOpenActivityKinds(sessionId: string): Promise<VcActivityKind[]>;
	openActivity(
		sessionId: string,
		guildId: string,
		userId: string,
		channelId: string,
		kind: VcActivityKind,
		startedAt: number,
	): Promise<void>;
	closeOpenActivity(
		sessionId: string,
		kind: VcActivityKind,
		endedAt: number,
	): Promise<void>;
	findSessionsInWindow(
		guildId: string,
		windowStart: number,
		now: number,
	): Promise<VcSessionRecord[]>;
	findActivitiesInWindow(
		guildId: string,
		windowStart: number,
		now: number,
		userId?: string,
	): Promise<VcActivityRecord[]>;
	findUserSessions(
		guildId: string,
		userId: string,
		limit: number,
	): Promise<VcSessionRecord[]>;
	findActivitiesForSession(
		sessionId: string,
		kinds?: VcActivityKind[],
	): Promise<VcActivityRecord[]>;
}

interface VcSessionDoc {
	_id: ObjectId;
	guildId: string;
	userId: string;
	channelId: string;
	joinedAt: number;
	leftAt: number | null;
}

interface VcActivityDoc {
	_id: ObjectId;
	sessionId: string;
	guildId: string;
	userId: string;
	channelId: string;
	kind: VcActivityKind;
	startedAt: number;
	endedAt: number | null;
}

function toSessionRecord(doc: VcSessionDoc): VcSessionRecord {
	return {
		id: doc._id.toHexString(),
		guildId: doc.guildId,
		userId: doc.userId,
		channelId: doc.channelId,
		joinedAt: doc.joinedAt,
		leftAt: doc.leftAt,
	};
}

function toActivityRecord(doc: VcActivityDoc): VcActivityRecord {
	return {
		id: doc._id.toHexString(),
		sessionId: doc.sessionId,
		guildId: doc.guildId,
		userId: doc.userId,
		channelId: doc.channelId,
		kind: doc.kind,
		startedAt: doc.startedAt,
		endedAt: doc.endedAt,
	};
}

export class MongoVcStore implements VcStore {
	constructor(private readonly dbProvider: () => Promise<Db> = getMongoDb) {}

	private async collections() {
		const db = await this.dbProvider();
		return {
			sessions: db.collection<VcSessionDoc>("vc_sessions"),
			activities: db.collection<VcActivityDoc>("vc_activities"),
		};
	}

	async ensureIndexes(): Promise<void> {
		const { sessions, activities } = await this.collections();
		await Promise.all([
			sessions.createIndex({ guildId: 1, userId: 1, leftAt: 1 }),
			sessions.createIndex({
				guildId: 1,
				channelId: 1,
				joinedAt: 1,
				leftAt: 1,
			}),
			activities.createIndex({ sessionId: 1, kind: 1, endedAt: 1 }),
			activities.createIndex({ guildId: 1, userId: 1, kind: 1, startedAt: 1 }),
		]);
	}

	async openSession(
		guildId: string,
		userId: string,
		channelId: string,
		joinedAt: number,
	): Promise<VcSessionRecord> {
		const { sessions } = await this.collections();
		const doc: VcSessionDoc = {
			_id: new ObjectId(),
			guildId,
			userId,
			channelId,
			joinedAt,
			leftAt: null,
		};
		await sessions.insertOne(doc);
		return toSessionRecord(doc);
	}

	async closeOpenSessionsForUser(
		guildId: string,
		userId: string,
		leftAt: number,
	): Promise<void> {
		const { sessions, activities } = await this.collections();
		await Promise.all([
			sessions.updateMany(
				{ guildId, userId, leftAt: null },
				{ $set: { leftAt } },
			),
			activities.updateMany(
				{ guildId, userId, endedAt: null },
				{ $set: { endedAt: leftAt } },
			),
		]);
	}

	async closeSessionById(sessionId: string, leftAt: number): Promise<void> {
		const { sessions, activities } = await this.collections();
		await Promise.all([
			sessions.updateOne(
				{ _id: new ObjectId(sessionId), leftAt: null },
				{ $set: { leftAt } },
			),
			activities.updateMany(
				{ sessionId, endedAt: null },
				{ $set: { endedAt: leftAt } },
			),
		]);
	}

	async findOpenSessionForUserChannel(
		guildId: string,
		userId: string,
		channelId: string,
	): Promise<VcSessionRecord | null> {
		const { sessions } = await this.collections();
		const doc = await sessions.findOne(
			{ guildId, userId, channelId, leftAt: null },
			{ sort: { joinedAt: -1 } },
		);
		return doc ? toSessionRecord(doc) : null;
	}

	async findOpenSessionsByGuild(guildId: string): Promise<VcSessionRecord[]> {
		const { sessions } = await this.collections();
		const docs = await sessions
			.find({ guildId, leftAt: null })
			.sort({ joinedAt: 1 })
			.toArray();
		return docs.map(toSessionRecord);
	}

	async findOpenActivityKinds(sessionId: string): Promise<VcActivityKind[]> {
		const { activities } = await this.collections();
		const docs = await activities
			.find({ sessionId, endedAt: null }, { projection: { kind: 1 } })
			.toArray();
		return docs.map((d) => d.kind);
	}

	async openActivity(
		sessionId: string,
		guildId: string,
		userId: string,
		channelId: string,
		kind: VcActivityKind,
		startedAt: number,
	): Promise<void> {
		const { activities } = await this.collections();
		await activities.insertOne({
			_id: new ObjectId(),
			sessionId,
			guildId,
			userId,
			channelId,
			kind,
			startedAt,
			endedAt: null,
		});
	}

	async closeOpenActivity(
		sessionId: string,
		kind: VcActivityKind,
		endedAt: number,
	): Promise<void> {
		const { activities } = await this.collections();
		await activities.updateMany(
			{ sessionId, kind, endedAt: null },
			{ $set: { endedAt } },
		);
	}

	async findSessionsInWindow(
		guildId: string,
		windowStart: number,
		now: number,
	): Promise<VcSessionRecord[]> {
		const { sessions } = await this.collections();
		const docs = await sessions
			.find({
				guildId,
				joinedAt: { $lt: now },
				$or: [{ leftAt: null }, { leftAt: { $gt: windowStart } }],
			})
			.toArray();
		return docs.map(toSessionRecord);
	}

	async findActivitiesInWindow(
		guildId: string,
		windowStart: number,
		now: number,
		userId?: string,
	): Promise<VcActivityRecord[]> {
		const { activities } = await this.collections();
		const docs = await activities
			.find({
				guildId,
				...(userId ? { userId } : {}),
				startedAt: { $lt: now },
				$or: [{ endedAt: null }, { endedAt: { $gt: windowStart } }],
			})
			.toArray();
		return docs.map(toActivityRecord);
	}

	async findUserSessions(
		guildId: string,
		userId: string,
		limit: number,
	): Promise<VcSessionRecord[]> {
		const { sessions } = await this.collections();
		const docs = await sessions
			.find({ guildId, userId })
			.sort({ joinedAt: -1 })
			.limit(limit)
			.toArray();
		return docs.map(toSessionRecord);
	}

	async findActivitiesForSession(
		sessionId: string,
		kinds?: VcActivityKind[],
	): Promise<VcActivityRecord[]> {
		const { activities } = await this.collections();
		const docs = await activities
			.find({
				sessionId,
				...(kinds ? { kind: { $in: kinds } } : {}),
			})
			.toArray();
		return docs.map(toActivityRecord);
	}
}

export class MemoryVcStore implements VcStore {
	sessions: VcSessionRecord[] = [];
	activities: VcActivityRecord[] = [];
	private seq = 1;

	clear(): void {
		this.sessions = [];
		this.activities = [];
		this.seq = 1;
	}

	async ensureIndexes(): Promise<void> {}

	async openSession(
		guildId: string,
		userId: string,
		channelId: string,
		joinedAt: number,
	): Promise<VcSessionRecord> {
		const row: VcSessionRecord = {
			id: String(this.seq++),
			guildId,
			userId,
			channelId,
			joinedAt,
			leftAt: null,
		};
		this.sessions.push(row);
		return { ...row };
	}

	async closeOpenSessionsForUser(
		guildId: string,
		userId: string,
		leftAt: number,
	): Promise<void> {
		for (const s of this.sessions) {
			if (s.guildId === guildId && s.userId === userId && s.leftAt === null) {
				s.leftAt = leftAt;
			}
		}
		for (const a of this.activities) {
			if (a.guildId === guildId && a.userId === userId && a.endedAt === null) {
				a.endedAt = leftAt;
			}
		}
	}

	async closeSessionById(sessionId: string, leftAt: number): Promise<void> {
		for (const s of this.sessions) {
			if (s.id === sessionId && s.leftAt === null) s.leftAt = leftAt;
		}
		for (const a of this.activities) {
			if (a.sessionId === sessionId && a.endedAt === null) a.endedAt = leftAt;
		}
	}

	async findOpenSessionForUserChannel(
		guildId: string,
		userId: string,
		channelId: string,
	): Promise<VcSessionRecord | null> {
		for (let i = this.sessions.length - 1; i >= 0; i--) {
			const s = this.sessions[i]!;
			if (
				s.guildId === guildId &&
				s.userId === userId &&
				s.channelId === channelId &&
				s.leftAt === null
			) {
				return { ...s };
			}
		}
		return null;
	}

	async findOpenSessionsByGuild(guildId: string): Promise<VcSessionRecord[]> {
		return this.sessions
			.filter((s) => s.guildId === guildId && s.leftAt === null)
			.sort((a, b) => a.joinedAt - b.joinedAt)
			.map((s) => ({ ...s }));
	}

	async findOpenActivityKinds(sessionId: string): Promise<VcActivityKind[]> {
		return this.activities
			.filter((a) => a.sessionId === sessionId && a.endedAt === null)
			.map((a) => a.kind);
	}

	async openActivity(
		sessionId: string,
		guildId: string,
		userId: string,
		channelId: string,
		kind: VcActivityKind,
		startedAt: number,
	): Promise<void> {
		this.activities.push({
			id: String(this.seq++),
			sessionId,
			guildId,
			userId,
			channelId,
			kind,
			startedAt,
			endedAt: null,
		});
	}

	async closeOpenActivity(
		sessionId: string,
		kind: VcActivityKind,
		endedAt: number,
	): Promise<void> {
		for (const a of this.activities) {
			if (a.sessionId === sessionId && a.kind === kind && a.endedAt === null) {
				a.endedAt = endedAt;
			}
		}
	}

	async findSessionsInWindow(
		guildId: string,
		windowStart: number,
		now: number,
	): Promise<VcSessionRecord[]> {
		return this.sessions
			.filter(
				(s) =>
					s.guildId === guildId &&
					s.joinedAt < now &&
					(s.leftAt === null || s.leftAt > windowStart),
			)
			.map((s) => ({ ...s }));
	}

	async findActivitiesInWindow(
		guildId: string,
		windowStart: number,
		now: number,
		userId?: string,
	): Promise<VcActivityRecord[]> {
		return this.activities
			.filter(
				(a) =>
					a.guildId === guildId &&
					(!userId || a.userId === userId) &&
					a.startedAt < now &&
					(a.endedAt === null || a.endedAt > windowStart),
			)
			.map((a) => ({ ...a }));
	}

	async findUserSessions(
		guildId: string,
		userId: string,
		limit: number,
	): Promise<VcSessionRecord[]> {
		return this.sessions
			.filter((s) => s.guildId === guildId && s.userId === userId)
			.sort((a, b) => b.joinedAt - a.joinedAt)
			.slice(0, limit)
			.map((s) => ({ ...s }));
	}

	async findActivitiesForSession(
		sessionId: string,
		kinds?: VcActivityKind[],
	): Promise<VcActivityRecord[]> {
		return this.activities
			.filter(
				(a) => a.sessionId === sessionId && (!kinds || kinds.includes(a.kind)),
			)
			.map((a) => ({ ...a }));
	}
}
