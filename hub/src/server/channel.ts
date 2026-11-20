// Reads a project's private ntfy channel: a backfill of the cache, then a long-lived JSON stream that reconnects.
import type { ChannelMessage } from "../shared/types.js";
import type { Fetch } from "./github.js";
import { parseNtfyEvent } from "./parse.js";

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      yield buf.slice(0, i);
      buf = buf.slice(i + 1);
    }
  }
  if (buf.trim()) yield buf;
}

function toMessage(line: string): ChannelMessage | null {
  try {
    return parseNtfyEvent(JSON.parse(line));
  } catch {
    return null;
  }
}

export interface ChannelHandlers {
  onMessage: (m: ChannelMessage) => void;
  onStatus: (ok: boolean, error: string | null) => void;
  /** where to resume from: an ntfy message id, or a duration like "12h" */
  since: () => string;
}

/** Runs until `signal` aborts. The topic is a secret: it is never logged. */
export async function followChannel(
  server: string,
  topic: string,
  h: ChannelHandlers,
  signal: AbortSignal,
  fetchImpl: Fetch = fetch,
): Promise<void> {
  const base = `${server.replace(/\/$/, "")}/${encodeURIComponent(topic)}/json`;
  let backoff = 1000;
  while (!signal.aborted) {
    try {
      const res = await fetchImpl(`${base}?since=${encodeURIComponent(h.since())}`, { signal });
      if (!res.ok || !res.body) throw new Error(`ntfy ${res.status}`);
      h.onStatus(true, null);
      backoff = 1000;
      for await (const line of lines(res.body)) {
        const m = toMessage(line);
        if (m) h.onMessage(m);
      }
      throw new Error("ntfy stream ended");
    } catch (e) {
      if (signal.aborted) return;
      h.onStatus(false, e instanceof Error ? e.message : String(e));
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}
