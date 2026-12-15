import {
	type AutocompleteInteraction,
	type ChatInputCommandInteraction,
	MessageFlags,
	SlashCommandBuilder,
} from "discord.js";
import { db, type PersonNicknameRow, type PersonRow } from "../db";
import { isAdmin } from "../permissions";
import {
	findPersonByDiscordUser,
	findPersonByNameOrNickname,
	getOrCreatePerson,
	getPersonAutocompleteChoices,
} from "../quotes";
import { defineCommand } from "../utils/defineCommand";

export const data = new SlashCommandBuilder()
	.setName("person")
	.setDescription("Manage people, Discord links, and nicknames for quotes")
	.addSubcommand((sub) =>
		sub
			.setName("add")
			.setDescription("Add a person")
			.addStringOption((o) =>
				o.setName("name").setDescription("Person's name").setRequired(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("link")
			.setDescription("Link a person to a Discord user (admins only)")
			.addStringOption((o) =>
				o
					.setName("person")
					.setDescription("Person name")
					.setRequired(true)
					.setAutocomplete(true),
			)
			.addUserOption((o) =>
				o
					.setName("user")
					.setDescription("Discord user to link")
					.setRequired(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("unlink")
			.setDescription("Unlink a person from their Discord user (admins only)")
			.addStringOption((o) =>
				o
					.setName("person")
					.setDescription("Person name")
					.setRequired(true)
					.setAutocomplete(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("nickname-add")
			.setDescription(
				"Add a nickname for yourself (if linked) or for a person (admins)",
			)
			.addStringOption((o) =>
				o
					.setName("nickname")
					.setDescription("The nickname to add")
					.setRequired(true),
			)
			.addStringOption((o) =>
				o
					.setName("person")
					.setDescription("Person (omit to use your own linked person)")
					.setRequired(false)
					.setAutocomplete(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("nickname-remove")
			.setDescription(
				"Remove a nickname for yourself (if linked) or for a person (admins)",
			)
			.addStringOption((o) =>
				o
					.setName("nickname")
					.setDescription("The nickname to remove")
					.setRequired(true),
			)
			.addStringOption((o) =>
				o
					.setName("person")
					.setDescription("Person (omit to use your own linked person)")
					.setRequired(false)
					.setAutocomplete(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("default")
			.setDescription(
				"Set the default display name for a person (unlinked or admin)",
			)
			.addStringOption((o) =>
				o
					.setName("name")
					.setDescription("Default display name to show on quotes")
					.setRequired(true),
			)
			.addStringOption((o) =>
				o
					.setName("person")
					.setDescription("Person (omit to use your own linked person)")
					.setRequired(false)
					.setAutocomplete(true),
			),
	)
	.addSubcommand((sub) =>
		sub
			.setName("list")
			.setDescription("List people, their Discord links, and nicknames"),
	);

export async function autocomplete(interaction: AutocompleteInteraction) {
	const guildId = interaction.guildId;
	if (!guildId) {
		await interaction.respond([]);
		return;
	}
	const focused = interaction.options.getFocused();
	await interaction.respond(getPersonAutocompleteChoices(guildId, focused));
}

function resolveTargetPerson(
	interaction: ChatInputCommandInteraction,
	guildId: string,
	personInput: string | null,
): { person: PersonRow } | { error: string } {
	if (!personInput) {
		const linked = findPersonByDiscordUser(guildId, interaction.user.id);
		if (!linked) {
			return {
				error:
					"You are not linked to a person. Ask an admin to link you with `/person link`, or specify a person (admins only).",
			};
		}
		return { person: linked };
	}

	const found = findPersonByNameOrNickname(guildId, personInput);
	if (!found) {
		return { error: `No person found matching "${personInput}".` };
	}

	if (!isAdmin(interaction) && found.discordUserId !== interaction.user.id) {
		return { error: "You can only manage nicknames for yourself." };
	}

	return { person: found };
}

export async function execute(interaction: ChatInputCommandInteraction) {
	const sub = interaction.options.getSubcommand();
	const guildId = interaction.guildId!;

	if (sub === "add") {
		const name = interaction.options.getString("name", true).trim();
		if (!name) {
			await interaction.reply({
				content: "Name can't be empty.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}
		const person = getOrCreatePerson(guildId, name);
		await interaction.reply({
			content: `Person **${person.name}** is ready.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "link") {
		if (!isAdmin(interaction)) {
			await interaction.reply({
				content: "Only admins can link people to Discord users.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const personInput = interaction.options.getString("person", true).trim();
		const user = interaction.options.getUser("user", true);
		const person =
			findPersonByNameOrNickname(guildId, personInput) ??
			getOrCreatePerson(guildId, personInput);

		db.query("UPDATE people SET discordUserId = ? WHERE id = ?").run(
			user.id,
			person.id,
		);
		await interaction.reply({
			content: `Linked **${person.name}** to <@${user.id}>.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "unlink") {
		if (!isAdmin(interaction)) {
			await interaction.reply({
				content: "Only admins can unlink people from Discord users.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const personInput = interaction.options.getString("person", true).trim();
		const person = findPersonByNameOrNickname(guildId, personInput);
		if (!person) {
			await interaction.reply({
				content: `No person found matching "${personInput}".`,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		db.query("UPDATE people SET discordUserId = NULL WHERE id = ?").run(
			person.id,
		);
		await interaction.reply({
			content: `Unlinked **${person.name}** from Discord.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "nickname-add") {
		const nickname = interaction.options.getString("nickname", true).trim();
		if (!nickname) {
			await interaction.reply({
				content: "Nickname can't be empty.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const personInput = interaction.options.getString("person")?.trim() ?? null;
		const resolved = resolveTargetPerson(interaction, guildId, personInput);
		if ("error" in resolved) {
			await interaction.reply({
				content: resolved.error,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		db.query(
			"INSERT OR IGNORE INTO person_nicknames (guildId, personId, nickname, addedBy, createdAt) VALUES (?, ?, ?, ?, ?)",
		).run(
			guildId,
			resolved.person.id,
			nickname,
			interaction.user.id,
			Date.now(),
		);

		await interaction.reply({
			content: `Added nickname **${nickname}** for **${resolved.person.name}**.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "nickname-remove") {
		const nickname = interaction.options.getString("nickname", true).trim();
		const personInput = interaction.options.getString("person")?.trim() ?? null;
		const resolved = resolveTargetPerson(interaction, guildId, personInput);
		if ("error" in resolved) {
			await interaction.reply({
				content: resolved.error,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const result = db
			.query(
				"DELETE FROM person_nicknames WHERE guildId = ? AND personId = ? AND nickname = ? COLLATE NOCASE",
			)
			.run(guildId, resolved.person.id, nickname);

		if (result.changes === 0) {
			await interaction.reply({
				content: `Nickname "${nickname}" not found for **${resolved.person.name}**.`,
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		await interaction.reply({
			content: `Removed nickname **${nickname}** from **${resolved.person.name}**.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "default") {
		const defaultName = interaction.options.getString("name", true).trim();
		if (!defaultName) {
			await interaction.reply({
				content: "Default name can't be empty.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const personInput = interaction.options.getString("person")?.trim() ?? null;
		let target: PersonRow | null = null;
		if (!personInput) {
			target = findPersonByDiscordUser(guildId, interaction.user.id);
			if (!target) {
				await interaction.reply({
					content:
						"You are not linked to a person. Specify a person or ask an admin to link you.",
					flags: MessageFlags.Ephemeral,
				});
				return;
			}
		} else {
			target = findPersonByNameOrNickname(guildId, personInput);
			if (!target) {
				await interaction.reply({
					content: `No person found matching "${personInput}".`,
					flags: MessageFlags.Ephemeral,
				});
				return;
			}
			if (
				target.discordUserId &&
				target.discordUserId !== interaction.user.id &&
				!isAdmin(interaction)
			) {
				await interaction.reply({
					content:
						"That person is linked to a Discord user. Only they or an admin can change their default.",
					flags: MessageFlags.Ephemeral,
				});
				return;
			}
		}

		db.query("UPDATE people SET defaultName = ? WHERE id = ?").run(
			defaultName,
			target.id,
		);
		await interaction.reply({
			content: `Default display name for **${target.name}** set to **${defaultName}**.`,
			flags: MessageFlags.Ephemeral,
		});
		return;
	}

	if (sub === "list") {
		const people = db
			.query<PersonRow, [string]>(
				"SELECT * FROM people WHERE guildId = ? ORDER BY name ASC",
			)
			.all(guildId);

		if (people.length === 0) {
			await interaction.reply({
				content: "No people recorded yet.",
				flags: MessageFlags.Ephemeral,
			});
			return;
		}

		const nicknames = db
			.query<PersonNicknameRow, [string]>(
				"SELECT * FROM person_nicknames WHERE guildId = ?",
			)
			.all(guildId);

		const byPerson = new Map<number, string[]>();
		for (const n of nicknames) {
			const list = byPerson.get(n.personId) ?? [];
			list.push(n.nickname);
			byPerson.set(n.personId, list);
		}

		const lines = people.map((p) => {
			const link = p.discordUserId ? ` (<@${p.discordUserId}>)` : "";
			const nicks = byPerson.get(p.id);
			const nickStr =
				nicks && nicks.length > 0 ? ` — nicknames: ${nicks.join(", ")}` : "";
			return `• **${p.name}**${link}${nickStr}`;
		});

		await interaction.reply({
			content: lines.join("\n").slice(0, 1900),
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
}

export default defineCommand({ data, execute, autocomplete });
