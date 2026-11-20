import { useEffect, useState } from "react";
import type { ProjectState, StudioState } from "../shared/types";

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
export async function putJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401) throw new LoginRequired();
  if (!res.ok) throw new Error((j as { error?: string }).error ?? `${res.status}`);
  return j as T;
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
