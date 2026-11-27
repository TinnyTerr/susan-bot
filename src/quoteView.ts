import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
} from "discord.js";
import { config } from "./config";
import { db, type PersonRow, type QuoteBoardRow, type QuoteRow } from "./db";
import { formatQuote } from "./quotes";

const LEADERBOARD_SIZE = 5;

function buildLeaderboardText(guildId: string): string {
  const rows = db
    .query<{ addedBy: string; count: number }, [string, number]>(
      "SELECT addedBy, COUNT(*) as count FROM quotes WHERE guildId = ? GROUP BY addedBy ORDER BY count DESC LIMIT ?",
    )
    .all(guildId, LEADERBOARD_SIZE);

  if (rows.length === 0) return "No quotes yet.";
  return rows.map((r, i) => `${i + 1}. <@${r.addedBy}> — ${r.count} quote(s)`).join("\n");
}

export function buildLatestQuotesEmbed(guildId: string, person: PersonRow | null): EmbedBuilder {
  const count = config.quiplash.latestDefaultCount;
  const quotes = person
    ? db
        .query<QuoteRow & { personName: string | null }, [string, number, number]>(
          `SELECT q.*, p.name AS personName
           FROM quotes q
           LEFT JOIN people p ON p.id = q.personId
           WHERE q.guildId = ? AND q.personId = ?
           ORDER BY q.id DESC
           LIMIT ?`,
        )
        .all(guildId, person.id, count)
    : db
        .query<QuoteRow & { personName: string | null }, [string, number]>(
          `SELECT q.*, p.name AS personName
           FROM quotes q
           LEFT JOIN people p ON p.id = q.personId
           WHERE q.guildId = ?
           ORDER BY q.id DESC
           LIMIT ?`,
        )
        .all(guildId, count);

  const embed = new EmbedBuilder()
    .setTitle(person ? `Latest Quotes — ${person.name}` : "Latest Quotes")
    .setTimestamp(Date.now());

  embed.setDescription(
    quotes.length === 0
      ? "No quotes stored yet."
      : quotes
          .map((q) => `#${q.id} ${formatQuote(q, q.personName)}`)
          .join("\n")
          .slice(0, 4000),
  );

  embed.addFields({ name: "Top Contributors", value: buildLeaderboardText(guildId) });

  return embed;
}

export function buildQuoteBoardComponents(): ActionRowBuilder<ButtonBuilder>[] {
  const button = new ButtonBuilder()
    .setCustomId("quote:add-modal")
    .setLabel("Add Quote")
    .setStyle(ButtonStyle.Primary);
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(button)];
}

export async function refreshQuoteBoards(
  client: Client,
  guildId: string,
  personId: number | null,
): Promise<void> {
  const boards = db
    .query<QuoteBoardRow, [string]>("SELECT * FROM quote_boards WHERE guildId = ?")
    .all(guildId);

  for (const board of boards) {
    if (board.personId !== null && board.personId !== personId) continue;
    const person = board.personId
      ? db.query<PersonRow, [number]>("SELECT * FROM people WHERE id = ?").get(board.personId) ?? null
      : null;
    try {
      const channel = await client.channels.fetch(board.channelId);
      if (!channel || !channel.isTextBased() || !("messages" in channel)) continue;
      const message = await channel.messages.fetch(board.messageId);
      await message.edit({
        embeds: [buildLatestQuotesEmbed(guildId, person)],
        components: buildQuoteBoardComponents(),
      });
    } catch {
      // board message/channel no longer exists; leave the row, a fresh
      // /quote latest call will recreate it
    }
  }
}
