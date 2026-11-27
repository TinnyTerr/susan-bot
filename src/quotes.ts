import { db, type PersonRow, type QuoteRow } from "./db";

export function findPersonByName(
	guildId: string,
	name: string,
): PersonRow | null {
	return (
		db
			.query<PersonRow, [string, string]>(
				"SELECT * FROM people WHERE guildId = ? AND name = ? COLLATE NOCASE",
			)
			.get(guildId, name.trim()) ?? null
	);
}

export function findPersonByNameOrNickname(
	guildId: string,
	query: string,
): PersonRow | null {
	const trimmed = query.trim();
	const direct = findPersonByName(guildId, trimmed);
	if (direct) return direct;

	return (
		db
			.query<PersonRow, [string, string]>(
				`SELECT p.* FROM people p
         JOIN person_nicknames n ON n.personId = p.id
         WHERE p.guildId = ? AND n.nickname = ? COLLATE NOCASE
         LIMIT 1`,
			)
			.get(guildId, trimmed) ?? null
	);
}

export function findPersonByDiscordUser(
	guildId: string,
	discordUserId: string,
): PersonRow | null {
	return (
		db
			.query<PersonRow, [string, string]>(
				"SELECT * FROM people WHERE guildId = ? AND discordUserId = ?",
			)
			.get(guildId, discordUserId) ?? null
	);
}

export function getOrCreatePerson(guildId: string, name: string): PersonRow {
	const trimmed = name.trim();
	const existing = findPersonByName(guildId, trimmed);
	if (existing) return existing;

	const result = db
		.query("INSERT INTO people (guildId, name, createdAt) VALUES (?, ?, ?)")
		.run(guildId, trimmed, Date.now());

	return db
		.query<PersonRow, [number]>("SELECT * FROM people WHERE id = ?")
		.get(Number(result.lastInsertRowid))!;
}

/**
 * Builds Discord autocomplete choices for people and their nicknames.
 * Each nickname maps to its person's canonical name (`{ name: nickname, value: person.name }`),
 * and each person also has `{ name: person.name, value: person.name }`.
 */
export function getPersonAutocompleteChoices(
	guildId: string,
	focused: string,
): { name: string; value: string }[] {
	const needle = focused.trim().toLowerCase();

	const people = db
		.query<PersonRow, [string]>(
			"SELECT * FROM people WHERE guildId = ? ORDER BY name ASC",
		)
		.all(guildId);

	const nicknames = db
		.query<{ nickname: string; personName: string }, [string]>(
			`SELECT n.nickname, p.name AS personName
       FROM person_nicknames n
       JOIN people p ON p.id = n.personId
       WHERE n.guildId = ?
       ORDER BY n.nickname ASC`,
		)
		.all(guildId);

	const choices: { name: string; value: string }[] = [];

	for (const n of nicknames) {
		choices.push({ name: n.nickname, value: n.personName });
	}
	for (const p of people) {
		choices.push({ name: p.name, value: p.name });
	}

	const filtered = needle
		? choices.filter(
				(c) =>
					c.name.toLowerCase().includes(needle) ||
					c.value.toLowerCase().includes(needle),
			)
		: choices;

	return filtered.slice(0, 25);
}

export function getPersonDisplayName(
	person: Pick<PersonRow, "name" | "defaultName">,
): string {
	return person.defaultName ?? person.name;
}

export function formatQuote(
	quote: QuoteRow,
	personName?: string | null,
): string {
	return personName ? `"${quote.text}" — **${personName}**` : `"${quote.text}"`;
}
