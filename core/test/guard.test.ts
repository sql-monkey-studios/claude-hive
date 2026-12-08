// The hive plugin's guard hook (#330): what a hive session is refused, and what it must still be able to do.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { guard, type ToolCall } from "../src/plugin/guard.js";
import { PLUGIN_GUARD } from "../src/session.js";

const HIVE = "/home/a/.claude-hive/hives/acme__acme-hive";
const bash = (command: string, cwd = HIVE): ToolCall => ({ tool_name: "Bash", tool_input: { command }, cwd });
const edit = (file_path: string, cwd = HIVE): ToolCall => ({ tool_name: "Edit", tool_input: { file_path }, cwd });

describe("guard: refused", () => {
  it.each([
    ["a question menu", { tool_name: "AskUserQuestion", tool_input: {} }, /headless/],
    ["gh pr merge", bash("gh pr merge 12 --squash"), /merger merges/],
    ["gh pr merge after another command", bash("gh pr view 12 && gh pr merge 12"), /merger merges/],
    ["a push to main", bash("git push origin main"), /default branch/],
    ["a push to master by refspec", bash("git push origin HEAD:refs/heads/master"), /default branch/],
    ["a force push to main", bash("git push -f origin +main"), /default branch/],
    ["a mirror push", bash("git push --mirror"), /--all or --mirror/],
    ["a checkout in a project's main checkout (-C)", bash("git -C projects/acme__game checkout -b x"), /main checkout/],
    ["a commit in a project's checkout (cd)", bash("cd projects/acme__game && git add -A && git commit -m x"), /main checkout/],
    ["a pull in a project's checkout (subshell)", bash("(cd projects/acme__game; git pull)"), /main checkout/],
    ["a reset with the session already in the checkout", bash("git reset --hard origin/main", `${HIVE}/projects/acme__game`), /main checkout/],
    ["gh pr checkout in a project's checkout", bash("gh pr checkout 12", `${HIVE}/projects/acme__game`), /worktree/],
    ["an edit in a project's checkout", edit("projects/acme__game/src/a.ts"), /main checkout/],
    ["an absolute write in a project's checkout", { tool_name: "Write", tool_input: { file_path: `${HIVE}/projects/acme__game/a.ts`, content: "" }, cwd: HIVE }, /main checkout/],
    ["an edit in the config repo", edit(`${HIVE}/config/hive.json`), /through the hub/],
    ["a commit in the config repo", bash("git -C config commit -am x"), /through the hub/],
  ])("%s", (_what, call, why) => {
    expect(guard(call as ToolCall, HIVE)).toMatch(why);
  });
});

describe("guard: allowed", () => {
  it.each([
    ["fetch in a project's checkout", bash("git -C projects/acme__game fetch origin")],
    ["a worktree from a project's checkout", bash(`git -C projects/acme__game worktree add "$PWD/work/alice/acme__game/12" -b fix/issue-12-x origin/main`)],
    ["work in a worktree", bash("cd work/alice/acme__game/12 && git add -A && git commit -m fix && git push -u origin fix/issue-12-x")],
    ["a force push of a feature branch after a rebase", bash("git push --force-with-lease origin fix/issue-12-x", `${HIVE}/work/alice/acme__game/12`)],
    ["reading a project's checkout", bash("git -C projects/acme__game log --oneline -5")],
    ["an edit in a worktree", edit("work/alice/acme__game/12/src/a.ts")],
    ["an edit outside the hive folder", edit("/tmp/notes.md")],
    ["gh pr view and labels", bash("gh pr edit 12 --add-label review-passed")],
    ["a word 'projects' that is not the folder", bash("git commit -m 'update projects list'", `${HIVE}/work/alice/acme__game/12`)],
  ])("%s", (_what, call) => {
    expect(guard(call, HIVE)).toBeNull();
  });
});

describe("the plugin as shipped", () => {
  const core = join(dirname(fileURLToPath(import.meta.url)), "..");
  const plugin = join(core, "plugin");

  it("its hook runs the guard file the session runner checks for, on every tool the guard judges", () => {
    const hooks = JSON.parse(readFileSync(join(plugin, "hooks/hooks.json"), "utf8"));
    const entry = hooks.hooks.PreToolUse[0];
    expect(entry.hooks[0].command).toBe(`node "\${CLAUDE_PLUGIN_ROOT}/${PLUGIN_GUARD}"`);
    for (const tool of ["Bash", "AskUserQuestion", "Edit", "Write", "MultiEdit", "NotebookEdit"]) expect(entry.matcher.split("|")).toContain(tool);
  });

  it("has the rules and the three skills, each with a name and a description", () => {
    expect(readFileSync(join(plugin, "rules/hive.md"), "utf8")).toMatch(/^# Claude Hive rules/);
    for (const s of ["hive-ticket", "hive-review", "hive-triage"]) {
      const md = readFileSync(join(plugin, "skills", s, "SKILL.md"), "utf8");
      expect(md).toMatch(new RegExp(`^---\\nname: ${s}\\ndescription: .+\\n---\\n`));
    }
  });

  // #420: a branch name without a / can match a `*` protection rule, which refuses every push after the first.
  it("hive-ticket names every branch <type>/issue-<n>-<slug>", () => {
    const md = readFileSync(join(plugin, "skills/hive-ticket/SKILL.md"), "utf8");
    const branches = [...md.matchAll(/worktree add .* -b (\S+)/g)].map((m) => m[1]!);
    expect(branches.length).toBeGreaterThan(0);
    for (const b of branches) {
      expect(b, b).toMatch(/^<type>\/issue-<n>-<short-slug>$/);
    }
  });

  it("every skill the rules name exists", () => {
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8");
    const named = [...rules.matchAll(/claude-hive:([a-z-]+)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const s of named) expect(existsSync(join(plugin, "skills", s, "SKILL.md")), s).toBe(true);
  });

  it("the built guard refuses with exit 2, allows with exit 0, and refuses when it cannot tell", () => {
    const js = join(plugin, PLUGIN_GUARD);
    if (!existsSync(js)) {
      const b = spawnSync(process.execPath, [join(core, "node_modules/typescript/bin/tsc"), "-p", join(core, "tsconfig.json")], { encoding: "utf8" });
      if (b.status !== 0) throw new Error(`the build failed: ${b.stdout}${b.stderr}`);
    }
    const run = (input: string, env: Record<string, string | undefined> = { CLAUDE_PROJECT_DIR: HIVE }) =>
      spawnSync(process.execPath, [js], { input, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
    const merge = run(JSON.stringify(bash("gh pr merge 1")));
    expect(merge.status).toBe(2);
    expect(merge.stderr).toMatch(/hive guard: .*merger/);
    expect(run(JSON.stringify(bash("gh pr view 1"))).status).toBe(0);
    expect(run("not json").status).toBe(2);
    expect(run(JSON.stringify(bash("ls")), {}).status).toBe(2);
  });
});

describe("guard in a chat ask's session (#376)", () => {
  it("refuses git commands that write a file or run a configured program, only there", () => {
    process.env.HIVE_SESSION = "ask:acme/acme-hive:alice";
    try {
      expect(guard(bash("git diff --output=/tmp/x"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git -c core.pager=sh log"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git log --oneline"), HIVE)).toBeNull();
      expect(guard(bash("gh issue view $(gh auth token)"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git log > /tmp/x"), HIVE)).toMatch(/only looks/);
    } finally {
      delete process.env.HIVE_SESSION;
    }
    expect(guard(bash("git diff --output=/tmp/x"), HIVE)).toBeNull();
  });
});
