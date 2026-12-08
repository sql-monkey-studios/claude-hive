// The agent channel on the hub (#383): a member's message is scrubbed, recorded in the site's activity feed and relayed
// for its hive only. A non-member, an unknown hive or recipient is refused, membership that cannot be checked is an error,
// an account is rate-limited, and the site's feed keeps the hive's own messages.
import { beforeEach, describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { LiveStore } from "../src/server/hives/live-store.js";
import { CHANNEL_PER_MIN, HiveProtocol } from "../src/server/hives/protocol.js";
import { SiteHive } from "../src/server/sitehive.js";
import type { ChannelMsg } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const OTHER = "rival/rival-hive";

let now: number;
let db: HubDb;
let members: Map<string, Set<string>>;
let membershipDown: boolean;
let events: { hive: string; kind: string; from: string; text: string; at: number }[];
let protocol: HiveProtocol;

const msg = (o: Partial<ChannelMsg> = {}): ChannelMsg => ({ type: "channel", id: "c1", hive: HIVE, kind: "ASK", to: "tm", ref: null, text: "can I take work?", ...o });

beforeEach(() => {
  now = 1_000_000_000_000;
  db = new HubDb(":memory:");
  members = new Map([
    [HIVE, new Set(["tk", "sam", "ann"])],
    [OTHER, new Set(["eve"])],
  ]);
  membershipDown = false;
  events = [];
  protocol = new HiveProtocol({
    hives: [HIVE, OTHER],
    store: new LiveStore(db.raw),
    now: () => now,
    membership: {
      isMember: async (hive, login) =>
        membershipDown ? { ok: false, error: "GitHub answered 502" } : { ok: true, value: members.get(hive.toLowerCase())?.has(login.toLowerCase()) ?? false },
    },
    decisions: { get: async () => ({ decisions: null, error: null }) },
    channelEvent: (hive, e) => events.push({ hive, ...e }),
  });
});

describe("agent-channel messages on the hub", () => {
  it("a member's message is acked, relayed to its hive with the sender and the hub's clock, and scrubbed", async () => {
    const r = await protocol.channel("ann", msg({ text: "my SSN is 123-45-6789, can I take work?" }));
    expect(r.ack).toEqual({ type: "channel-ack", id: "c1", ok: true });
    expect(r.relay?.hive).toBe(HIVE);
    expect(r.relay?.frame).toEqual({ type: "channel", id: "c1", hive: HIVE, from: "ann", kind: "ASK", to: "tm", ref: null, text: expect.stringContaining("[redacted]"), at: now });
    expect(r.relay?.frame.text).not.toContain("123-45-6789");
  });

  it("the site's activity feed gets the message with who it was to or answers", async () => {
    await protocol.channel("ann", msg({ kind: "ANSWER", to: "sam", ref: "q7", text: "yes, take #9" }));
    expect(events).toEqual([{ hive: HIVE, kind: "ANSWER", from: "ann", text: "to sam re q7: yes, take #9", at: now }]);
  });

  it("refuses a login that is not a member, an unknown hive, and a recipient that is not a member: nothing is relayed or recorded", async () => {
    expect(await protocol.channel("eve", msg())).toEqual({ ack: { type: "channel-ack", id: "c1", ok: false, error: `eve is not a member of ${HIVE}` }, relay: null });
    expect(await protocol.channel("ann", msg({ hive: "nobody/none" }))).toMatchObject({ ack: { ok: false, error: "nobody/none: no such hive on this hub" }, relay: null });
    expect(await protocol.channel("ann", msg({ to: "eve" }))).toMatchObject({ ack: { ok: false, error: `eve is not a member of ${HIVE}` }, relay: null });
    expect(events).toEqual([]);
  });

  it("a membership check that cannot be made is an error, never a refusal by absence", async () => {
    membershipDown = true;
    expect(await protocol.channel("ann", msg())).toMatchObject({ ack: { ok: false, error: "GitHub answered 502" }, relay: null });
  });

  it("an account sends CHANNEL_PER_MIN messages a minute, then waits for the next minute; another account is not held back", async () => {
    for (let i = 0; i < CHANNEL_PER_MIN; i++) expect((await protocol.channel("ann", msg({ id: `m${i}` }))).ack.ok).toBe(true);
    expect(await protocol.channel("ann", msg({ id: "over" }))).toMatchObject({ ack: { ok: false, error: expect.stringMatching(/rate limit/) }, relay: null });
    expect((await protocol.channel("tk", msg({ id: "other" }))).ack.ok).toBe(true);
    now += 60_000;
    expect((await protocol.channel("ann", msg({ id: "next" }))).ack.ok).toBe(true);
  });

  it("the relay's scope: a login is sent a hive's messages only when it is a member of that hive", async () => {
    expect(await protocol.memberOf(HIVE, "ann")).toEqual({ ok: true, value: true });
    expect(await protocol.memberOf(HIVE, "eve")).toEqual({ ok: true, value: false });
    expect(await protocol.memberOf("nobody/none", "ann")).toEqual({ ok: true, value: false });
    membershipDown = true;
    expect(await protocol.memberOf(HIVE, "ann")).toEqual({ ok: false, error: "GitHub answered 502" });
  });

  it("a channel frame is never handled as a claim or a report: the voice relay takes it before", async () => {
    expect(await protocol.handle("ann", msg())).toEqual([{ type: "protocol-error", about: "channel", error: "channel messages are relayed by the voice connection" }]);
  });
});

describe("the site's activity feed keeps the hive's agent-channel messages", () => {
  it("a message of the site's hive is an event with its kind, sender and time; another hive's is not", () => {
    const site = new SiteHive({
      hive: HIVE,
      view: async () => {
        throw new Error("not read in this test");
      },
      decisions: { get: async () => ({ decisions: null, error: null }) },
      db: db.raw,
      now: () => now,
    });
    site.note(HIVE, "ASK", "ann", "to tm: can I take work?", now);
    site.note(OTHER, "ASK", "eve", "elsewhere", now);
    expect(site.events(0)).toEqual([{ id: expect.stringMatching(/^ev-/), time: Math.floor(now / 1000), from: "ann", type: "ASK", text: "to tm: can I take work?" }]);
  });
});
