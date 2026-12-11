import { describe, expect, it } from "vitest";
import { createApp, type StoreView } from "../src/server/app.js";
import { signSession } from "../src/server/auth.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { HubDb } from "../src/server/db.js";
import { Followups, parseFollows } from "../src/server/followups.js";
import type { GhIssue } from "../src/server/github.js";
import { Relay } from "../src/server/relay.js";
import { VoiceHub } from "../src/server/voice.js";
import type { ChatMessage } from "../src/shared/types.js";

const T0 = 1_763_600_000_000;

function setup() {
  const db = new HubDb(":memory:");
  const posted: Omit<ChatMessage, "id" | "time">[] = [];
  const sent: string[] = [];
  const gh = new Map<string, GhIssue | null>();
  const settings = { offlineHours: "6" } as Record<string, string>;
  let clock = T0;
  let ghDown = false;
  const post = (m: Omit<ChatMessage, "id" | "time">) => void posted.push(m);
  const relay = new Relay({
    db: db.raw,
    projects: () => [{ id: "pf", name: "Pickfight" }],
    triagemaster: () => "tm1",
    handles: () => new Set(["tm1", "sam"]),
    publish: async (_p, text) => void sent.push(text),
    post,
    now: () => clock,
  });
  const fu = new Followups({
    db: db.raw,
    projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
    github: {
      issue: async (repo, n) => {
        if (ghDown) throw new Error("GitHub 502");
        return gh.get(`${repo}#${n}`) ?? null;
      },
    },
    setting: (k) => settings[k] ?? null,
    relay,
    post,
    now: () => clock,
  });
  const say = (text: string, login = "sam", tab = "pf") =>
    fu.command(login, { id: "m1", time: 1, author: login, text, tab, status: "done", replyTo: null, host: null, redacted: false });
  const item = (over: Partial<GhIssue>): GhIssue =>
    ({ number: 92, title: "Add follow-ups", html_url: "https://github.com/o/pf/pull/92", body: null, labels: [], assignees: [], user: null, state: "open", ...over });
  return { db, fu, posted, sent, gh, settings, say, item, tick: (s: number) => (clock += s * 1000), down: (v: boolean) => (ghDown = v), relay };
}

describe("followups", () => {
  it("creates a follow-up on a PR and lists it", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({ pull_request: { merged_at: null } }));
    expect(await t.say("/follow #92")).toMatch(/Following \[o\/pf#92\].*Add follow-ups.*7 days/);
    expect(await t.say("/followups")).toMatch(/#1 \[o\/pf#92\].*pf tab, 7d left/);
    expect(await t.say("/followups", "tm1")).toMatch(/no follow-ups/);
    expect(await t.say("/follow #92")).toMatch(/already following/);
  });

  it("takes a repo, a URL and a day count", async () => {
    const t = setup();
    t.gh.set("x/y#3", t.item({ number: 3, html_url: "https://github.com/x/y/issues/3" }));
    expect(await t.say("/follow https://github.com/x/y/issues/3 2d")).toMatch(/Following .*x\/y#3.*2 days/);
    expect(t.fu.list("sam")[0]).toMatchObject({ kind: "issue", repo: "x/y", number: 3 });
    expect(t.fu.list("sam")[0]!.expires - t.fu.list("sam")[0]!.created).toBe(2 * 86400);
    t.gh.set("o/pf#5", t.item({ number: 5 }));
    await t.say("/follow #5 99d");
    expect(t.fu.list("sam")[1]).toMatchObject({ repo: "o/pf", number: 5 });
    expect(t.fu.list("sam")[1]!.expires - t.fu.list("sam")[1]!.created).toBe(30 * 86400);
    // the Overview tab has no repo of its own: a bare #n there asks which repo
    expect(await t.say("/follow #5", "sam", "studio")).toMatch(/Say which repo/);
  });

  it("explains a bad command", async () => {
    const t = setup();
    expect(await t.say("/follow")).toMatch(/Follow-ups/);
    expect(await t.say("/follow banana")).toMatch(/Follow-ups/);
    expect(await t.say("/follow setting nope")).toMatch(/Which setting/);
    expect(await t.say("/follow q999")).toMatch(/don't know a relay/);
  });

  it("pings once when a PR merges", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({ pull_request: { merged_at: null } }));
    await t.say("/follow #92");
    await t.fu.check();
    expect(t.posted).toHaveLength(0);
    t.gh.set("o/pf#92", t.item({ state: "closed", pull_request: { merged_at: "2026-11-26T00:00:00Z" } }));
    await t.fu.check();
    await t.fu.check();
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toMatchObject({ author: "hive", tab: "pf", status: "done" });
    expect(t.posted[0]!.text).toMatch(/\*\*sam\*\*, \[o\/pf#92\]\(https:\/\/github.com\/o\/pf\/pull\/92\) was merged: Add follow-ups/);
    expect(t.fu.list("sam")).toHaveLength(0);
  });

  it("says when a PR is closed without merging", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({ pull_request: { merged_at: null } }));
    await t.say("/follow #92");
    t.gh.set("o/pf#92", t.item({ state: "closed", pull_request: { merged_at: null } }));
    await t.fu.check();
    expect(t.posted[0]!.text).toMatch(/was closed without merging/);
  });

  it("pings when an issue closes, in the tab it was asked from", async () => {
    const t = setup();
    t.gh.set("o/pf#7", t.item({ number: 7, html_url: "https://github.com/o/pf/issues/7", title: "Bug" }));
    await t.say("/follow o/pf#7", "sam", "studio");
    t.gh.set("o/pf#7", t.item({ number: 7, html_url: "https://github.com/o/pf/issues/7", title: "Bug", state: "closed" }));
    await t.fu.check();
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toMatchObject({ tab: "studio" });
    expect(t.posted[0]!.text).toMatch(/was closed: Bug/);
  });

  it("does not follow a target that is already done", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({ state: "closed", pull_request: { merged_at: "2026-11-26T00:00:00Z" } }));
    expect(await t.say("/follow #92")).toMatch(/already merged/);
    expect(t.fu.list("sam")).toHaveLength(0);
  });

  it("keeps waiting through a GitHub error", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({}));
    await t.say("/follow #92");
    t.gh.set("o/pf#92", t.item({ state: "closed" }));
    t.down(true);
    await t.fu.check();
    expect(t.posted).toHaveLength(0);
    t.down(false);
    await t.fu.check();
    expect(t.posted).toHaveLength(1);
  });

  it("pings when an ANSWER for a followed q-id arrives, from the asked session only", async () => {
    const t = setup();
    // a relay the member wants to hear about
    const sentQ = t.relay.sendQ({ project: "pf", to: "tm1", text: "status?" }, { id: "r1", time: 1, author: "hive", text: "", tab: "pf", status: "done", replyTo: null, host: null, redacted: false }, "sam");
    const qid = sentQ.qid!;
    expect(await t.say(`/follow ${qid}`)).toMatch(/Following relay/);
    const answer = (from: string, text: string) => ({ id: "a", time: 1, from, type: "ANSWER", text });
    t.fu.onChannel("pf", answer("sam", `[${qid}] nope`));
    t.fu.onChannel("pf", answer("tm1", "no tag"));
    expect(t.posted).toHaveLength(0);
    t.fu.onChannel("pf", answer("tm1", `[${qid}] shipped in #92`));
    t.fu.onChannel("pf", answer("tm1", `[${qid}] shipped in #92`));
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]!.text).toMatch(/\*\*sam\*\*, tm1's session answered about relay .*: shipped in #92/);
  });

  it("falls back to a relayed ASK when the hub cannot see the target", async () => {
    const t = setup();
    const out = await t.say("/follow o/pf#404");
    expect(out).toMatch(/can't see o\/pf#404 myself, so I asked Pickfight's session/);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatch(/^ASK @tm1 \[(q\d+)\] sam wants to know when o\/pf#404 is done/);
    const qid = /\[(q\d+)\]/.exec(t.sent[0]!)![1]!;
    expect(t.fu.list("sam")[0]).toMatchObject({ kind: "qid", qid });
    t.fu.onChannel("pf", { id: "a", time: 1, from: "tm1", type: "ANSWER", text: `[${qid}] merged: https://github.com/o/pf/pull/404` });
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]!.text).toMatch(/answered about o\/pf#404: merged/);
  });

  it("falls back when GitHub errors at creation, and says so when there is no session to ask", async () => {
    const t = setup();
    t.down(true);
    expect(await t.say("/follow #9")).toMatch(/asked Pickfight's session/);
    expect(await t.say("/follow other/repo#1", "sam", "studio")).toMatch(/no project session/);
  });

  it("follows a setting until its value changes", async () => {
    const t = setup();
    expect(await t.say("/follow setting offlineHours")).toMatch(/now 6/);
    await t.fu.check();
    expect(t.posted).toHaveLength(0);
    t.settings.offlineHours = "8";
    await t.fu.check();
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]!.text).toMatch(/offlineHours\*\* changed from 6 to 8/);
  });

  it("expires after its time and says so once", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({}));
    await t.say("/follow #92 1d");
    t.tick(86400 - 5);
    await t.fu.check();
    expect(t.posted).toHaveLength(0);
    t.tick(10);
    await t.fu.check();
    await t.fu.check();
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]!.text).toMatch(/stopped following .*o\/pf#92.*didn't land in time/);
    expect(t.fu.list("sam")).toHaveLength(0);
  });

  it("cancels only your own pending follow-up", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({}));
    await t.say("/follow #92");
    expect(await t.say("/unfollow 1", "tm1")).toMatch(/no pending follow-up #1/);
    expect(await t.say("/unfollow nope")).toMatch(/Which one/);
    expect(await t.say("/unfollow #1")).toBe("Cancelled follow-up #1.");
    expect(await t.say("/unfollow 1")).toMatch(/no pending/);
    t.gh.set("o/pf#92", t.item({ state: "closed" }));
    await t.fu.check();
    expect(t.posted).toHaveLength(0);
  });

  it("limits how many a member keeps pending", async () => {
    const t = setup();
    for (let n = 1; n <= 20; n++) t.gh.set(`o/pf#${n}`, t.item({ number: n }));
    for (let n = 1; n <= 20; n++) await t.say(`/follow #${n}`);
    expect(await t.say("/follow #21")).toMatch(/already have 20/);
  });
});

describe("follow-ups from the speaker's reply (@follow)", () => {
  const reply = (text: string, tab = "pf"): ChatMessage => ({ id: "r9", time: 1, author: "hive", text, tab, status: "done", replyTo: "m9", host: null, redacted: false });

  it("parses whole @follow lines only and leaves the rest", () => {
    expect(parseFollows("Sure, I'll tell you.\n@follow #92\n  @follow ask pf the tm is the speaker  ")).toEqual({
      visible: "Sure, I'll tell you.",
      follows: ["#92", "ask pf the tm is the speaker"],
    });
    expect(parseFollows("Type `@follow #92` yourself.").follows).toEqual([]);
  });

  it("starts the same follow-up /follow would, for the member who asked, and hides the line", async () => {
    const t = setup();
    t.gh.set("o/pf#92", t.item({ pull_request: { merged_at: null } }));
    const out = t.fu.fromReply(reply("I'll let you know when #92 merges.\n@follow #92"), "sam");
    expect(out.text).toBe("I'll let you know when #92 merges.");
    await out.done;
    expect(t.posted).toHaveLength(1);
    expect(t.posted[0]).toMatchObject({ author: "hive", tab: "pf", replyTo: "r9" });
    expect(t.posted[0]!.text).toMatch(/Following \[o\/pf#92\].*7 days/);
    expect(t.fu.list("sam")[0]).toMatchObject({ requester: "sam", tab: "pf", kind: "item", repo: "o/pf", number: 92 });
    expect(await t.say("/follow #92")).toMatch(/already following/);
    t.gh.set("o/pf#92", t.item({ state: "closed", pull_request: { merged_at: "2026-11-26T00:00:00Z" } }));
    await t.fu.check();
    expect(t.posted.at(-1)!.text).toMatch(/\*\*sam\*\*, \[o\/pf#92\].* was merged/);
  });

  it("takes a day count and the targets /follow takes", async () => {
    const t = setup();
    await t.fu.fromReply(reply("ok\n@follow setting offlineHours 3d"), "sam").done;
    expect(t.posted[0]!.text).toMatch(/Following \*\*setting offlineHours\*\*.*3 days/);
  });

  it("asks the triagemaster about a condition the hub can't watch, and pings on its ANSWER", async () => {
    const t = setup();
    await t.fu.fromReply(reply("I'll ask the TM to tell me.\n@follow ask pf the triagemaster is the speaker.", "studio"), "sam").done;
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatch(/^ASK @tm1 \[(q\d+)\] sam wants to know when the triagemaster is the speaker\. Reply ANSWER/);
    const qid = /\[(q\d+)\]/.exec(t.sent[0]!)![1]!;
    expect(t.fu.list("sam")[0]).toMatchObject({ kind: "qid", qid, tab: "studio", label: "when the triagemaster is the speaker" });
    expect(t.posted[0]!.text).toMatch(/asked Pickfight's triagemaster to ANSWER when the triagemaster is the speaker/);
    // asking again is a duplicate, not a second relay
    await t.fu.fromReply(reply("again\n@follow ask pf the triagemaster is the speaker", "studio"), "sam").done;
    expect(t.posted[1]!.text).toMatch(/already following/);
    expect(t.sent).toHaveLength(1);
    t.fu.onChannel("pf", { id: "a", time: 1, from: "tm1", type: "ANSWER", text: `[${qid}] tm1 is the speaker now` });
    expect(t.posted.at(-1)).toMatchObject({ tab: "studio" });
    expect(t.posted.at(-1)!.text).toMatch(/\*\*sam\*\*, tm1's session answered about when the triagemaster is the speaker: tm1 is the speaker now/);
  });

  it("refuses without a known asker, explains a target it can't read, and caps a reply at 3", async () => {
    const t = setup();
    await t.fu.fromReply(reply("ok\n@follow #92"), null).done;
    expect(t.posted[0]!.text).toMatch(/can't tell who asked/);
    expect(t.fu.list("sam")).toHaveLength(0);
    await t.fu.fromReply(reply("ok\n@follow when it merges"), "sam").done;
    expect(t.posted[1]!.text).toMatch(/couldn't follow "when it merges"/);
    // an unknown project id falls back to the tab's own project
    await t.fu.fromReply(reply("ok\n@follow ask nope x"), "sam").done;
    expect(t.posted[2]!.text).toMatch(/Pickfight's triagemaster/);
    for (const n of [1, 2, 3, 4]) t.gh.set(`o/pf#${n}`, t.item({ number: n }));
    await t.fu.fromReply(reply("ok\n@follow #1\n@follow #2\n@follow #3\n@follow #4"), "sam").done;
    expect(t.fu.list("sam").filter((f) => f.kind === "item")).toHaveLength(3);
    expect(t.posted.at(-1)!.text).toMatch(/Only the first 3/);
  });

  it("leaves a reply without @follow alone", async () => {
    const t = setup();
    const out = t.fu.fromReply(reply("Nothing to follow here."), "sam");
    await out.done;
    expect(out.text).toBe("Nothing to follow here.");
    expect(t.posted).toHaveLength(0);
  });

  it("shows a short line when the reply was nothing but the directive", () => {
    const t = setup();
    expect(t.fu.fromReply(reply("@follow #92"), "sam").text).toMatch(/Setting up the follow-up/);
  });
});

describe("the chat route", () => {
  const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [{ id: "pf", name: "Pickfight", repo: "o/pf", topicEnv: "T" }] };
  const env: HubEnv = {
    port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "c",
    githubClientSecret: "s", sessionSecret: "k", devUser: null, production: true, voiceToken: null,
  };
  const store = {
    projects: () => [{ id: "pf", name: "Pickfight", repo: "o/pf" }],
    allowedHandles: () => new Set(["sam"]),
  } as unknown as StoreView;

  it("answers a /follow command itself instead of queueing it for the voice", async () => {
    const db = new HubDb(":memory:");
    const voice = new VoiceHub({ chat: db.chat, token: null, weekly: () => new Map(), context: () => { throw new Error("no host"); } });
    const app = createApp({ config, env, store, voice, followups: { command: async (login, m) => `ok ${login} ${m.tab} ${m.text}` } });
    const r = await app.request("/api/chat", {
      method: "POST",
      headers: { Cookie: `hub_session=${signSession("sam", "k")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "/follow #92", tab: "pf" }),
    });
    const { message, reply } = await r.json();
    expect(message).toMatchObject({ author: "sam", text: "/follow #92", status: "done" });
    expect(reply).toMatchObject({ author: "hive", status: "done", replyTo: message.id, text: "ok sam pf /follow #92" });
    expect(voice.status().queued).toBe(0);
  });
});
