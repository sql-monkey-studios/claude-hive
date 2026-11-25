// Pure pieces of the chat panel: the event reducer and a tiny, safe markdown parser.
// No React here so they can be unit tested (test/chat-web.test.ts).
import type { ChatMessage, ChatState, VoiceStatus } from "../shared/types";

// ---- the reducer: SSE events (docs/hub/voice-protocol.md) -> ChatState ----

export type ChatEvent =
  | { type: "chat"; state: ChatState }
  | { type: "message"; message: ChatMessage }
  | { type: "delta"; id: string; text: string }
  | { type: "voice"; voice: VoiceStatus };

export const ASLEEP: VoiceStatus = { state: "asleep", host: null, standby: [], queued: 0, speakers: {} };

export function chatReducer(state: ChatState | null, ev: ChatEvent): ChatState | null {
  switch (ev.type) {
    case "chat":
      return ev.state;
    case "message": {
      const s = state ?? { messages: [], voice: ASLEEP };
      const i = s.messages.findIndex((m) => m.id === ev.message.id);
      const messages = i < 0 ? [...s.messages, ev.message] : s.messages.map((m, j) => (j === i ? ev.message : m));
      return { ...s, messages };
    }
    case "delta": {
      if (!state || !ev.text) return state;
      const i = state.messages.findIndex((m) => m.id === ev.id);
      if (i < 0) return state;
      return { ...state, messages: state.messages.map((m, j) => (j === i ? { ...m, text: m.text + ev.text } : m)) };
    }
    case "voice":
      return { messages: state?.messages ?? [], voice: ev.voice };
  }
}

// ---- light markdown: paragraphs, **bold**, `code`, fenced code, lists, links ----

export type Inline =
  | { type: "text"; text: string }
  | { type: "bold"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; text: string };

export type Block =
  | { type: "p"; children: Inline[] }
  | { type: "pre"; text: string }
  | { type: "ul" | "ol"; items: Inline[][] };

/** only web and mail links; anything else (javascript:, data:, relative) stays plain text */
export function safeHref(url: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

const INLINE =
  /`([^`\n]+)`|\*\*(\S(?:[^\n]*?\S)?)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*])/g;

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  const text = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.type === "text") last.text += t;
    else out.push({ type: "text", text: t });
  };
  let at = 0;
  for (const m of src.matchAll(INLINE)) {
    text(src.slice(at, m.index));
    at = m.index! + m[0].length;
    if (m[1] !== undefined) out.push({ type: "code", text: m[1] });
    else if (m[2] !== undefined) out.push({ type: "bold", children: parseInline(m[2]) });
    else if (m[3] !== undefined) {
      const href = safeHref(m[4]);
      if (href) out.push({ type: "link", href, text: m[3] });
      else text(m[0]);
    } else out.push({ type: "link", href: m[5], text: m[5] });
  }
  text(src.slice(at));
  return out;
}

const UL = /^\s*[-*+]\s+(.*)$/;
const OL = /^\s*\d+[.)]\s+(.*)$/;

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { type: "ul" | "ol"; items: string[] } | null = null;
  const flush = () => {
    if (para.length) blocks.push({ type: "p", children: parseInline(para.join("\n")) });
    if (list) blocks.push({ type: list.type, items: list.items.map(parseInline) });
    para = [];
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      blocks.push({ type: "pre", text: code.join("\n") });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const ul = UL.exec(line);
    const ol = ul ? null : OL.exec(line);
    if (ul || ol) {
      const type = ul ? "ul" : "ol";
      if (para.length || (list && list.type !== type)) flush();
      list ??= { type, items: [] };
      list.items.push((ul ?? ol)![1]);
      continue;
    }
    if (list && /^\s+\S/.test(line)) {
      list.items[list.items.length - 1] += " " + line.trim();
      continue;
    }
    if (list) flush();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ type: "p", children: [{ type: "bold", children: parseInline(heading[1]) }] });
      continue;
    }
    para.push(line);
  }
  flush();
  return blocks;
}
