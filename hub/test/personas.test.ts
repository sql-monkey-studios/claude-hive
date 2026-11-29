import { describe, expect, it } from "vitest";
import { parseConf, parseNtfyEvent, parsePersonas, parseSettings, parseUsage } from "../src/server/parse.js";
import { personaName } from "../src/server/github.js";
import { deriveState } from "../src/server/state.js";
import { logName, ROUTINE_TYPES } from "../src/web/log-logic.js";

// issue #182: agent names and light voices in the Hive log, display only. The persona never reaches a parser's input.

describe("persona config", () => {
  it("takes the crew name from PERSONA_NAME, else DISPLAY_NAME, else the handle", () => {
    expect(personaName(parseConf('PERSONA_NAME="Vesper"\nPERSONA_VOICE="dry"\n'), "tk")).toBe("Vesper");
    expect(personaName(parseConf('DISPLAY_NAME="Tess"\nPERSONA_VOICE="dry"\n'), "tk")).toBe("Tess");
    expect(personaName(parseConf('PERSONA_VOICE="dry"\n'), "tk")).toBe("tk");
  });
  it("has no persona without a name or voice, or with PERSONA=off", () => {
    expect(personaName(parseConf('DISPLAY_NAME="Tess"\n'), "tk")).toBeNull();
    expect(personaName(parseConf('PERSONA_NAME="Vesper"\nPERSONA=off\n'), "tk")).toBeNull();
    expect(personaName(parseConf('PERSONA_NAME="Vesper"\nPERSONA=OFF\n'), "tk")).toBeNull();
  });
  it("reads the studio personas=on|off line: on by default, the last line wins, not a numeric setting", () => {
    expect(parsePersonas("")).toBe(true);
    expect(parsePersonas("offline_hours=8\npersonas=off\n")).toBe(false);
    expect(parsePersonas("personas = OFF # quiet\n")).toBe(false);
    expect(parsePersonas("personas=off\npersonas=on\n")).toBe(true);
    expect(parsePersonas("# personas=off\n")).toBe(true);
    expect(parseSettings("personas=off\noffline_hours=8\n")).toEqual({ offlineHours: 8 });
  });
});

describe("Hive log names", () => {
  const accounts = [{ handle: "tk", persona: "Vesper" }, { handle: "sam", persona: null }];
  it("shows the crew name on routine lines only", () => {
    for (const type of ROUTINE_TYPES) expect(logName({ type, from: "tk" }, accounts)).toBe("Vesper");
  });
  it("keeps the handle on FIRE, ASK, ANSWER, TM and anything else", () => {
    for (const type of ["FIRE", "ASK", "ANSWER", "TM", "MYSTERY"]) expect(logName({ type, from: "tk" }, accounts)).toBe("tk");
  });
  it("keeps the handle with no persona (off, or none set) and for unknown senders", () => {
    expect(logName({ type: "HELLO", from: "sam" }, accounts)).toBe("sam");
    expect(logName({ type: "HELLO", from: "ghost" }, accounts)).toBe("ghost");
    expect(logName({ type: "HELLO", from: "tk" }, [])).toBe("tk");
  });
  it("is display only: the line the parser sees is unchanged by it", () => {
    const e = { id: "a", time: 10, event: "message", message: "tk FIRE peer-silent sam (last message 2026-11-29T10:00:00Z) [s3/100]" };
    const before = parseNtfyEvent(e);
    logName(before!, accounts);
    expect(parseNtfyEvent(e)).toEqual(before);
    expect(before).toMatchObject({ from: "tk", type: "FIRE", text: "peer-silent sam (last message 2026-11-29T10:00:00Z)" });
  });
});

describe("parsers still read persona-tagged routine lines", () => {
  it("HELLO and CLAIM with a trailing tag keep their sender, type and leading fields", () => {
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "tk CLAIM 42 (Vesper) [s4/100]" })).toEqual({ id: "a", time: 1, from: "tk", type: "CLAIM", text: "42 (Vesper)" });
    expect(parseNtfyEvent({ id: "a", time: 1, event: "message", message: "tk HELLO tk ~Vesper [s5/100]" })).toMatchObject({ from: "tk", type: "HELLO", text: "tk ~Vesper" });
  });
  it("a USAGE line with a trailing tag keeps every usage field", () => {
    const base = "42% 61% 2026-11-24T14:00:00Z r5=2026-11-20T15:10:00Z agents=2 at=2026-11-20T12:00:00Z pace=ON_PACE mode=AT";
    expect(parseUsage(`${base} ~Vesper`)).toEqual(parseUsage(base));
  });
});

describe("deriveState carries the crew name to the log", () => {
  it("passes each account's persona through, null when absent", () => {
    const ok = { ok: true, at: 1, error: null };
    const s = deriveState({
      id: "p", name: "P", repo: "o/r", now: 1000, issues: [], recent: [], latest: [], sources: { github: ok, channel: ok },
      accounts: [{ handle: "tk", displayName: "TK", rank: 1, reserve: false, persona: "Vesper" }, { handle: "sam", displayName: "SAM", rank: 2, reserve: false }],
    });
    expect(s.accounts.map((a) => a.persona)).toEqual(["Vesper", null]);
  });
});
