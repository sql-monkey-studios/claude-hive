import { describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { Relay, RELAY_NUDGE_SEC, RELAY_STALE_SEC, RELAY_GIVEUP_SEC } from "../src/server/relay.js";
import type { ChatMessage } from "../src/shared/types.js";

// issue #272: a relayed question with no answer is asked again once, then reported in its chat thread; never silently dropped
function setup(fail = false) {
  const db = new HubDb(":memory:");
  const sent: string[] = [];
  const posted: Omit<ChatMessage, "id" | "time">[] = [];
  let t = 1_763_600_000_000;
  const relay = new Relay({
    db: db.raw,
    projects: () => [{ id: "derelict", name: "Derelict" }],
    triagemaster: () => "agage-JG",
    handles: () => new Set(["tkneeland", "agage-JG"]),
    publish: async (_p, text) => {
      if (fail && sent.length > 0) throw new Error("ntfy refused");
      sent.push(text);
    },
    post: (m) => void posted.push(m),
    now: () => t,
  });
  const advance = (sec: number) => { t += sec * 1000; };
  return { relay, sent, posted, advance };
}
const reply = (text: string): ChatMessage => ({
  id: "r1", time: 1, author: "hive", text, tab: "derelict", status: "done", replyTo: "u1", host: "x", redacted: false,
});
const tick = async (r: Relay) => { await r.check(); await new Promise((res) => setTimeout(res, 0)); };

describe("relay chasing (#272)", () => {
  it("re-asks once after 15 min with the same q-id, says so in the thread, then reports it still open after an hour", async () => {
    const { relay, sent, posted, advance } = setup();
    relay.handleReply(reply("ok\n@relay derelict tkneeland what are you working on?"), "sam");
    const qid = /\[(q\d+)\]/.exec(sent[0])![1];
    expect(relay.open()).toMatchObject([{ qid, handle: "tkneeland", asker: "sam", text: "what are you working on?", nudged: false }]);

    advance(RELAY_NUDGE_SEC - 60); await tick(relay);
    expect(sent).toHaveLength(1); // not yet
    advance(60); await tick(relay);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain(`[${qid}]`);
    expect(sent[1]).toMatch(/^ASK @tkneeland \[q\d+\] \(asked again, no answer in 15 min\) what are you working on\?/);
    expect(posted.at(-1)).toMatchObject({ replyTo: "r1", tab: "derelict" });
    expect(posted.at(-1)!.text).toContain("I asked again");
    expect(relay.open()[0].nudged).toBe(true);

    advance(60); await tick(relay);
    expect(sent).toHaveLength(2); // asked again only once

    advance(RELAY_STALE_SEC); await tick(relay);
    expect(posted.at(-1)!.text).toContain("Still no answer from tkneeland's session");
    expect(posted.at(-1)!.text).toContain("relay it to the triagemaster (agage-JG)");
    const n = posted.length;
    advance(RELAY_STALE_SEC); await tick(relay);
    expect(posted).toHaveLength(n); // said once

    // a late answer still lands and the relay leaves the open list
    relay.onChannel("derelict", { id: "a", time: 9, from: "tkneeland", type: "ANSWER", text: `[${qid}] fixing #12` });
    expect(posted.at(-1)!.text).toContain("fixing #12");
    expect(relay.open()).toHaveLength(0);
  });

  it("never chases an answered relay", async () => {
    const { relay, sent, advance } = setup();
    relay.handleReply(reply("@relay derelict tkneeland ping"), "sam");
    const qid = /\[(q\d+)\]/.exec(sent[0])![1];
    relay.onChannel("derelict", { id: "a", time: 2, from: "tkneeland", type: "ANSWER", text: `[${qid}] pong` });
    advance(RELAY_STALE_SEC * 2); await tick(relay);
    expect(sent).toHaveLength(1);
  });

  it("says so when asking again fails", async () => {
    const { relay, posted, advance } = setup(true);
    relay.handleReply(reply("@relay derelict tkneeland ping"), "sam");
    advance(RELAY_NUDGE_SEC); await tick(relay);
    expect(posted.at(-1)).toMatchObject({ status: "error" });
    expect(posted.at(-1)!.text).toContain("asking again failed");
  });

  it("drops relays older than a day from the open list and stops chasing them", async () => {
    const { relay, sent, advance } = setup();
    relay.handleReply(reply("@relay derelict tkneeland ping"), "sam");
    advance(RELAY_GIVEUP_SEC + 60); await tick(relay);
    expect(sent).toHaveLength(1);
    expect(relay.open()).toHaveLength(0);
  });
});
