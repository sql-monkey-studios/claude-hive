// the real Io's secret file and terminal capture (#426); POSIX only (Windows uses DPAPI ciphertext in a user-owned folder)
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { realIo } from "../src/io/real.js";

describe.skipIf(process.platform === "win32")("realIo secrets and capture", () => {
  it("writeSecret makes the folder 0700 and the file 0600, and replaces it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hive-secret-"));
    try {
      const f = join(dir, "secrets", "alice.token");
      expect(realIo().writeSecret(f, "one\n").ok).toBe(true);
      expect(realIo().writeSecret(f, "two\n").ok).toBe(true);
      expect(readFileSync(f, "utf8")).toBe("two\n");
      expect(statSync(f).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("capture hands stdout and stderr to onOut, drops CLAUDE* variables, and returns the exit code", async () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "must-not-reach-the-child";
    const got: string[] = [];
    const r = await realIo().capture("sh", ["-c", "echo out; echo err >&2; echo \"[$CLAUDE_CODE_OAUTH_TOKEN][$KEEP]\"; exit 3"], { env: { KEEP: "yes" }, dropEnvPrefix: "CLAUDE", onOut: (c) => got.push(c) });
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    expect(r).toEqual({ ok: true, value: 3 });
    const text = got.join("");
    expect(text).toContain("out");
    expect(text).toContain("err");
    expect(text).toContain("[][yes]");
  });
});
