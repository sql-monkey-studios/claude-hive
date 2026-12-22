import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { out } from "../src/io/fake.js";
import type { MachineAccount } from "../src/shared/config.js";
import { MODELS_URL, NEWEST_REFRESH_MS, NEWEST_RETRY_MS, newestFrom, newestModelArgs, readNewest, refreshNewest, syncUserSettings } from "../src/newest.js";
import { HOME, P, world } from "./helpers.js";

const ALICE: MachineAccount = { login: "alice", claudeConfigDir: "~/.claude", hives: [] };
const SETTINGS = join(HOME, ".claude", "settings.json");

/** the Models API answer, newest first as Anthropic lists it */
const LIST = JSON.stringify({
  data: [
    { id: "claude-sonnet-5-6", created_at: "2026-12-21T00:00:00Z" },
    { id: "claude-opus-5-6", created_at: "2026-12-21T00:00:00Z" },
    { id: "claude-fable-5-2", created_at: "2026-11-09T18:30:00Z" },
    { id: "claude-haiku-5-5", created_at: "2026-10-07T18:00:00Z" },
    { id: "claude-sonnet-5-5", created_at: "2026-09-28T00:00:00Z" },
    { id: "claude-opus-5-5", created_at: "2026-09-21T16:24:00Z" },
    { id: "claude-haiku-4-5-20251001", created_at: "2025-10-15T00:00:00Z" },
  ],
});

describe("newest models", () => {
  it("picks the latest release of each family, whatever order the list is in", () => {
    const shuffled = JSON.stringify({ data: [...JSON.parse(LIST).data].reverse() });
    expect(newestFrom(shuffled)).toEqual({ ok: true, value: { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-6", opus: "claude-opus-5-6", fable: "claude-fable-5-2" } });
    expect(newestFrom("nope").ok).toBe(false);
    expect(newestFrom(JSON.stringify({ data: [{ id: "gpt-9", created_at: "2026-01-01T00:00:00Z" }] })).ok).toBe(false);
  });

  it("reads the list with the account's own sign-in, caches it, and hive runs pass it as --settings", async () => {
    const io = world();
    const seen: Record<string, string>[] = [];
    const inner = io.http;
    io.http = async (url, req) => (seen.push(req.headers ?? {}), inner(url, req));
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    expect(newestModelArgs(io, P)).toEqual([]);
    const r = await refreshNewest(io, P, [ALICE]);
    expect(r.ok && r.value.error).toBe(null);
    expect(seen[0]).toMatchObject({ Authorization: "Bearer sk-ant-oat-SECRET" });
    for (const v of io.files.values()) expect(v).not.toContain("SECRET");
    expect(newestModelArgs(io, P)).toEqual([
      "--settings",
      JSON.stringify({ env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6", ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-2" } }),
    ]);
  });

  it("reads at most every NEWEST_REFRESH_MS and keeps the last good list when a read fails", async () => {
    const io = world();
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    await refreshNewest(io, P, [ALICE]);
    io.setNow(io.now() + NEWEST_REFRESH_MS - 1000);
    await refreshNewest(io, P, [ALICE]);
    expect(io.calls.filter((c) => c.startsWith(`HTTP GET ${MODELS_URL}`)).length).toBe(1);
    io.setNow(io.now() + 1000);
    io.on(`HTTP GET ${MODELS_URL}`, out("", 500));
    const r = await refreshNewest(io, P, [ALICE]);
    expect(r.ok && r.value.error).toMatch(/cannot list the models/);
    expect(readNewest(io, P)?.newest.sonnet).toBe("claude-sonnet-5-6");
  });

  it("puts the newest models in the account's Claude Code settings, replacing an old pin and keeping the rest", async () => {
    const io = world({ [SETTINGS]: JSON.stringify({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5", OTHER: "1" }, model: "opus" }) });
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    await refreshNewest(io, P, [ALICE]);
    const r = syncUserSettings(io, P, ALICE);
    expect(r.ok && r.value).toContain("ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet-5-6");
    const s = JSON.parse(io.files.get(SETTINGS)!);
    expect(s).toMatchObject({ model: "opus", env: { OTHER: "1", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6" } });
    expect(syncUserSettings(io, P, ALICE)).toEqual({ ok: true, value: [] });
  });

  it("leaves a settings file that is not JSON alone, and changes nothing before the list is known", async () => {
    const io = world({ [SETTINGS]: "{ not json" });
    expect(syncUserSettings(io, P, ALICE)).toEqual({ ok: true, value: [] });
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    await refreshNewest(io, P, [ALICE]);
    expect(syncUserSettings(io, P, ALICE).ok).toBe(false);
    expect(io.files.get(SETTINGS)).toBe("{ not json");
  });

  it("tries again sooner after a failed read, and keeps a family a new list leaves out", async () => {
    const io = world();
    io.on(`HTTP GET ${MODELS_URL}`, out("", 500));
    await refreshNewest(io, P, [ALICE]);
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    io.setNow(io.now() + NEWEST_RETRY_MS);
    await refreshNewest(io, P, [ALICE]);
    expect(readNewest(io, P)?.newest.sonnet).toBe("claude-sonnet-5-6");
    io.on(`HTTP GET ${MODELS_URL}`, out(JSON.stringify({ data: [{ id: "claude-sonnet-6", created_at: "2027-01-01T00:00:00Z" }, { id: "claude-opus-9-preview", created_at: "2027-01-01T00:00:00Z" }] })));
    io.setNow(io.now() + NEWEST_REFRESH_MS);
    await refreshNewest(io, P, [ALICE]);
    expect(readNewest(io, P)?.newest).toMatchObject({ sonnet: "claude-sonnet-6", opus: "claude-opus-5-6", fable: "claude-fable-5-2" });
  });

  it("reads a settings file with a byte-order mark, and leaves a Bedrock or Vertex one alone", async () => {
    const io = world({ [SETTINGS]: "\uFEFF" + JSON.stringify({ model: "opus" }) });
    io.on(`HTTP GET ${MODELS_URL}`, out(LIST));
    await refreshNewest(io, P, [ALICE]);
    expect(syncUserSettings(io, P, ALICE).ok).toBe(true);
    expect(JSON.parse(io.files.get(SETTINGS)!).env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5-6");
    for (const flag of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) {
      const theirs = JSON.stringify({ env: { [flag]: "1", ANTHROPIC_DEFAULT_SONNET_MODEL: "theirs" } });
      io.files.set(SETTINGS, theirs);
      expect(syncUserSettings(io, P, ALICE)).toEqual({ ok: true, value: [] });
      expect(io.files.get(SETTINGS)).toBe(theirs);
    }
  });
});
