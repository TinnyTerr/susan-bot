import type { Client } from "discord.js";
import { Manager } from "../core/Manager";
import type { ManagerRegistry } from "../core/ManagerRegistry";
import { closeMongo, connectMongo } from "../mongo";
import {
	getVcStore,
	reconcileGuildVoiceStates,
	snapshotFromVoiceState,
} from "../services/vcTracker";

export class VcTrackerManager extends Manager {
	constructor(client: Client, registry: ManagerRegistry) {
		super("VcTrackerManager", client, registry);
	}

	override async init(): Promise<void> {
		await connectMongo();
		await getVcStore().ensureIndexes();
		this.log.info("Connected to MongoDB for VC tracking");
	}

	override async ready(): Promise<void> {
		let totalActive = 0;
		for (const guild of this.client.guilds.cache.values()) {
			const snaps = [...guild.voiceStates.cache.values()]
				.filter((vs) => vs.channelId !== null)
				.map(snapshotFromVoiceState);
			totalActive += snaps.length;
			await reconcileGuildVoiceStates(guild.id, snaps);
		}
		this.log.info(
			{ guilds: this.client.guilds.cache.size, activeInVc: totalActive },
			"Reconciled voice states on startup",
		);
	}

	override async stop(): Promise<void> {
		await closeMongo();
	}
}
