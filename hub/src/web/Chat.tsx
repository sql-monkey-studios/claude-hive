import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, Me, ProjectSummary, VoiceStatus } from "../shared/types";
import { clock, sendChat, useChat } from "./api";
import { type Block, type Inline, parseMarkdown } from "./chat-logic";
import { Hex } from "./Hex";

const STUDIO_TAB = "studio";
const DOCK_KEY = "hub.chatDock";
const DOCK_MIN = 160;
const DOCK_COLLAPSED = 56;

function loadDock(): { h: number; collapsed: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(DOCK_KEY) ?? "null") as { h?: unknown; collapsed?: unknown } | null;
    if (v && typeof v.h === "number") return { h: v.h, collapsed: v.collapsed === true };
  } catch {
    /* storage blocked: use the default */
  }
  return { h: Math.round(window.innerHeight * 0.35), collapsed: false };
}

const clampDock = (h: number) => Math.round(Math.max(DOCK_MIN, Math.min(h, window.innerHeight * 0.85)));

/** the one shared hive conversation, docked along the bottom of every tab */
export function Chat({ me, tab, projects }: { me: Me; tab: string | null; projects: ProjectSummary[] }) {
  const { state, connected, dispatch } = useChat();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const [dock, setDock] = useState(loadDock);

  // the page leaves room for the dock; remember the size per viewer
  useEffect(() => {
    const h = dock.collapsed ? DOCK_COLLAPSED : clampDock(dock.h);
    document.documentElement.style.setProperty("--dock-h", `${h}px`);
    try {
      localStorage.setItem(DOCK_KEY, JSON.stringify(dock));
    } catch {
      /* storage blocked */
    }
  }, [dock]);

  const startDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    document.body.classList.add("dragging");
    const move = (ev: PointerEvent) => setDock({ h: clampDock(window.innerHeight - ev.clientY), collapsed: false });
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      document.body.classList.remove("dragging");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const tabName = (t: string) => (t === STUDIO_TAB ? "Studio" : (projects.find((p) => p.id === t)?.name ?? t));
  const messages = state?.messages ?? [];
  const last = messages[messages.length - 1];

  // keep the newest content in view unless the reader scrolled up
  useLayoutEffect(() => {
    const el = list.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, last?.text, last?.status, open]);

  // a "Discuss" button elsewhere prefills the box
  useEffect(() => {
    const onCompose = (e: Event) => {
      const t = (e as CustomEvent<string>).detail;
      if (typeof t !== "string") return;
      setText(t);
      setOpen(true);
      setDock((d) => (d.collapsed ? { ...d, collapsed: false } : d));
      requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(t.length, t.length);
      });
    };
    window.addEventListener("hub:compose", onCompose);
    return () => window.removeEventListener("hub:compose", onCompose);
  }, []);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);

  // grow the textarea with its content
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending || !tab) return;
    setSending(true);
    setError(null);
    try {
      const r = await sendChat(t, tab);
      dispatch({ type: "message", message: r.message });
      dispatch({ type: "message", message: r.reply });
      setText("");
      stick.current = true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  };

  return (
    <>
      <button className="chat-fab" onClick={() => setOpen(true)} aria-expanded={open} aria-controls="hive-chat">
        <Hex size={20} /> Chat
      </button>
      <aside
        id="hive-chat"
        className={`chat${open ? " open" : ""}${dock.collapsed ? " collapsed" : ""}`}
        aria-labelledby="hive-chat-title"
      >
        <div
          className="chat-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize chat"
          aria-valuenow={dock.collapsed ? DOCK_COLLAPSED : clampDock(dock.h)}
          tabIndex={0}
          onPointerDown={startDrag}
          onDoubleClick={() => setDock((d) => ({ ...d, collapsed: !d.collapsed }))}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              setDock((d) => ({ h: clampDock((d.collapsed ? DOCK_MIN : d.h) + (e.key === "ArrowUp" ? 40 : -40)), collapsed: false }));
            }
          }}
        >
          <span />
        </div>
        <header className="chat-head">
          <Hex size={24} />
          <div className="chat-title">
            <h2 id="hive-chat-title">Talk to {me.hiveName}</h2>
            <VoiceLine voice={state?.voice ?? null} />
          </div>
          <button
            className="icon chat-min"
            onClick={() => setDock((d) => ({ ...d, collapsed: !d.collapsed }))}
            aria-label={dock.collapsed ? "Expand chat" : "Collapse chat"}
            aria-expanded={!dock.collapsed}
          >
            {dock.collapsed ? "▴" : "▾"}
          </button>
          <button className="icon chat-close" onClick={() => setOpen(false)} aria-label="Close chat">
            ✕
          </button>
        </header>
        {state && !connected && (
          <div className="chat-hint" role="status">
            Reconnecting…
          </div>
        )}
        <ol
          className="chat-list"
          ref={list}
          aria-live="polite"
          aria-label="Messages"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          }}
        >
          {!state && <li className="chat-empty muted">Connecting…</li>}
          {state && messages.length === 0 && (
            <li className="chat-empty muted">No messages yet. Ask about tickets, accounts or the studio.</li>
          )}
          {messages.map((m) => (
            <Bubble key={m.id} m={m} me={me} tabName={tabName(m.tab)} />
          ))}
        </ol>
        <form
          className="chat-input"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          {error && (
            <div className="chat-error" role="alert">
              Couldn't send: {error}
            </div>
          )}
          <div className="chat-row">
            <textarea
              ref={input}
              rows={1}
              value={text}
              disabled={sending}
              placeholder={`Ask ${me.hiveName}…`}
              aria-label={`Message ${me.hiveName}`}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button className="chat-send" type="submit" disabled={sending || !text.trim() || !tab}>
              {sending ? "Sending…" : "Send"}
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}

function VoiceLine({ voice }: { voice: VoiceStatus | null }) {
  if (!voice) return <div className="chat-voice muted">…</div>;
  if (voice.state === "awake")
    return (
      <div className="chat-voice">
        <span className="dot on" aria-hidden="true" /> Awake on {voice.host ?? "a member"}'s machine
        {voice.standby.length > 0 && <span className="muted"> · {voice.standby.length} standby</span>}
      </div>
    );
  return (
    <div className="chat-voice">
      <span className="dot" aria-hidden="true" />{" "}
      {voice.standby.length > 0
        ? "Asleep: no connected machine has usage left; messages wait until one does"
        : "Asleep: messages wait until a member's machine is online"}
      {voice.queued > 0 && <span className="muted"> · {voice.queued} queued</span>}
    </div>
  );
}

function Bubble({ m, me, tabName }: { m: ChatMessage; me: Me; tabName: string }) {
  const hive = m.author === "hive";
  const mine = !hive && m.author === me.login;
  const meta = (
    <div className="msg-meta">
      {!mine && <b>{hive ? me.hiveName : m.author}</b>}
      <time dateTime={new Date(m.time * 1000).toISOString()}>{clock(m.time)}</time>
      <span className="msg-tab">{tabName}</span>
      {hive && m.host && m.status !== "queued" && <span className="muted">via {m.host}</span>}
    </div>
  );
  return (
    <li className={`msg ${hive ? "hive" : mine ? "mine" : "other"}`}>
      {!mine && (
        <span className="msg-avatar">
          {hive ? <Hex size={28} /> : <img src={`https://github.com/${m.author}.png?size=48`} alt="" />}
        </span>
      )}
      <div className="msg-body">
        {meta}
        <div className="bubble">{hive ? <HiveText m={m} /> : <p className="plain">{m.text}</p>}</div>
        {m.redacted && <div className="msg-note">a sensitive number was removed</div>}
      </div>
    </li>
  );
}

function HiveText({ m }: { m: ChatMessage }) {
  if (m.status === "queued") return <p className="muted">waiting for the hive to wake</p>;
  if (m.status === "error") return <p className="msg-err">{m.text || "The hive couldn't answer."}</p>;
  if (m.status === "answering" && !m.text)
    return (
      <span className="typing" aria-label="The hive is typing">
        <i />
        <i />
        <i />
      </span>
    );
  return <Markdown text={m.text} />;
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      {parseMarkdown(text).map((b, i) => (
        <MdBlock key={i} b={b} />
      ))}
    </div>
  );
}

function MdBlock({ b }: { b: Block }) {
  switch (b.type) {
    case "p":
      return <p>{inlines(b.children)}</p>;
    case "pre":
      return (
        <pre>
          <code>{b.text}</code>
        </pre>
      );
    case "ul":
    case "ol": {
      const items = b.items.map((it, i) => <li key={i}>{inlines(it)}</li>);
      return b.type === "ul" ? <ul>{items}</ul> : <ol>{items}</ol>;
    }
  }
}

function inlines(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text":
        return <Fragment key={i}>{n.text}</Fragment>;
      case "bold":
        return <strong key={i}>{inlines(n.children)}</strong>;
      case "code":
        return <code key={i}>{n.text}</code>;
      case "link":
        return (
          <a key={i} href={n.href} target="_blank" rel="noreferrer">
            {n.text}
          </a>
        );
    }
  });
}
