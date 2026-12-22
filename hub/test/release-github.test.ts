// What the hub asks GitHub to cut a release (#593): the tag's date, green main, what changed, and an annotated tag.
import { describe, expect, it } from "vitest";
import { HiveGitHub } from "../src/server/hives/github.js";

const REPO = "acme/claude-hive";
function hub(answers: Record<string, [number, unknown]>) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const gh = new HiveGitHub("t", (async (url: string, init?: RequestInit) => {
    const path = String(url).replace("https://api.github.com", "");
    calls.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    const [status, body] = answers[path] ?? [404, { message: "Not Found" }];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch);
  return { gh, calls };
}

describe("cutting a release on GitHub (#593)", () => {
  it("reads an annotated tag's own date, and a plain tag's commit date", async () => {
    const { gh } = hub({
      [`/repos/${REPO}/git/ref/tags/v1.0.0`]: [200, { object: { type: "tag", sha: "t1" } }],
      [`/repos/${REPO}/git/tags/t1`]: [200, { tagger: { date: "2026-12-18T10:00:00Z" } }],
      [`/repos/${REPO}/git/ref/tags/v1.0.1`]: [200, { object: { type: "commit", sha: "c1" } }],
      [`/repos/${REPO}/git/commits/c1`]: [200, { committer: { date: "2026-12-19T10:00:00Z" } }],
    });
    expect(await gh.tagDate(REPO, "v1.0.0")).toEqual({ ok: true, value: Date.parse("2026-12-18T10:00:00Z") });
    expect(await gh.tagDate(REPO, "v1.0.1")).toEqual({ ok: true, value: Date.parse("2026-12-19T10:00:00Z") });
    expect(await gh.tagDate(REPO, "v9.0.0")).toMatchObject({ ok: false, error: expect.stringContaining("404") });
  });

  it("lists the merged PRs' titles and the files of a comparison", async () => {
    const { gh } = hub({
      [`/repos/${REPO}/compare/v1.0.0...abc`]: [200, { status: "ahead", files: [{ filename: "core/a.ts" }], commits: [{ commit: { message: "fix: a" } }, { commit: { message: "Merge pull request #7 from acme/fix\n\nfix(core): a" } }] }],
    });
    expect(await gh.compare(REPO, "v1.0.0", "abc")).toEqual({ ok: true, value: { ahead: true, files: ["core/a.ts"], merged: ["fix(core): a (#7)"] } });
  });

  it("makes the tag object, then its ref; a refusal says why", async () => {
    const ok = hub({ [`/repos/${REPO}/git/tags`]: [201, { sha: "t2" }], [`/repos/${REPO}/git/refs`]: [201, {}] });
    expect(await ok.gh.createTag(REPO, "v1.0.2", "abc", "notes")).toEqual({ ok: true, value: null });
    expect(ok.calls.map((c) => [c.method, c.body])).toEqual([
      ["POST", { tag: "v1.0.2", message: "notes", object: "abc", type: "commit" }],
      ["POST", { ref: "refs/tags/v1.0.2", sha: "t2" }],
    ]);
    const no = hub({ [`/repos/${REPO}/git/tags`]: [403, { message: "Resource not accessible" }] });
    expect(await no.gh.createTag(REPO, "v1.0.2", "abc", "notes")).toEqual({ ok: false, error: `GitHub answered 403 tagging ${REPO}: Resource not accessible` });
  });
});
