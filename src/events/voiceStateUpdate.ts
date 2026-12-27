import { Events } from "discord.js";
import { handleVoiceStateChange } from "../services/vcTracker";
import { defineEvent } from "../utils/defineEvent";

export default defineEvent({
	name: Events.VoiceStateUpdate,
	async execute(_registry, _client, oldState, newState) {
		await handleVoiceStateChange(oldState, newState);
	},
});
