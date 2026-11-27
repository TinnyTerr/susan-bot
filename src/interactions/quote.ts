import { defineInteraction } from "../utils/defineInteraction";
import {
  ActionRowBuilder,
  ButtonInteraction,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { config } from "../config";
import { db } from "../db";
import { hasManagerRole } from "../permissions";
import { findPersonByNameOrNickname, getOrCreatePerson } from "../quotes";
import { refreshQuoteBoards } from "../quoteView";

const MODAL_ID = "quote-add-modal";

export async function handleQuoteButton(interaction: ButtonInteraction) {
  const [, action] = interaction.customId.split(":");
  if (action !== "add-modal") return;

  if (!hasManagerRole(interaction, config.quiplash.managerRoleIds)) {
    await interaction.reply({
      content: "You don't have permission to add quotes.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const modal = new ModalBuilder().setCustomId(MODAL_ID).setTitle("Add a Quote");

  const quoteInput = new TextInputBuilder()
    .setCustomId("quote")
    .setLabel("Quote text")
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true);

  const personInput = new TextInputBuilder()
    .setCustomId("person")
    .setLabel("Person (optional)")
    .setStyle(TextInputStyle.Short)
    .setRequired(false);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(quoteInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(personInput),
  );

  await interaction.showModal(modal);
}

export async function handleQuoteModalSubmit(interaction: ModalSubmitInteraction) {
  if (interaction.customId !== MODAL_ID) return;

  const guildId = interaction.guildId;
  if (!guildId) return;

  if (!hasManagerRole(interaction, config.quiplash.managerRoleIds)) {
    await interaction.reply({
      content: "You don't have permission to add quotes.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const text = interaction.fields.getTextInputValue("quote").trim();
  if (!text) {
    await interaction.reply({ content: "Quote text can't be empty.", flags: MessageFlags.Ephemeral });
    return;
  }

  const personInput = interaction.fields.getTextInputValue("person").trim();
  const person = personInput
    ? findPersonByNameOrNickname(guildId, personInput) ?? getOrCreatePerson(guildId, personInput)
    : null;

  const result = db
    .query(
      "INSERT INTO quotes (guildId, text, personId, addedBy, createdAt) VALUES (?, ?, ?, ?, ?)",
    )
    .run(guildId, text, person?.id ?? null, interaction.user.id, Date.now());

  await refreshQuoteBoards(interaction.client, guildId, person?.id ?? null);

  const attribution = person ? ` — **${person.name}**` : "";
  await interaction.reply({
    content: `Added quote #${Number(result.lastInsertRowid)}: "${text}"${attribution}`,
    flags: MessageFlags.Ephemeral,
  });
}

export default [
  defineInteraction({ kind: "button", prefix: "quote:", execute: handleQuoteButton }),
  defineInteraction({ kind: "modal", prefix: MODAL_ID, execute: handleQuoteModalSubmit }),
];
