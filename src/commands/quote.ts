import { defineCommand } from "../utils/defineCommand";
import {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from "discord.js";
import { config } from "../config";
import { db, type QuoteBoardRow, type QuoteRow } from "../db";
import { logger } from "../logger";
import { hasManagerRole } from "../permissions";
import {
  findPersonByNameOrNickname,
  formatQuote,
  getOrCreatePerson,
  getPersonAutocompleteChoices,
} from "../quotes";
import {
  buildLatestQuotesEmbed,
  buildQuoteBoardComponents,
  refreshQuoteBoards,
} from "../quoteView";

export const data = new SlashCommandBuilder()
  .setName("quote")
  .setDescription("Manage and draw quotes")
  .addSubcommand((sub) =>
    sub
      .setName("add")
      .setDescription("Add a quote, optionally attributed to a person")
      .addStringOption((o) =>
        o.setName("quote").setDescription("The quote text").setRequired(true),
      )
      .addStringOption((o) =>
        o
          .setName("person")
          .setDescription("Who said it (optional)")
          .setRequired(false)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("random")
      .setDescription("Draw random quotes")
      .addIntegerOption((o) =>
        o
          .setName("count")
          .setDescription(`How many quotes (default ${config.quiplash.randomDefaultCount})`)
          .setRequired(false),
      )
      .addStringOption((o) =>
        o
          .setName("person")
          .setDescription("Limit to one person")
          .setRequired(false)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("list")
      .setDescription("List stored quotes")
      .addStringOption((o) =>
        o
          .setName("person")
          .setDescription("Limit to one person")
          .setRequired(false)
          .setAutocomplete(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("remove")
      .setDescription("Remove a quote by ID")
      .addIntegerOption((o) =>
        o.setName("id").setDescription("Quote ID").setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName("latest")
      .setDescription("Post/refresh a pinned board of the latest quotes (managers only)")
      .addStringOption((o) =>
        o
          .setName("person")
          .setDescription("Limit the board to one person")
          .setRequired(false)
          .setAutocomplete(true),
      ),
  );

function requireManager(interaction: ChatInputCommandInteraction): boolean {
  return hasManagerRole(interaction, config.quiplash.managerRoleIds);
}

export async function autocomplete(interaction: AutocompleteInteraction) {
  const guildId = interaction.guildId;
  if (!guildId) {
    await interaction.respond([]);
    return;
  }
  const focused = interaction.options.getFocused();
  await interaction.respond(getPersonAutocompleteChoices(guildId, focused));
}

export async function execute(interaction: ChatInputCommandInteraction) {
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId!;

  if (sub === "add") {
    if (!requireManager(interaction)) {
      await interaction.reply({
        content: "You don't have permission to add quotes.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const text = interaction.options.getString("quote", true).trim();
    if (!text) {
      await interaction.reply({
        content: "Quote text can't be empty.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const personInput = interaction.options.getString("person")?.trim();
    const person = personInput
      ? findPersonByNameOrNickname(guildId, personInput) ?? getOrCreatePerson(guildId, personInput)
      : null;

    const result = db
      .query(
        "INSERT INTO quotes (guildId, text, personId, addedBy, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
      .run(guildId, text, person?.id ?? null, interaction.user.id, Date.now());

    await refreshQuoteBoards(interaction.client, guildId, person?.id ?? null);

    const quoteId = Number(result.lastInsertRowid);
    const attribution = person ? ` — **${person.name}**` : "";
    await interaction.reply({
      content: `Added quote #${quoteId}: "${text}"${attribution}`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "random") {
    const count = Math.min(
      Math.max(interaction.options.getInteger("count") ?? config.quiplash.randomDefaultCount, 1),
      20,
    );
    const personInput = interaction.options.getString("person")?.trim();
    const person = personInput ? findPersonByNameOrNickname(guildId, personInput) : null;

    if (personInput && !person) {
      await interaction.reply({
        content: `No person found matching "${personInput}".`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const allQuotes = person
      ? db
          .query<QuoteRow & { personName: string | null }, [string, number]>(
            `SELECT q.*, p.name AS personName
             FROM quotes q
             LEFT JOIN people p ON p.id = q.personId
             WHERE q.guildId = ? AND q.personId = ?`,
          )
          .all(guildId, person.id)
      : db
          .query<QuoteRow & { personName: string | null }, [string]>(
            `SELECT q.*, p.name AS personName
             FROM quotes q
             LEFT JOIN people p ON p.id = q.personId
             WHERE q.guildId = ?`,
          )
          .all(guildId);

    if (allQuotes.length === 0) {
      await interaction.reply({
        content: person
          ? `No quotes found for **${person.name}**.`
          : "No quotes stored yet.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const recentIds = new Set(
      db
        .query<{ quoteId: number }, [number]>(
          "SELECT quoteId FROM quote_usage ORDER BY usedAt DESC LIMIT ?",
        )
        .all(Math.floor(allQuotes.length * 0.75))
        .map((r) => r.quoteId),
    );

    let pool = allQuotes.filter((q) => !recentIds.has(q.id));
    if (pool.length < count) {
      pool = allQuotes;
    }

    const shuffled = [...pool].sort(() => Math.random() - 0.5);
    const chosen = shuffled.slice(0, count);

    const now = Date.now();
    const insertUsage = db.query("INSERT INTO quote_usage (quoteId, usedAt) VALUES (?, ?)");
    db.transaction(() => {
      for (const q of chosen) {
        insertUsage.run(q.id, now);
      }
    })();

    const lines = chosen.map((q, i) => `${i + 1}. ${formatQuote(q, q.personName)}`);
    await interaction.reply({ content: lines.join("\n") });
    return;
  }

  if (sub === "list") {
    const personInput = interaction.options.getString("person")?.trim();
    const person = personInput ? findPersonByNameOrNickname(guildId, personInput) : null;

    if (personInput && !person) {
      await interaction.reply({
        content: `No person found matching "${personInput}".`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const quotes = person
      ? db
          .query<QuoteRow & { personName: string | null }, [string, number]>(
            `SELECT q.*, p.name AS personName
             FROM quotes q
             LEFT JOIN people p ON p.id = q.personId
             WHERE q.guildId = ? AND q.personId = ?
             ORDER BY q.id DESC
             LIMIT 25`,
          )
          .all(guildId, person.id)
      : db
          .query<QuoteRow & { personName: string | null }, [string]>(
            `SELECT q.*, p.name AS personName
             FROM quotes q
             LEFT JOIN people p ON p.id = q.personId
             WHERE q.guildId = ?
             ORDER BY q.id DESC
             LIMIT 25`,
          )
          .all(guildId);

    if (quotes.length === 0) {
      await interaction.reply({
        content: person ? `No quotes found for **${person.name}**.` : "No quotes found.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const lines = quotes.map((q) => `#${q.id} ${formatQuote(q, q.personName)}`);
    await interaction.reply({
      content: lines.join("\n").slice(0, 1900),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "remove") {
    if (!requireManager(interaction)) {
      await interaction.reply({
        content: "You don't have permission to remove quotes.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const id = interaction.options.getInteger("id", true);
    const existing = db
      .query<QuoteRow, [number, string]>("SELECT * FROM quotes WHERE id = ? AND guildId = ?")
      .get(id, guildId);

    if (!existing) {
      await interaction.reply({
        content: `Quote #${id} not found.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    db.query("DELETE FROM quotes WHERE id = ?").run(id);
    db.query("DELETE FROM quote_usage WHERE quoteId = ?").run(id);
    await refreshQuoteBoards(interaction.client, guildId, existing.personId);
    await interaction.reply({
      content: `Removed quote #${id}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (sub === "latest") {
    if (!requireManager(interaction)) {
      await interaction.reply({
        content: "You don't have permission to manage the latest-quotes board.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const personInput = interaction.options.getString("person")?.trim();
    const person = personInput ? findPersonByNameOrNickname(guildId, personInput) : null;
    if (personInput && !person) {
      await interaction.reply({
        content: `No person found matching "${personInput}".`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const embed = buildLatestQuotesEmbed(guildId, person);

    const existing = person
      ? db
          .query<QuoteBoardRow, [string, number]>(
            "SELECT * FROM quote_boards WHERE guildId = ? AND personId = ?",
          )
          .get(guildId, person.id)
      : db
          .query<QuoteBoardRow, [string]>(
            "SELECT * FROM quote_boards WHERE guildId = ? AND personId IS NULL",
          )
          .get(guildId);

    if (existing) {
      try {
        const channel = await interaction.client.channels.fetch(existing.channelId);
        if (channel && channel.isTextBased() && "messages" in channel) {
          const message = await channel.messages.fetch(existing.messageId);
          await message.edit({ embeds: [embed], components: buildQuoteBoardComponents() });
          if (!message.pinned) await message.pin();
          await interaction.reply({
            content: `Refreshed the latest-quotes board in <#${existing.channelId}>.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
      } catch {
        // old board message/channel is gone; fall through and recreate it
      }
    }

    const channel = interaction.channel;
    if (!channel || !channel.isTextBased() || !("send" in channel)) {
      await interaction.reply({
        content: "Can't post a board in this channel.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const message = await channel.send({ embeds: [embed], components: buildQuoteBoardComponents() });
    try {
      await message.pin();
    } catch (err) {
      logger.error({ err }, "Failed to pin quote latest-quotes board");
    }

    if (existing) {
      db.query(
        "UPDATE quote_boards SET channelId = ?, messageId = ?, createdAt = ? WHERE id = ?",
      ).run(channel.id, message.id, Date.now(), existing.id);
    } else {
      db.query(
        "INSERT INTO quote_boards (guildId, channelId, messageId, personId, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).run(guildId, channel.id, message.id, person?.id ?? null, Date.now());
    }

    await interaction.reply({
      content: `Posted and pinned the latest-quotes board in <#${channel.id}>. It'll stay updated automatically.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
}

export default defineCommand({ data, execute, autocomplete });
