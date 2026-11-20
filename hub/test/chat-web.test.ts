import { describe, expect, it } from "vitest";
import { ASLEEP, chatReducer, parseInline, parseMarkdown, safeHref } from "../src/web/chat-logic.js";
import type { ChatMessage, ChatState } from "../src/shared/types.js";

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id, time: 1, author: "tk", text: "", tab: "studio", status: "done", replyTo: null, host: null, redacted: false, ...over,
});
const snap: ChatState = { messages: [msg("a", { text: "hi" })], voice: ASLEEP };

describe("chatReducer", () => {
  it("replaces state on a chat snapshot", () => {
    const next: ChatState = { messages: [msg("z")], voice: { state: "awake", host: "sam", standby: [], queued: 0 } };
    expect(chatReducer(snap, { type: "chat", state: next })).toBe(next);
  });

  it("upserts messages by id", () => {
    const added = chatReducer(snap, { type: "message", message: msg("b", { author: "hive", status: "queued" }) })!;
    expect(added.messages.map((m) => m.id)).toEqual(["a", "b"]);
    const updated = chatReducer(added, { type: "message", message: msg("b", { author: "hive", status: "answering" }) })!;
    expect(updated.messages.map((m) => m.id)).toEqual(["a", "b"]);
    expect(updated.messages[1].status).toBe("answering");
  });

  it("accepts a message before the first snapshot", () => {
    expect(chatReducer(null, { type: "message", message: msg("a") })).toEqual({ messages: [msg("a")], voice: ASLEEP });
  });

  it("appends deltas to the right message and ignores unknown ids", () => {
    let s = chatReducer(snap, { type: "message", message: msg("r", { author: "hive", status: "answering" }) });
    s = chatReducer(s, { type: "delta", id: "r", text: "Hel" });
    s = chatReducer(s, { type: "delta", id: "r", text: "lo" });
    expect(s!.messages[1].text).toBe("Hello");
    expect(s!.messages[0].text).toBe("hi");
    expect(chatReducer(s, { type: "delta", id: "nope", text: "x" })).toBe(s);
    expect(chatReducer(null, { type: "delta", id: "r", text: "x" })).toBe(null);
  });

  it("sets the voice status", () => {
    const voice = { state: "awake" as const, host: "tk", standby: ["sam"], queued: 0 };
    expect(chatReducer(snap, { type: "voice", voice })).toEqual({ messages: snap.messages, voice });
  });
});

describe("markdown", () => {
  it("splits paragraphs on blank lines and keeps single newlines", () => {
    expect(parseMarkdown("one\ntwo\n\nthree")).toEqual([
      { type: "p", children: [{ type: "text", text: "one\ntwo" }] },
      { type: "p", children: [{ type: "text", text: "three" }] },
    ]);
  });

  it("parses bold, inline code and links", () => {
    expect(parseInline("a **b `c`** and `x*y` [PR](https://github.com/o/r/pull/1)")).toEqual([
      { type: "text", text: "a " },
      { type: "bold", children: [{ type: "text", text: "b " }, { type: "code", text: "c" }] },
      { type: "text", text: " and " },
      { type: "code", text: "x*y" },
      { type: "text", text: " " },
      { type: "link", href: "https://github.com/o/r/pull/1", text: "PR" },
    ]);
  });

  it("links bare URLs without trailing punctuation", () => {
    expect(parseInline("see https://x.dev/a.")).toEqual([
      { type: "text", text: "see " },
      { type: "link", href: "https://x.dev/a", text: "https://x.dev/a" },
      { type: "text", text: "." },
    ]);
  });

  it("never links unsafe schemes", () => {
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(parseInline("[x](javascript:alert(1))")).toEqual([{ type: "text", text: "[x](javascript:alert(1))" }]);
    expect(parseInline("<img src=x onerror=alert(1)>")).toEqual([{ type: "text", text: "<img src=x onerror=alert(1)>" }]);
  });

  it("parses fenced code verbatim", () => {
    expect(parseMarkdown("before\n```ts\nconst a = **1**;\n\n<b>\n```\nafter")).toEqual([
      { type: "p", children: [{ type: "text", text: "before" }] },
      { type: "pre", text: "const a = **1**;\n\n<b>" },
      { type: "p", children: [{ type: "text", text: "after" }] },
    ]);
  });

  it("parses bullet and numbered lists with continuation lines", () => {
    expect(parseMarkdown("Tickets:\n- #12 **p1**\n  still 12\n* #13\n\n1. first\n2) second")).toEqual([
      { type: "p", children: [{ type: "text", text: "Tickets:" }] },
      {
        type: "ul",
        items: [
          [{ type: "text", text: "#12 " }, { type: "bold", children: [{ type: "text", text: "p1" }] }, { type: "text", text: " still 12" }],
          [{ type: "text", text: "#13" }],
        ],
      },
      { type: "ol", items: [[{ type: "text", text: "first" }], [{ type: "text", text: "second" }]] },
    ]);
  });

  it("turns headings into bold paragraphs", () => {
    expect(parseMarkdown("## Status")).toEqual([{ type: "p", children: [{ type: "bold", children: [{ type: "text", text: "Status" }] }] }]);
  });
});
