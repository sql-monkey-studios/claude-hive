// the real Io's writeFile over a file that is already there (#579); POSIX only (Windows has no modes, and links need rights)
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { realIo } from "../src/io/real.js";

describe.skipIf(process.platform === "win32")("realIo writeFile", () => {
  it("keeps an existing file's mode, and writes through a link without replacing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hive-keep-"));
    try {
      const real = join(dir, "dotfiles.json");
      const link = join(dir, "settings.json");
      writeFileSync(real, "one\n");
      chmodSync(real, 0o600);
      symlinkSync(real, link);
      expect(realIo().writeFile(link, "two\n").ok).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe("two\n");
      expect(statSync(real).mode & 0o777).toBe(0o600);
      // a link whose target is not there yet
      rmSync(real);
      expect(realIo().writeFile(link, "three\n").ok).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, "utf8")).toBe("three\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
