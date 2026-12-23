import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewedHead } from "../src/tracker.js";

// #623: the skill ran `/code-review medium`, which forks and can read the wrong checkout or a neighbouring PR's worktree
// and then review nothing or the wrong thing. The skill now pins the diff; this runs its own commands to hold it to that.
const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../plugin/skills/hive-review/SKILL.md"), "utf8");
const blocks = [...skill.matchAll(/^ *```sh\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]!);

describe("hive-review pins what it reviews (#623)", () => {
  it("never asks for the forked /code-review", () => {
    expect(skill).not.toContain("/code-review medium");
    expect(skill.replace(/\s+/g, " ")).toContain("Never run `/code-review`");
  });

  // the PR's own .gitattributes can hide a file's lines from `git diff`
  it("does not count a file shown as binary as read", () => {
    const md = skill.replace(/\s+/g, " ");
    expect(md).toContain("A file shown as `Binary files differ` has not been read.");
    expect(md).toContain("git diff --text");
    expect(md).toContain("diff --no-ext-diff --no-textconv <base sha> <head sha>");
    // the extra standards/spec reviewers get the same guarded command and the same rule
    expect(md).toContain("the only diff is `git -C <worktree path> diff --no-ext-diff --no-textconv <base sha> <head sha>`");
    expect(md).toContain("Give them the `Binary files differ` rule above too.");
  });

  it("the comment with its Read line still names the head the way the gate reads it", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const comment = `[HIVE-REVIEW]\nHead: ${sha}\nRead: 2 files, base ${sha}\nNo blocking findings.`;
    expect(skill).toMatch(/Head: <full 40-character sha>\n *Read: <number of files> files, base <base sha>\n/);
    expect(reviewedHead(comment)).toBe(sha);
  });

  // bash and a stub gh: core CI runs on Linux, members also on macOS
  describe.skipIf(process.platform === "win32")("its commands, run in a hive folder that also holds a neighbouring PR", () => {
    let hive: string;
    let head: string;
    let merged: string;

    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

    const commit = (repo: string, file: string) => {
      writeFileSync(join(repo, file), `${file}\n`);
      git(repo, "add", file);
      git(repo, "commit", "-qm", file);
      return git(repo, "rev-parse", "HEAD");
    };

    /** the skill's two `sh` blocks for PR 5, run from the hive folder as one script */
    const run = (baseTip: string, filesGitHubLists: string[]) => {
      writeFileSync(join(hive, "bin/gh"), `#!/bin/sh\nprintf '%s\\n' ${filesGitHubLists.map((f) => `'${f}'`).join(" ")}\n`);
      chmodSync(join(hive, "bin/gh"), 0o755);
      const script = blocks
        .join("\n")
        .replaceAll("<owner>__<repo>", "o__r")
        .replaceAll("<your login>", "tm")
        .replaceAll("<pr>", "5")
        .replaceAll("<head sha>", head)
        .replaceAll("<base tip>", baseTip)
        .replaceAll("<owner>/<repo>", "o/r");
      try {
        return execFileSync("bash", ["-c", script], { cwd: hive, encoding: "utf8", stdio: "pipe", env: { ...process.env, PATH: `${join(hive, "bin")}:${process.env.PATH}` } });
      } catch (e) {
        return (e as { stdout: string }).stdout;
      }
    };

    beforeAll(() => {
      hive = mkdtempSync(join(tmpdir(), "hive-review-"));
      const origin = join(hive, "origin");
      mkdirSync(origin);
      mkdirSync(join(hive, "bin"));
      git(origin, "init", "-qb", "main");
      commit(origin, "base.txt");
      git(origin, "checkout", "-qb", "neighbour");
      commit(origin, "neighbour.txt");
      git(origin, "checkout", "-qb", "pr", "main");
      head = commit(origin, "mine.txt");
      git(origin, "update-ref", "refs/pull/5/head", head);
      git(origin, "checkout", "-q", "main");
      git(hive, "clone", "-q", origin, join(hive, "projects/o__r"));
      // main moves on after the PR branched: that is not part of the PR
      commit(origin, "later.txt");
    });

    afterAll(() => rmSync(hive, { recursive: true, force: true }));

    it("lists the PR's own files only, and agrees with GitHub's list", () => {
      expect(blocks).toHaveLength(2);
      const out = run("origin/main", ["mine.txt"]);
      expect(out).toContain("SAME");
      expect(out).toContain("mine.txt");
      expect(out).not.toMatch(/neighbour\.txt|later\.txt/);
    });

    it("reviews again with the earlier review worktree still there", () => {
      run("origin/main", ["mine.txt"]);
      writeFileSync(join(hive, "work/tm/o__r/rv-5/stale.txt"), "left over\n");
      expect(run("origin/main", ["mine.txt"])).toContain("SAME");
      expect(existsSync(join(hive, "work/tm/o__r/rv-5/stale.txt"))).toBe(false);
    });

    it("lists a renamed file under both names, as GitHub's two fields do", () => {
      const origin = join(hive, "origin");
      const before = head;
      git(origin, "checkout", "-qb", "renamed", "main");
      git(origin, "mv", "base.txt", "moved.txt");
      git(origin, "commit", "-qm", "rename");
      head = git(origin, "rev-parse", "HEAD");
      git(origin, "update-ref", "refs/pull/5/head", head);
      git(origin, "checkout", "-q", "main");
      const out = run("origin/main", ["moved.txt", "base.txt"]);
      git(origin, "update-ref", "refs/pull/5/head", before);
      head = before;
      expect(out).toContain("SAME");
    });

    it("matches a file name git would otherwise quote", () => {
      const origin = join(hive, "origin");
      const before = head;
      git(origin, "checkout", "-qb", "quoted", "main");
      head = commit(origin, 'say "hi" é.txt');
      git(origin, "update-ref", "refs/pull/5/head", head);
      git(origin, "checkout", "-q", "main");
      const out = run("origin/main", ['say "hi" é.txt']);
      git(origin, "update-ref", "refs/pull/5/head", before);
      head = before;
      expect(out).toContain("SAME");
    });

    it("does not say SAME when GitHub lists another file", () => {
      expect(run("origin/main", ["neighbour.txt"])).not.toContain("SAME");
    });

    it("after the merge, the merge commit's first parent still gives the PR's diff, where the default branch gives none", () => {
      const origin = join(hive, "origin");
      git(origin, "merge", "-q", "--no-ff", "-m", "merge", "pr");
      merged = git(origin, "rev-parse", "HEAD");
      expect(run(`${merged}^1`, ["mine.txt"])).toContain("SAME");
      expect(run("origin/main", ["mine.txt"])).not.toContain("SAME");
    });
  });
});
