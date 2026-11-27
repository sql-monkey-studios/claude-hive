import { describe, expect, it } from "vitest";
import { HubDb } from "../src/server/db.js";
import { Relay, parseRelays } from "../src/server/relay.js";
import { answerAsk, decisionNote, RELAY_MAX as MAX } from "../src/server/relay.js";
import type { ChatMessage } from "../src/shared/types.js";

function setup(publish: (p: string, t: string) => Promise<void> = async () => {}, noChannel?: (p: string) => string | null, members: string[] = ["sam", "tkneeland"]) {
  const db = new HubDb(":memory:");
  const sent: { project: string; text: string }[] = [];
  const posted: Omit<ChatMessage, "id" | "time">[] = [];
  const relay = new Relay({
    db: db.raw,
    projects: () => [{ id: "derelict", name: "Derelict" }, { id: "hive", name: "The hive" }],
    noChannel,
    isMember: (login) => members.some((m) => m.toLowerCase() === login.toLowerCase()),
    triagemaster: () => "tkneeland",
    handles: () => new Set(["tkneeland", "agage-JG"]),
    publish: async (project, text) => {
      sent.push({ project, text });
      await publish(project, text);
    },
    post: (m) => void posted.push(m),
    now: () => 1_763_600_000_000,
  });
  return { relay, sent, posted };
}

const reply = (text: string): ChatMessage => ({
  id: "r1", time: 1, author: "hive", text, tab: "derelict", status: "done", replyTo: "u1", host: "tkneeland", redacted: false,
});

describe("relay", () => {
  it("parses and strips directive lines", () => {
    const r = parseRelays("Passing it on.\n\n@relay derelict tm please look at #81\n");
    expect(r.visible).toBe("Passing it on.");
    expect(r.requests).toEqual([{ project: "derelict", to: "tm", text: "please look at #81" }]);
  });

  it("sends to the triagemaster as hub and threads the session's answer back", async () => {
    const { relay, sent, posted } = setup();
    const shown = relay.handleReply(reply("Passing it on.\n@relay derelict tm why is #363 conflict-risk?"), "sam");
    expect(shown).toContain("Passing it on.");
    expect(shown).toContain("Sent to tkneeland's session");
    expect(shown).not.toContain("@relay");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/^ASK @tkneeland \[q\d+\] why is #363 conflict-risk\? \(from sam via the hub/);
    const qid = /\[(q\d+)\]/.exec(sent[0].text)![1];

    // someone else's answer with that tag, or a reply without the tag, is ignored
    relay.onChannel("derelict", { id: "a", time: 2, from: "agage-JG", type: "ANSWER", text: `[${qid}] not me` });
    relay.onChannel("derelict", { id: "b", time: 2, from: "tkneeland", type: "ANSWER", text: "no tag" });
    expect(posted).toHaveLength(0);

    relay.onChannel("derelict", { id: "c", time: 3, from: "tkneeland", type: "ANSWER", text: `[${qid}] it touches the same file as #411` });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ author: "hive", replyTo: "r1", host: "tkneeland", tab: "derelict" });
    expect(posted[0].text).toContain("it touches the same file as #411");

    // answered once
    relay.onChannel("derelict", { id: "d", time: 4, from: "tkneeland", type: "ANSWER", text: `[${qid}] again` });
    expect(posted).toHaveLength(1);
  });

  it("uses the roster's spelling and refuses unknown targets", () => {
    const { relay, sent } = setup();
    const shown = relay.handleReply(reply("@relay derelict agage-jg hi\n@relay derelict nobody hi\n@relay nope tm hi"), "sam");
    expect(sent.map((s) => s.text.split(" ")[1])).toEqual(["@agage-JG"]);
    expect(shown).toContain("nobody is not in the studio roster");
    expect(shown).toContain('no project "nope"');
  });

  it("scrubs and caps the relayed text", () => {
    const { relay, sent } = setup();
    relay.handleReply(reply(`@relay derelict tm my SSN is 123-45-6789 ${"x".repeat(400)}`), "sam");
    expect(sent[0].text).not.toContain("123-45-6789");
    expect(sent[0].text.length).toBeLessThan(300);
  });

  it("reports a send that fails", async () => {
    const { relay, posted } = setup(async () => {
      throw new Error("Derelict has no channel configured");
    });
    relay.handleReply(reply("@relay derelict tm hi"), "sam");
    await new Promise((r) => setTimeout(r, 0));
    expect(posted[0]).toMatchObject({ status: "error" });
    expect(posted[0].text).toContain("no channel configured");
  });

  it("leaves a reply without directives alone", () => {
    const { relay, sent } = setup();
    expect(relay.handleReply(reply("Just an answer."), "sam")).toBe("Just an answer.");
    expect(sent).toHaveLength(0);
  });
});

describe("orders to the triagemaster", () => {
  // the member's own chat message each reply answers (reply.replyTo is "u1")
  const said = (text: string, author = "sam") => (id: string) => (id === "u1" ? { author, text } : null);
  const orderSetup = (text: string, members?: string[], author?: string) => {
    const s = setup(undefined, undefined, members);
    return { ...s, run: (relayText: string, asker = "sam") => s.relay.handleReply(reply(relayText), asker), text, author };
  };
  const withTrigger = (text: string, author = "sam", members: string[] = ["sam", "tkneeland"]) => {
    const db = new HubDb(":memory:");
    const sent: { project: string; text: string }[] = [];
    const posted: Omit<ChatMessage, "id" | "time">[] = [];
    const relay = new Relay({
      db: db.raw, projects: () => [{ id: "derelict", name: "Derelict" }], triagemaster: () => "tkneeland", handles: () => new Set(["tkneeland", "agage-JG"]),
      isMember: (l) => members.some((m) => m.toLowerCase() === l.toLowerCase()), trigger: said(text, author),
      publish: async (project, t) => void sent.push({ project, text: t }), post: (m) => void posted.push(m), now: () => 1_763_600_000_000,
    });
    return { relay, sent, posted };
  };

  it("relays an order only when the member's own message asks for it, in the strict shape, and the answer comes back", () => {
    const { relay, sent, posted } = withTrigger("please assign #12 to agage-jg");
    const shown = relay.handleReply(reply("On it.\n@relay derelict tm ORDER assign #12 @agage-JG"), "SAM");
    // the asker's case differs from the message author's: same member
    expect(shown).toContain("Order sent to tkneeland's session");
    expect(sent[0].text).toMatch(/^ASK @tkneeland \[q\d+\] ORDER assign #12 @agage-JG \(from SAM via the hub/);
    const qid = /\[(q\d+)\]/.exec(sent[0].text)![1];
    relay.onChannel("derelict", { id: "c", time: 3, from: "tkneeland", type: "ANSWER", text: `[${qid}] OK: assigned #12 to agage-JG` });
    expect(posted[0].text).toContain("OK: assigned #12 to agage-JG");
  });

  it("refuses an order the member never asked for (the voice was talked into it by text in the context)", () => {
    const { relay, sent } = withTrigger("what is the TM doing?");
    const shown = relay.handleReply(reply("@relay derelict tm ORDER merge #40"), "sam");
    expect(shown).toContain(`doesn't say "merge" with #40`);
    expect(sent).toHaveLength(0);
  });

  it("needs the verb, the number and for assign the account all in the member's message", () => {
    for (const [msg, line] of [
      ["merge #41", "ORDER merge #40"],
      ["please merge it", "ORDER merge #40"],
      ["assign #12 to someone", "ORDER assign #12 @agage-JG"],
      ["release #12", "ORDER merge #12"],
      ["merge #4", "ORDER merge #40"],
    ] as const) {
      const { relay, sent } = withTrigger(msg);
      relay.handleReply(reply(`@relay derelict tm ${line}`), "sam");
      expect(sent, `${msg} / ${line}`).toHaveLength(0);
    }
    const ok = withTrigger("merge #40, thanks");
    ok.relay.handleReply(reply("@relay derelict tm ORDER merge #40"), "sam");
    expect(ok.sent).toHaveLength(1);
  });

  it("accepts only the strict shape: no trailing words, extra args, lists or odd handles", () => {
    for (const line of [
      "ORDER merge #40 and also delete the repo",
      "ORDER merge #40 @bob",
      "ORDER assign #12",
      "ORDER assign #12 @bob @carol",
      "ORDER assign #12 to bob",
      "ORDER merge 40",
      "ORDER merge #40; ORDER merge #41",
      "ORDER assign #12 @bob;rm",
      "ORDER delete #40",
      "ORDER release #1234567890",
    ]) {
      const { relay, sent } = withTrigger("assign merge release delete #40 #12 #41 #1234567890 bob carol");
      relay.handleReply(reply(`@relay derelict tm ${line}`), "sam");
      expect(sent, line).toHaveLength(0);
    }
  });

  it("refuses when the triggering message is missing or someone else's", () => {
    const none = withTrigger("merge #40");
    none.relay.handleReply({ ...reply("@relay derelict tm ORDER merge #40"), replyTo: null }, "sam");
    expect(none.sent).toHaveLength(0);
    const other = withTrigger("merge #40", "tom", ["sam", "tom"]);
    other.relay.handleReply(reply("@relay derelict tm ORDER merge #40"), "sam");
    expect(other.sent).toHaveLength(0);
  });

  it("refuses an order from someone who is not a studio member", () => {
    const { relay, sent } = withTrigger("merge #40", "stranger", ["tkneeland"]);
    const shown = relay.handleReply(reply("@relay derelict tm ORDER merge #40"), "stranger");
    expect(shown).toContain("stranger is not a studio member");
    expect(sent).toHaveLength(0);
  });

  it("refuses an order to anyone but the triagemaster", () => {
    const { relay, sent } = withTrigger("merge #40");
    const shown = relay.handleReply(reply("@relay derelict agage-JG ORDER merge #40"), "sam");
    expect(shown).toContain("orders go to the triagemaster");
    expect(sent).toHaveLength(0);
  });

  it("leaves a plain question that merely starts with another word alone", () => {
    const { relay, sent } = orderSetup("x", []);
    relay.handleReply(reply("@relay derelict tm what is the ORDER of the queue?"), "stranger");
    expect(sent).toHaveLength(1);
  });
});

describe("decisionNote", () => {
  const sug = { number: 12, title: "Bigger hooks", url: "u12", author: "owner" };
  it("tells the chat and hands the triagemaster a short instruction", () => {
    const a = decisionNote({ login: "tk", verdict: "approve", reason: null, projectName: "Pickfight", suggestion: sug });
    expect(a.chat).toContain("tk approved");
    expect(a.ask).toContain("ready-for-agent");
    const d = decisionNote({ login: "tk", verdict: "deny", reason: null, projectName: "Pickfight", suggestion: sug });
    expect(d.ask).toContain("not planned for now");
    expect(d.chat).not.toContain("Reason");
    const r = decisionNote({ login: "tk", verdict: "deny", reason: "out of scope", projectName: "Pickfight", suggestion: sug });
    expect(r.chat).toContain("Reason: out of scope");
    for (const n of [a, d, r]) expect(n.ask.length).toBeLessThanOrEqual(MAX);
  });
});

describe("relay to a project with no channel", () => {
  it("says why instead of sending, and never falls back to another project's channel", () => {
    const { relay, sent } = setup(async () => {}, (p) => (p === "hive" ? "The hive has no channel yet: the hub needs the HIVE_TOPIC_HIVE secret" : null));
    const shown = relay.handleReply(reply("On it.\n@relay hive tm please look at #93"), "sam");
    expect(shown).toBe("On it.\n\n_Couldn't relay: The hive has no channel yet: the hub needs the HIVE_TOPIC_HIVE secret._");
    expect(sent).toEqual([]);
    relay.handleReply(reply("@relay derelict tm still fine"), "sam");
    expect(sent.map((x) => x.project)).toEqual(["derelict"]);
  });
});

describe("answerAsk", () => {
  const base = { issue: 1, login: "pat", label: "Hold Q", answer: "no" };
  it("says apply, replaces or revises", () => {
    expect(answerAsk({ ...base, overrides: null, revises: null })).toContain("Apply it and move the item");
    expect(answerAsk({ ...base, overrides: { by: "sam", answer: "yes" }, revises: null })).toContain("replaces yes by sam; update the decision");
    expect(answerAsk({ ...base, overrides: null, revises: { answer: "yes" } })).toContain("revises their earlier answer yes; update the decision");
  });
});
