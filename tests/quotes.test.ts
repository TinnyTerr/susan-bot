import { beforeEach, describe, expect, test } from "bun:test";
import { db } from "../src/db";
import { config } from "../src/config";
import { findPersonByName, getPersonAutocompleteChoices } from "../src/quotes";
import { buildLatestQuotesEmbed } from "../src/quoteView";
import { execute as quoteExecute } from "../src/commands/quote";
import { execute as personExecute } from "../src/commands/person";

const GUILD_ID = "guild-quotes-test";

function mockInteraction(opts: {
  sub: string;
  userId?: string;
  strings?: Record<string, string>;
  integers?: Record<string, number>;
  users?: Record<string, { id: string }>;
}) {
  const replies: any[] = [];
  return {
    guildId: GUILD_ID,
    user: { id: opts.userId ?? "user-1" },
    member: { roles: [] },
    options: {
      getSubcommand: () => opts.sub,
      getString: (name: string, required?: boolean) => {
        const val = opts.strings?.[name] ?? null;
        if (required && val === null) throw new Error(`Missing required string: ${name}`);
        return val;
      },
      getInteger: (name: string, required?: boolean) => {
        const val = opts.integers?.[name] ?? null;
        if (required && val === null) throw new Error(`Missing required integer: ${name}`);
        return val;
      },
      getUser: (name: string, required?: boolean) => {
        const val = opts.users?.[name] ?? null;
        if (required && val === null) throw new Error(`Missing required user: ${name}`);
        return val;
      },
    },
    reply: async (payload: any) => {
      replies.push(payload);
    },
    replies,
  } as any;
}

describe("quotes and people", () => {
  beforeEach(() => {
    db.query("DELETE FROM quote_usage").run();
    db.query("DELETE FROM quotes WHERE guildId = ?").run(GUILD_ID);
    db.query("DELETE FROM person_nicknames WHERE guildId = ?").run(GUILD_ID);
    db.query("DELETE FROM people WHERE guildId = ?").run(GUILD_ID);
    config.adminUserIds = ["admin-1"];
  });

  test("adds quotes with and without a person", async () => {
    const i1 = mockInteraction({
      sub: "add",
      userId: "admin-1",
      strings: { quote: "hello world" },
    });
    await quoteExecute(i1);
    expect(i1.replies[0].content).toContain('Added quote #');
    expect(i1.replies[0].content).toContain('"hello world"');

    const i2 = mockInteraction({
      sub: "add",
      userId: "admin-1",
      strings: { quote: "that was wild", person: "person a" },
    });
    await quoteExecute(i2);
    expect(i2.replies[0].content).toContain('"that was wild" — **person a**');
  });

  test("only admins can link people to Discord users", async () => {
    const nonAdmin = mockInteraction({
      sub: "link",
      userId: "user-1",
      strings: { person: "person a" },
      users: { user: { id: "discord-a" } },
    });
    await personExecute(nonAdmin);
    expect(nonAdmin.replies[0].content).toContain("Only admins");

    const admin = mockInteraction({
      sub: "link",
      userId: "admin-1",
      strings: { person: "person a" },
      users: { user: { id: "discord-a" } },
    });
    await personExecute(admin);
    expect(admin.replies[0].content).toContain("Linked **person a** to <@discord-a>");
  });

  test("linked users can set nicknames for themselves, admins can set for anyone", async () => {
    await personExecute(
      mockInteraction({
        sub: "link",
        userId: "admin-1",
        strings: { person: "person a" },
        users: { user: { id: "discord-a" } },
      }),
    );

    // Linked user sets nickname for themselves (omitting person)
    const selfNick = mockInteraction({
      sub: "nickname-add",
      userId: "discord-a",
      strings: { nickname: "nickname1" },
    });
    await personExecute(selfNick);
    expect(selfNick.replies[0].content).toContain("Added nickname **nickname1** for **person a**");

    // Non-admin cannot set nickname for someone else
    const otherNick = mockInteraction({
      sub: "nickname-add",
      userId: "user-2",
      strings: { nickname: "hack", person: "person a" },
    });
    await personExecute(otherNick);
    expect(otherNick.replies[0].content).toContain("only manage nicknames for yourself");

    // Admin can set nickname for anyone
    const adminNick = mockInteraction({
      sub: "nickname-add",
      userId: "admin-1",
      strings: { nickname: "nickname2", person: "person a" },
    });
    await personExecute(adminNick);
    expect(adminNick.replies[0].content).toContain("Added nickname **nickname2** for **person a**");
  });

  test("autocomplete returns nickname = person and person = person", async () => {
    await personExecute(
      mockInteraction({ sub: "add", strings: { name: "person a" } }),
    );
    await personExecute(
      mockInteraction({ sub: "add", strings: { name: "person b" } }),
    );
    await personExecute(
      mockInteraction({
        sub: "nickname-add",
        userId: "admin-1",
        strings: { nickname: "nickname1", person: "person a" },
      }),
    );
    await personExecute(
      mockInteraction({
        sub: "nickname-add",
        userId: "admin-1",
        strings: { nickname: "nickname2", person: "person a" },
      }),
    );
    await personExecute(
      mockInteraction({
        sub: "nickname-add",
        userId: "admin-1",
        strings: { nickname: "nickname", person: "person b" },
      }),
    );

    const choices = getPersonAutocompleteChoices(GUILD_ID, "");
    expect(choices).toEqual([
      { name: "nickname", value: "person b" },
      { name: "nickname1", value: "person a" },
      { name: "nickname2", value: "person a" },
      { name: "person a", value: "person a" },
      { name: "person b", value: "person b" },
    ]);

    const filtered = getPersonAutocompleteChoices(GUILD_ID, "nickname1");
    expect(filtered).toEqual([{ name: "nickname1", value: "person a" }]);
  });

  test("random quotes support person filtering and repeat-avoidance", async () => {
    await quoteExecute(
      mockInteraction({ sub: "add", userId: "admin-1", strings: { quote: "q1", person: "person a" } }),
    );
    await quoteExecute(
      mockInteraction({ sub: "add", userId: "admin-1", strings: { quote: "q2", person: "person b" } }),
    );

    const randA = mockInteraction({
      sub: "random",
      integers: { count: 1 },
      strings: { person: "person a" },
    });
    await quoteExecute(randA);
    expect(randA.replies[0].content).toContain('"q1" — **person a**');
  });

  test("latest-quotes board embed lists latest quotes and filters by person", async () => {
    await quoteExecute(
      mockInteraction({ sub: "add", userId: "admin-1", strings: { quote: "q1", person: "person a" } }),
    );
    await quoteExecute(
      mockInteraction({ sub: "add", userId: "admin-1", strings: { quote: "q2", person: "person b" } }),
    );

    const allEmbed = buildLatestQuotesEmbed(GUILD_ID, null).toJSON();
    expect(allEmbed.title).toBe("Latest Quotes");
    expect(allEmbed.description).toContain('"q1" — **person a**');
    expect(allEmbed.description).toContain('"q2" — **person b**');
    expect(allEmbed.fields?.[0]?.name).toBe("Top Contributors");
    expect(allEmbed.fields?.[0]?.value).toContain("<@admin-1> — 2 quote(s)");

    const personA = findPersonByName(GUILD_ID, "person a")!;
    const filteredEmbed = buildLatestQuotesEmbed(GUILD_ID, personA).toJSON();
    expect(filteredEmbed.title).toBe("Latest Quotes — person a");
    expect(filteredEmbed.description).toContain('"q1" — **person a**');
    expect(filteredEmbed.description).not.toContain('"q2"');
  });

  test("/quote latest rejects unknown person", async () => {
    const res = mockInteraction({
      sub: "latest",
      userId: "admin-1",
      strings: { person: "nobody" },
    });
    await quoteExecute(res);
    expect(res.replies[0].content).toContain('No person found matching "nobody"');
  });
});
