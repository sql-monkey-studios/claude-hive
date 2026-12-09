import { describe, expect, it } from "vitest";
import { ASK_EVERY_MS, type GameReport, ASK_MARKER, DiscordIntake, IntakeLedger, compareIds, discordRest, intakeBody, intakeTitle, type DiscordApi, type DiscordChannel, type DiscordMessage } from "../src/server/discord.js";
import { HubDb } from "../src/server/db.js";
import { decisionItems } from "../src/server/state.js";
import type { GhIssue } from "../src/server/github.js";

const GUILD = "1000000000000000001";
const PROJECT = { id: "pickfight", repo: "tkneeland/pickfight" };
const BUGS: DiscordChannel = { id: "2000000000000000001", name: "pickfight-bugs", type: 0 };

/** a fake Discord API: messages per channel id, ascending; replies recorded; no network */
function fakeApi(channels: DiscordChannel[], messages: Record<string, DiscordMessage[]>) {
  const replies: { channelId: string; messageId: string; text: string; mention?: string }[] = [];
  const sent: { channelId: string; text: string }[] = [];
  const api: DiscordApi & { replies: typeof replies; failReplies: boolean; sent: typeof sent } = {
    replies,
    sent,
    failReplies: false,
    send: async (channelId, text) => {
      if (api.failReplies) throw new Error("Discord 403 for POST /channels/x/messages");
      sent.push({ channelId, text });
      return `80000000${sent.length}`;
    },
    channels: async () => channels,
    latestMessageId: async (c) => messages[c]?.at(-1)?.id ?? null,
    messagesAfter: async (c, after, limit) => (messages[c] ?? []).filter((m) => compareIds(m.id, after) > 0).slice(0, limit),
    reply: async (channelId, messageId, text, mention) => {
      if (api.failReplies) throw new Error("Discord 403 for POST /channels/x/messages");
      replies.push({ channelId, messageId, text, ...(mention ? { mention } : {}) });
      return `90000000${replies.length}`;
    },
    message: async (c, id) => (messages[c] ?? []).find((m) => m.id === id) ?? null,
  };
  return api;
}

/** a fake GitHub: createIssue numbers issues from 100; `failNext` makes the next call throw */
function fakeGitHub() {
  const created: { repo: string; title: string; body: string; labels: string[] }[] = [];
  const comments: { repo: string; n: number; body: string }[] = [];
  const onIssue: Record<number, { id: number; body: string }[]> = {};
  const gh = {
    created,
    comments,
    onIssue,
    failNext: false,
    comment: async (repo: string, n: number, body: string) => {
      comments.push({ repo, n, body });
    },
    issueComments: async (_repo: string, n: number) => (onIssue[n] ?? []) as never[],
    createIssue: async (repo: string, title: string, body: string, labels: string[]) => {
      if (gh.failNext) {
        gh.failNext = false;
        throw new Error("GitHub 422 for POST /repos/x/issues");
      }
      created.push({ repo, title, body, labels });
      return { number: 99 + created.length, html_url: `https://github.com/${repo}/issues/${99 + created.length}` };
    },
  };
  return gh;
}

const player = (id: string, content: string, username = "dana_p", extra: Partial<DiscordMessage> = {}): DiscordMessage => ({
  id,
  content,
  author: { username },
  ...extra,
});

function setup(messages: DiscordMessage[], channels: DiscordChannel[] = [BUGS], clock = { now: 0 }) {
  const raw = new HubDb(":memory:").raw;
  const api = fakeApi(channels, { [BUGS.id]: messages });
  const github = fakeGitHub();
  const logs: string[] = [];
  const make = () => new DiscordIntake({ api, guildId: GUILD, projects: [PROJECT], ledger: new IntakeLedger(raw), github, log: (l) => logs.push(l), now: () => clock.now });
  return { api, github, logs, intake: make(), make, clock };
}

describe("Discord intake (#377)", () => {
  it("is off with the reason when the bot token or the guild is not set, and reads nothing", async () => {
    const github = fakeGitHub();
    const noToken = new DiscordIntake({ api: null, guildId: GUILD, projects: [PROJECT], ledger: new IntakeLedger(new HubDb(":memory:").raw), github, log: () => {} });
    await noToken.tick();
    expect(noToken.status("pickfight")).toEqual({ state: "off", channel: null, reason: "DISCORD_BOT_TOKEN is not set on the hub" });
    const api = fakeApi([BUGS], { [BUGS.id]: [player("100000001", "hi")] });
    const noGuild = new DiscordIntake({ api, guildId: null, projects: [PROJECT], ledger: new IntakeLedger(new HubDb(":memory:").raw), github, log: () => {} });
    await noGuild.tick();
    expect(noGuild.status("pickfight")?.reason).toBe("DISCORD_GUILD_ID is not set on the hub");
    expect(github.created).toHaveLength(0);
    expect(noGuild.status("unknown")).toBeNull();
  });

  it("starts at the newest message on the first read and files no older history", async () => {
    const { intake, github } = setup([player("100000001", "old report"), player("100000002", "older still")]);
    await intake.tick();
    expect(github.created).toHaveLength(0);
    expect(intake.status("pickfight")).toEqual({ state: "on", channel: "pickfight-bugs", reason: null });
  });

  it("files each new player message as a needs-triage issue that the decisions panel lists, and says nothing in Discord", async () => {
    const { intake, github, api } = setup([player("100000001", "old")]);
    await intake.tick();
    (api as unknown as { messagesAfter: unknown }).messagesAfter = async (c: string, after: string) =>
      compareIds("100000002", after) > 0 ? [player("100000002", "The door sticks on level 3\n\nsecond para", "dana_p")] : [];
    await intake.tick();
    expect(github.created).toHaveLength(1);
    const filed = github.created[0]!;
    expect(filed.repo).toBe("tkneeland/pickfight");
    expect(filed.labels).toEqual(["needs-triage"]);
    expect(filed.title).toBe("[Discord #pickfight-bugs] The door sticks on level 3 second para");
    expect(filed.body.split("\n")[0]).toBe("Discord message: 100000002");
    expect(filed.body).toContain(`https://discord.com/channels/${GUILD}/${BUGS.id}/100000002`);
    // the hub's own decisions reader picks the issue up as a suggestion from #pickfight-bugs
    const issue = { number: 100, title: filed.title, html_url: "x", body: filed.body, labels: [{ name: "needs-triage" }], assignees: [], user: null, state: "open" } as GhIssue;
    expect(decisionItems([issue])).toEqual([
      expect.objectContaining({ kind: "suggestion", author: "dana_p", channel: "pickfight-bugs", discordId: "100000002", quote: "The door sticks on level 3" }),
    ]);
    expect(api.replies).toEqual([]);
  });

  it("skips bot, system and empty messages and still moves past them", async () => {
    const { intake, github, api } = setup([]);
    await intake.tick();
    const msgs = [
      player("100000002", "bot chatter", "somebot", { author: { username: "somebot", bot: true } }),
      player("100000003", "joined", "dana_p", { type: 7 }),
      player("100000004", "   "),
      player("100000005", "", "dana_p", { attachments: [{ url: "https://cdn.discordapp.com/a.png", filename: "a.png" }] }),
    ];
    (api as unknown as { messagesAfter: unknown }).messagesAfter = async (_c: string, after: string) => msgs.filter((m) => compareIds(m.id, after) > 0);
    await intake.tick();
    expect(github.created).toHaveLength(1);
    expect(github.created[0]!.title).toBe("[Discord #pickfight-bugs] (attachment only)");
    expect(github.created[0]!.body).toContain("- https://cdn.discordapp.com/a.png");
  });

  it("files a message once: another read, or a restarted intake on the same db, does not refile it", async () => {
    const raw = new HubDb(":memory:").raw;
    const github = fakeGitHub();
    const msgs = [player("100000001", "first")];
    const api = fakeApi([BUGS], { [BUGS.id]: msgs });
    const make = () => new DiscordIntake({ api, guildId: GUILD, projects: [PROJECT], ledger: new IntakeLedger(raw), github, log: () => {} });
    await make().tick(); // first read: cursor at 100000001
    msgs.push(player("100000002", "second"));
    await make().tick();
    await make().tick();
    await make().tick();
    expect(github.created.map((c) => c.body.split("\n")[0])).toEqual(["Discord message: 100000002"]);
    expect(api.replies).toHaveLength(0);
  });

  it("retries a message whose filing failed, and keeps the order of the messages after it", async () => {
    const { intake, github, api } = setup([]);
    await intake.tick();
    const msgs = [player("100000002", "one"), player("100000003", "two")];
    (api as unknown as { messagesAfter: unknown }).messagesAfter = async (_c: string, after: string) => msgs.filter((m) => compareIds(m.id, after) > 0);
    github.failNext = true;
    await intake.tick();
    expect(github.created).toHaveLength(0);
    expect(intake.status("pickfight")?.reason).toMatch(/read failed: GitHub 422/);
    await intake.tick();
    expect(github.created.map((c) => c.body.split("\n")[0])).toEqual(["Discord message: 100000002", "Discord message: 100000003"]);
    expect(intake.status("pickfight")?.reason).toBeNull();
  });

  it("asks the player only the triagemaster's follow-up question, @mentioning them, once; their reply joins the issue", async () => {
    const msgs: DiscordMessage[] = [];
    const { intake, github, api, clock } = setup(msgs);
    await intake.tick();
    msgs.push(player("100000002", "its broken", "dana_p", { author: { id: "555", username: "dana_p" } }));
    await intake.tick();
    expect(github.created).toHaveLength(1);
    // a comment without the marker is not for the player
    github.onIssue[100] = [{ id: 1, body: "Triaged: too vague." }];
    clock.now += ASK_EVERY_MS;
    await intake.tick();
    expect(api.replies).toEqual([]);
    github.onIssue[100]!.push({ id: 2, body: `${ASK_MARKER}\nWhich level, and what did you click before it broke?` });
    clock.now += ASK_EVERY_MS;
    await intake.tick();
    clock.now += ASK_EVERY_MS;
    await intake.tick();
    expect(api.replies).toEqual([{ channelId: BUGS.id, messageId: "100000002", text: "<@555> Which level, and what did you click before it broke?", mention: "555" }]);
    // the player answers the bot's question: a comment on #100, not a new issue
    msgs.push(player("100000003", "level 2, the @shop button", "dana_p", { type: 19, message_reference: { message_id: "900000001" } }));
    await intake.tick();
    await intake.tick();
    expect(github.created).toHaveLength(1);
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]).toMatchObject({ repo: "tkneeland/pickfight", n: 100 });
    expect(github.comments[0]!.body).toContain("dana_p replied on Discord:\n\n> level 2, the @\u200bshop button");
  });

  it("reports a project whose server has no #<id>-bugs channel, without reading anything", async () => {
    const { intake, github } = setup([], [{ id: "3", name: "derelict-bugs", type: 0 }]);
    await intake.tick();
    expect(intake.status("pickfight")).toEqual({ state: "no-channel", channel: "pickfight-bugs", reason: "the server has no text channel #pickfight-bugs" });
    expect(github.created).toHaveLength(0);
  });

  it("ignores a channel of the right name that is not a text channel", async () => {
    const { intake } = setup([], [{ id: "4", name: "pickfight-bugs", type: 2 }]);
    await intake.tick();
    expect(intake.status("pickfight")?.state).toBe("no-channel");
  });

  it("splits @ mentions so a player cannot ping GitHub users, and keeps the text otherwise", () => {
    const body = intakeBody(player("100000002", "ping @tkneeland please"), "pickfight-bugs", BUGS.id, GUILD);
    expect(body).not.toContain("@tkneeland");
    expect(body).toContain("ping @​tkneeland please");
    expect(intakeTitle("pickfight-bugs", "x".repeat(200))).toHaveLength("[Discord #pickfight-bugs] ".length + 80);
  });

  it("pages through a backlog of more than one page of new messages, oldest first", async () => {
    const { intake, github, api } = setup([]);
    await intake.tick();
    const msgs = Array.from({ length: 150 }, (_, i) => player(String(100000002 + i), `report ${i}`));
    (api as unknown as { messagesAfter: unknown }).messagesAfter = async (_c: string, after: string, limit: number) =>
      msgs.filter((m) => compareIds(m.id, after) > 0).slice(0, limit);
    await intake.tick();
    expect(github.created).toHaveLength(150);
    expect(github.created[0]!.body.split("\n")[0]).toBe("Discord message: 100000002");
    expect(github.created[149]!.body.split("\n")[0]).toBe(`Discord message: ${100000002 + 149}`);
  });

  it("orders Discord snowflakes by length, then text", () => {
    expect(compareIds("999", "1000")).toBeLessThan(0);
    expect(compareIds("1000000000000000010", "1000000000000000009")).toBeGreaterThan(0);
  });
});

describe("discordRest (#377)", () => {
  it("sends the bot token only as an Authorization header and posts replies with no pings", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/messages?limit=1")) return new Response(JSON.stringify([{ id: "55", content: "", author: { username: "x" } }]), { status: 200 });
      if (String(url).includes("/messages?after=")) return new Response("[]", { status: 200 });
      if (init.method === "POST") return new Response(JSON.stringify({ id: "56" }), { status: 200 });
      return new Response(JSON.stringify([BUGS]), { status: 200 });
    }) as typeof fetch;
    const api = discordRest("SECRET-TOKEN", fetchImpl);
    expect(await api.channels(GUILD)).toEqual([BUGS]);
    expect(await api.latestMessageId(BUGS.id)).toBe("55");
    expect(await api.messagesAfter(BUGS.id, "50", 100)).toEqual([]);
    await api.reply(BUGS.id, "55", "filed");
    expect(calls[0]!.url).toBe(`https://discord.com/api/v10/guilds/${GUILD}/channels`);
    for (const c of calls) expect((c.init.headers as Record<string, string>).Authorization).toBe("Bot SECRET-TOKEN");
    const post = JSON.parse(String(calls[3]!.init.body));
    expect(post).toEqual({ content: "filed", message_reference: { message_id: "55", fail_if_not_exists: false }, allowed_mentions: { parse: [] } });
  });

  it("reports a failed call by status and path only, never the token", async () => {
    const api = discordRest("SECRET-TOKEN", (async () => new Response("nope", { status: 403 })) as typeof fetch);
    const err = await api.channels(GUILD).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`Discord 403 for GET /guilds/${GUILD}/channels`);
    expect((err as Error).message).not.toContain("SECRET-TOKEN");
  });
});

describe("in-game reports (match3 #204)", () => {
  const report: GameReport = { type: "Bug", text: "the shop froze @everyone", name: "Dana", version: "0.275", context: "Round: 3\nGold: 40" };

  it("posts to the project's bug channel and files the needs-triage issue itself", async () => {
    const { api, github, intake } = setup([]);
    expect(await intake.submit("pickfight", report)).toEqual({ ok: true });
    expect(api.sent).toEqual([{ channelId: BUGS.id, text: "**In-game report: Bug** from Dana (build 0.275)\nthe shop froze @everyone" }]);
    expect(github.created).toHaveLength(1);
    const issue = github.created[0];
    expect(issue.labels).toEqual(["needs-triage"]);
    expect(issue.title).toBe("[Discord #pickfight-bugs] Bug: the shop froze @everyone");
    expect(issue.body).toContain("Discord message: 800000001");
    expect(issue.body).toContain("Source: Dana (in-game) in #pickfight-bugs,");
    expect(issue.body).toContain("Context:\n```\nRound: 3\nGold: 40\n```");
    expect(issue.body).not.toContain("@everyone");
  });

  it("does not file the report again when the channel is read later", async () => {
    const messages = [player("100000001", "old")];
    const { github, intake } = setup(messages);
    await intake.tick(); // the first read sets the cursor
    await intake.submit("pickfight", report);
    messages.push({ id: "800000001", content: "**In-game report: Bug** from Dana", author: { username: "hive", bot: true } });
    await intake.tick();
    expect(github.created).toHaveLength(1);
  });

  it("says why it cannot take a report: unknown project, intake off, no channel, Discord failure", async () => {
    const { intake } = setup([]);
    expect(await intake.submit("nope", report)).toEqual({ ok: false, status: 404, error: "unknown project nope" });
    const off = new DiscordIntake({ api: null, guildId: GUILD, projects: [PROJECT], ledger: new IntakeLedger(new HubDb(":memory:").raw), github: fakeGitHub(), log: () => {} });
    expect(await off.submit("pickfight", report)).toEqual({ ok: false, status: 503, error: "reports are off on the hub" });
    const noChannel = setup([], []);
    expect(await noChannel.intake.submit("pickfight", report)).toEqual({ ok: false, status: 503, error: "the server has no text channel #pickfight-bugs" });
    const failing = setup([]);
    failing.api.failReplies = true;
    expect(await failing.intake.submit("pickfight", report)).toEqual({ ok: false, status: 502, error: "could not post the report" });
    expect(failing.github.created).toHaveLength(0);
  });

  it("still answers ok when the post went out but the issue could not be filed, so the game does not re-send it", async () => {
    const { api, github, intake, logs } = setup([]);
    github.failNext = true;
    expect(await intake.submit("pickfight", report)).toEqual({ ok: true });
    expect(api.sent).toHaveLength(1);
    expect(logs.some((l) => l.includes("posted to #pickfight-bugs but not filed"))).toBe(true);
  });
});
