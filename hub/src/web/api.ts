import { useEffect, useReducer, useState } from "react";
import type { ChatMessage, ChatState, ProjectState, SettledReply, StudioState } from "../shared/types";
import { type ChatEvent, chatReducer } from "./chat-logic";

export class LoginRequired extends Error {}

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin" });
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error(`${res.status} ${path}`);
  return res.json() as Promise<T>;
}

/** live state from a server-sent events endpoint; EventSource reconnects on its own */
function useLive<T>(path: string | null): { state: T | null; connected: boolean; setState: (s: T) => void } {
  const [state, setState] = useState<T | null>(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!path) return;
    setState(null);
    const es = new EventSource(path);
    es.addEventListener("state", (e) => {
      setState(JSON.parse((e as MessageEvent).data));
      setConnected(true);
    });
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [path]);
  return { state, connected, setState };
}

export function useProjectState(id: string | null) {
  return useLive<ProjectState>(id ? `/api/projects/${encodeURIComponent(id)}/events` : null);
}

export function useStudioState() {
  return useLive<StudioState>("/api/studio/events");
}

/** PUT JSON; resolves to the response body, throws with the server's error text */
export async function refreshAll(): Promise<void> {
  const res = await fetch("/api/refresh", { method: "POST", credentials: "same-origin" });
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error(`${res.status}`);
}

export const putJson = <T>(path: string, body: unknown): Promise<T> => sendJson<T>("PUT", path, body);

/** any method with a JSON body; resolves to the response body, throws with the server's error text */
export async function sendJson<T>(method: "PUT" | "POST" | "PATCH" | "DELETE", path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error((j as { error?: string }).error ?? `${res.status}`);
  return j as T;
}

/** POST JSON; resolves to the response body, throws with the server's error text */
export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error((j as { error?: string }).error ?? `${res.status}`);
  return j as T;
}

/** answer a project's Decision: the same endpoint every button of the Decisions panel posts */
export const answerDecision = (project: string, number: number, body: { option?: number; text?: string; expect?: string }) =>
  postJson(`/api/projects/${encodeURIComponent(project)}/decisions/${number}`, { verdict: "approve", ...body });

/** what the Settled section asks for: `project` is `all`, `hive` or `owner/repo` */
export interface SettledFilters {
  project: string;
  q: string;
  history: boolean;
  unconfirmed: boolean;
}

/** the query string of `GET /api/settled` for these filters */
export function settledQuery(f: SettledFilters): string {
  const p = new URLSearchParams({ project: f.project });
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.history) p.set("history", "1");
  if (f.unconfirmed) p.set("unconfirmed", "1");
  return p.toString();
}

export const getSettled = (f: SettledFilters) => getJson<SettledReply>(`/api/settled?${settledQuery(f)}`);
/** a member confirms one entry, or every current entry of one import */
export const confirmSettled = (target: { ref: string } | { batch: string }) => postJson("/api/settled/confirm", target);
/** a member's new answer replaces the current entry `ref` */
export const changeSettled = (ref: string, answer: string) => postJson("/api/settled/change", { ref, answer });
export const retractSettled = (ref: string, why: string) => postJson("/api/settled/retract", { ref, why });

/**
 * the shared hive conversation, live from /api/chat/events.
 * `connected` is false until the first `chat` snapshot and whenever the stream drops (EventSource reconnects on its own).
 */
export function useChat(): { state: ChatState | null; connected: boolean; dispatch: (e: ChatEvent) => void } {
  const [state, dispatch] = useReducer(chatReducer, null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const es = new EventSource("/api/chat/events");
    const on = <T,>(name: string, f: (data: T) => ChatEvent) =>
      es.addEventListener(name, (e) => {
        try {
          dispatch(f(JSON.parse((e as MessageEvent).data) as T));
        } catch {
          /* a malformed frame is dropped; the next snapshot heals it */
        }
      });
    on<ChatState>("chat", (s) => {
      setConnected(true);
      return { type: "chat", state: s };
    });
    on<ChatMessage>("message", (message) => ({ type: "message", message }));
    on<{ id: string; text: string }>("delta", (d) => ({ type: "delta", id: d.id, text: d.text }));
    on<ChatState["voice"]>("voice", (voice) => ({ type: "voice", voice }));
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, []);
  return { state, connected, dispatch };
}

/** send a chat message with an image (multipart); throws with the server's error text, e.g. when the file is too large */
export async function sendChatImage(file: File, text: string, tab: string): Promise<{ message: ChatMessage; reply: ChatMessage }> {
  const form = new FormData();
  form.set("file", file);
  form.set("tab", tab);
  form.set("text", text);
  const res = await fetch("/api/chat/attachments", { method: "POST", credentials: "same-origin", body: form });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error((j as { error?: string }).error ?? `${res.status}`);
  return j as { message: ChatMessage; reply: ChatMessage };
}

export function sendChat(text: string, tab: string) {
  return postJson<{ message: ChatMessage; reply: ChatMessage }>("/api/chat", { text, tab });
}

/** current time in epoch seconds, ticking so "3m ago" labels stay true */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

export function ago(seconds: number): string {
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function clock(epoch: number): string {
  return new Date(epoch * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function resetLabel(iso: string | null, withDay = false): string {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString([], withDay ? { weekday: "short", hour: "numeric", minute: "2-digit" } : { hour: "numeric", minute: "2-digit" });
}
