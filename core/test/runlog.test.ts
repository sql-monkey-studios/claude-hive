import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeIo } from "../src/io/fake.js";
import { lastResult, recordRun, RUNLOG_FILE, RUNLOG_MAX_LINES, type RunEntry } from "../src/runlog.js";
import { P } from "./helpers.js";

const RESULT = JSON.stringify({ type: "result", subtype: "success", num_turns: 6, total_cost_usd: 0.19, result: "secret answer text", usage: { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 50 } });

describe("runlog", () => {
  it("reads the numbers from the last result line and never the text", () => {
    const io = fakeIo({ files: { "/l.log": `{"type":"system","subtype":"init"}\nnot json\n${RESULT}\n` } });
    const r = lastResult(io, "/l.log");
    expect(r).toEqual({ subtype: "success", turns: 6, costUsd: 0.19, usage: { input: 3, cacheWrite: 100, cacheRead: 2000, output: 50 } });
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("gives nulls for a run that printed no result (killed, missing log)", () => {
    const io = fakeIo({ files: { "/l.log": `{"type":"assistant"}\n` } });
    expect(lastResult(io, "/l.log")).toEqual({ subtype: null, turns: null, costUsd: null, usage: null });
    expect(lastResult(io, "/none.log").turns).toBeNull();
  });

  it("appends one line per run and keeps only the newest lines", () => {
    const e = (n: number): RunEntry => ({ at: n, kind: "pass", hive: "h", login: "a", job: "devPass", model: "sonnet", effort: "high", seconds: 1, ended: null, subtype: null, turns: null, costUsd: null, usage: null });
    // seed the file just under the cap: recordRun rewrites the whole file, so 5000 appends would be quadratic and flake on a loaded box
    const seed = Array.from({ length: RUNLOG_MAX_LINES - 2 }, (_, i) => JSON.stringify(e(i))).join("\n") + "\n";
    const io = fakeIo({ files: { [join(P.logs, RUNLOG_FILE)]: seed } });
    for (let i = RUNLOG_MAX_LINES - 2; i < RUNLOG_MAX_LINES + 3; i++) expect(recordRun(io, P, e(i))).toBeNull();
    const lines = (io.readFile(join(P.logs, RUNLOG_FILE)) as { ok: true; value: string }).value.trim().split("\n");
    expect(lines.length).toBe(RUNLOG_MAX_LINES);
    expect(JSON.parse(lines[0]!).at).toBe(3);
  });
});
