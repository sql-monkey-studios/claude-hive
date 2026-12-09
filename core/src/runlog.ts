// Token accounting (harness audit 2026-12-09): every session pass and chat ask ends with a stream-json `result` line that
// carries its turns, usage by billing class and cost. The pass's log is rotated away two passes later and an ask's log is
// deleted, so the numbers are kept here: one JSON line per run in logs/runs.jsonl, numbers and labels only (never any
// text the model or a member wrote), capped at RUNLOG_MAX_LINES so the file never grows without end. Costs no tokens.
import { join } from "node:path";
import type { Io } from "./io/types.js";
import type { Paths } from "./paths.js";

export const RUNLOG_FILE = "runs.jsonl";
export const RUNLOG_MAX_LINES = 5000;
/** how much of a run's log end is read to find its result line */
const TAIL_BYTES = 256 * 1024;

export interface RunUsage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** the numbers from a run's stream-json result line; null fields when the run printed none (killed, crashed) */
export interface RunResult {
  subtype: string | null;
  turns: number | null;
  costUsd: number | null;
  usage: RunUsage | null;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** the last `result` line of a stream-json log, reduced to its numbers */
export function lastResult(io: Io, log: string): RunResult {
  const none: RunResult = { subtype: null, turns: null, costUsd: null, usage: null };
  if (!io.exists(log)) return none;
  const raw = io.tail(log, TAIL_BYTES);
  if (!raw.ok) return none;
  const lines = raw.value.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i]!.trim();
    if (!t.startsWith("{") || !t.includes('"result"')) continue;
    let j: any;
    try {
      j = JSON.parse(t);
    } catch {
      continue;
    }
    if (j?.type !== "result") continue;
    const u = j.usage;
    return {
      subtype: typeof j.subtype === "string" ? j.subtype : null,
      turns: num(j.num_turns),
      costUsd: num(j.total_cost_usd),
      usage:
        u && typeof u === "object"
          ? { input: num(u.input_tokens) ?? 0, cacheWrite: num(u.cache_creation_input_tokens) ?? 0, cacheRead: num(u.cache_read_input_tokens) ?? 0, output: num(u.output_tokens) ?? 0 }
          : null,
    };
  }
  return none;
}

export interface RunEntry extends RunResult {
  at: number;
  kind: "pass" | "chat" | "summary";
  hive: string;
  login: string;
  /** the pass's job (devPass, reviewPass, ...) or the ask's kind */
  job: string;
  model: string;
  effort: string;
  seconds: number;
  /** why the runner ended it (cap, rules changed, timeout), null when it ended by itself */
  ended: string | null;
}

/** append one run to logs/runs.jsonl, keeping the newest RUNLOG_MAX_LINES; a failure is returned, never thrown */
export function recordRun(io: Io, p: Paths, e: RunEntry): string | null {
  const file = join(p.logs, RUNLOG_FILE);
  const old = io.exists(file) ? io.readFile(file) : null;
  const lines = old && old.ok ? old.value.split("\n").filter(Boolean) : [];
  lines.push(JSON.stringify(e));
  const w = io.writeFile(file, lines.slice(-RUNLOG_MAX_LINES).join("\n") + "\n");
  return w.ok ? null : `could not record the run in ${file}: ${w.error}`;
}
