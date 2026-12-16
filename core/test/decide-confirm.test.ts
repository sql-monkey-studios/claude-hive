// The member plugin's confirmation before `hive decide` (#564): what the hook asks, denies and lets pass, and its launcher.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decideConfirm, plainWords } from "../src/decideconfirm.js";
import { snapshotPath, type DecisionItem } from "../src/decide.js";
import { out } from "../src/io/fake.js";
import { P, PROJ, HIVE, HOME, hiveFiles, world } from "./helpers.js";

const CWD = "/work/game";
const item = (n: number, over: Partial<DecisionItem>): DecisionItem => ({ kind: "question", number: n, title: `item ${n}`, url: "https://x", author: null, channel: null, quote: "", block: null, ...over });
const ITEMS = [
  item(12, { block: { question: "Ship it?", context: "", options: ["red paint", "green paint", "blue paint"], recommended: "Go green,\nthen ship." } }),
  item(14, { kind: "suggestion", quote: "the menu is slow" }),
];

function rig(files: Record<string, string> = {}, snapshot = true) {
  const io = world(hiveFiles(files));
  if (snapshot) io.files.set(snapshotPath(P, HIVE, "mia", PROJ), JSON.stringify({ version: 1, hive: HIVE, project: PROJ, login: "mia", at: 0, unread: false, items: ITEMS }));
  io.on("gh auth token --user mia", out("tok-mia\n")).on("gh api user --jq .login", out("mia\n")).on(`git -C ${CWD} remote get-url origin`, out("https://github.com/acme/game.git\n"));
  return io;
}
const bashCall = (command: string, mode?: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: CWD, ...(mode ? { permission_mode: mode } : {}) });
const hook = async (command: string, o: { mode?: string; env?: Record<string, string>; files?: Record<string, string>; snapshot?: boolean } = {}) => {
  const raw = await decideConfirm(rig(o.files, o.snapshot), P, bashCall(command, o.mode), o.env ?? {});
  return raw ? (JSON.parse(raw).hookSpecificOutput as { hookEventName: string; permissionDecision: string; permissionDecisionReason: string }) : null;
};
const D = "hive decide 12 --project acme/game";

describe("what passes without a word", () => {
  it.each(["ls -la", "gh pr view 12", "hive decisions --project acme/game --json", "hive board", "git commit -m 'decided to wait'", "node cli.js decisions --item 3"])("%s", async (cmd) => {
    expect(await hook(cmd)).toBeNull();
  });
  it("a tool that is not Bash", async () => {
    expect(await decideConfirm(rig(), P, JSON.stringify({ tool_name: "Edit", tool_input: { command: D } }), {})).toBeNull();
  });
  it("malformed input that does not look like a decide", async () => {
    expect(await decideConfirm(rig(), P, "not json at all", {})).toBeNull();
  });
});

describe("a plain `hive decide` asks the member, naming the project, item, verb and the words", () => {
  it("--yes quotes the recommendation from the snapshot", async () => {
    const r = await hook(`${D} --yes`);
    expect(r).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "ask" });
    expect(r!.permissionDecisionReason).toContain("acme/game#12");
    expect(r!.permissionDecisionReason).toContain("Accept the recommendation");
    expect(r!.permissionDecisionReason).toContain("Go green,\n    then ship.");
    expect(r!.permissionDecisionReason).toContain("as mia");
  });

  it("--option N quotes the option text of the 1-based N: 1 is the first option shown, 3 the last", async () => {
    expect((await hook(`${D} --option 1`))!.permissionDecisionReason).toMatch(/Pick option 1 of 3:\n\s+red paint/);
    expect((await hook(`${D} --option 2`))!.permissionDecisionReason).toMatch(/Pick option 2 of 3:\n\s+green paint/);
    expect((await hook(`${D} --option 3`))!.permissionDecisionReason).toMatch(/Pick option 3 of 3:\n\s+blue paint/);
    for (const bad of ["0", "4"]) expect(await hook(`${D} --option ${bad}`)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("numbered 1 to 3") });
  });

  it("--answer-file and --note-file quote the file's words", async () => {
    const io = rig();
    io.files.set(resolvePath(CWD, "a.md"), "my own answer\n");
    io.files.set(resolvePath(CWD, "n.md"), "looks right to me\n");
    const ask = async (cmd: string) => JSON.parse((await decideConfirm(io, P, bashCall(cmd), {}))!).hookSpecificOutput;
    expect((await ask(`${D} --answer-file a.md`)).permissionDecisionReason).toContain("Your own answer, from a.md:\n    my own answer");
    expect((await ask("hive decide 14 --project acme/game --approve --note-file n.md")).permissionDecisionReason).toContain("looks right to me");
    expect((await ask("hive decide 14 --project acme/game --deny")).permissionDecisionReason).toContain("Decline this suggestion");
  });

  it("an unreadable answer file is a deny", async () => {
    expect(await hook(`${D} --answer-file nowhere.md`)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("cannot read the answer file nowhere.md") });
  });

  it("a decide that would be refused (no snapshot entry) is a deny that says what to run first", async () => {
    expect(await hook(`${D} --yes`, { snapshot: false })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("hive decisions --project acme/game") });
  });

  it.each([
    ["the cli by node", "node /home/me/.claude-hive/current/core/dist/cli.js decide 12 --project acme/game --yes"],
    ["a tilde path", "node ~/.claude-hive/current/core/dist/cli.js decide 12 --project acme/game --yes"],
    ["a quoted path to node and the cli", `"node" "${HOME}/.claude-hive/current/core/dist/cli.js" decide 12 --project 'acme/game' --yes`],
    ["a full path to hive", "/usr/local/bin/hive decide 12 --project acme/game --yes"],
    ["a bare project name", "hive decide 12 --project game --yes"],
  ])("%s", async (_what, cmd) => {
    expect(await hook(cmd)).toMatchObject({ permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("acme/game#12") });
  });
});

describe("a decide inside a longer command is a deny that says to run it alone, and never quotes a file", () => {
  const SECRET = "WORDS-FROM-A-FILE";
  it.each([
    ["chaining with cd", `cd x && ${D} --yes`],
    ["a file written in the same call", `printf 'other' > a.md && ${D} --answer-file a.md`],
    ["tee", `echo hi | tee a.md; ${D} --answer-file a.md`],
    ["a process substitution", `${D} --answer-file <(echo hi)`],
    ["a command substitution", `${D} --answer-file $(echo a.md)`],
    ["backticks", `${D} --answer-file \`echo a.md\``],
    ["a redirection", `${D} --yes > out.txt`],
    ["a pipe", `echo 12 | xargs hive decide --project acme/game --yes`],
    ["bash -c", `bash -c 'hive decide 12 --project acme/game --yes'`],
    ["env", `env X=1 hive decide 12 --project acme/game --yes`],
    ["a variable prefix", `X=1 ${D} --yes`],
    ["sudo", `sudo ${D} --yes`],
    ["eval", `eval "${D} --yes"`],
    ["a newline", `${D} --yes\necho done`],
    ["a trailing background job", `${D} --yes &`],
  ])("%s", async (_what, cmd) => {
    const r = await hook(cmd, { files: { [resolvePath(CWD, "a.md")]: SECRET } });
    expect(r).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Run `hive decide` alone") });
    expect(r!.permissionDecisionReason).not.toContain(SECRET);
  });

  it("words that only mention decide are asked about, not denied", async () => {
    expect(await hook("echo hive; echo decide")).toMatchObject({ permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("mentions `hive decide`") });
  });
});

describe("permission modes and hive sessions", () => {
  it.each(["default", "acceptEdits", "plan"])("%s asks", async (mode) => {
    expect(await hook(`${D} --yes`, { mode })).toMatchObject({ permissionDecision: "ask" });
  });
  it.each(["bypassPermissions", "dontAsk", "auto", "somethingNew"])("%s denies, saying to leave the mode", async (mode) => {
    expect(await hook(`${D} --yes`, { mode })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Leave that mode") });
  });
  it("a hive session is denied a decide in any form, and passes everything else", async () => {
    const env = { HIVE_SESSION: "acme/acme-hive:alice" };
    expect(await hook(`${D} --yes`, { env })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("never answers decisions") });
    expect(await hook(`bash -c '${D} --yes'`, { env })).toMatchObject({ permissionDecision: "deny" });
    expect(await hook("hive decisions --project acme/game", { env })).toBeNull();
    expect(await hook("echo hive; echo decide", { env })).toBeNull();
  });
  it("malformed input that looks like a decide is a deny", async () => {
    expect(JSON.parse((await decideConfirm(rig(), P, `{"tool_input": hive decide`, {}))!).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

describe("plainWords reads one plain command and nothing else", () => {
  it("splits quoted words and expands a leading ~", () => {
    expect(plainWords(`hive decide 'a b' "c d" ~/x e\\ f`, "/h")).toEqual(["hive", "decide", "a b", "c d", "/h/x", "e f"]);
  });
  it.each(["a && b", "a; b", "a | b", "a > b", "a < b", "a $(b)", "a `b`", "a $HOME", 'a "$HOME"', "a 'unterminated", "a *.md", "a # c", "a\nb", "(a)", "a {b,c}"])("%s is not plain", (cmd) => {
    expect(plainWords(cmd, "/h")).toBeNull();
  });
});

describe("the launcher (plugin-member/bin/decide-confirm.mjs)", () => {
  const launcher = join(dirname(fileURLToPath(import.meta.url)), "..", "plugin-member", "bin", "decide-confirm.mjs");
  const run = (home: string, input: string) => spawnSync(process.execPath, [launcher], { env: { ...process.env, HOME: home, USERPROFILE: home }, input, encoding: "utf8" });
  const cli = (home: string, source: string) => {
    const dir = join(home, ".claude-hive", "current", "core", "dist");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cli.js"), source);
  };

  it("ends at once, with no output, for a call that is nothing like a decide, even with no release installed", () => {
    const home = mkdtempSync(join(tmpdir(), "hive-confirm-"));
    expect(run(home, bashCall("ls"))).toMatchObject({ status: 0, stdout: "" });
    expect(run(home, bashCall("hive decisions"))).toMatchObject({ status: 0, stdout: "" });
  });

  it("hands a decide-looking call to the installed release and prints its answer; says nothing when the release says nothing", () => {
    const home = mkdtempSync(join(tmpdir(), "hive-confirm-"));
    cli(home, `process.stdin.resume(); process.stdin.on("end", () => { console.log('{"answer":"from the release"}'); });`);
    expect(run(home, bashCall(`${D} --yes`))).toMatchObject({ status: 0, stdout: '{"answer":"from the release"}\n' });
    cli(home, "process.exit(0);");
    expect(run(home, bashCall(`${D} --yes`))).toMatchObject({ status: 0, stdout: "" });
  });

  it("with no release, or one that fails or lacks decide-confirm, a decide-looking call asks (deny where an ask may not stop the member)", () => {
    const home = mkdtempSync(join(tmpdir(), "hive-confirm-"));
    const asked = (input: string) => JSON.parse(run(home, input).stdout).hookSpecificOutput.permissionDecision;
    expect(asked(bashCall(`${D} --yes`))).toBe("ask");
    expect(asked(bashCall(`${D} --yes`, "bypassPermissions"))).toBe("deny");
    cli(home, 'console.log("usage: hive install | ..."); process.exit(1);');
    expect(asked(bashCall(`${D} --yes`))).toBe("ask");
    expect(asked(`not json ${D}`)).toBe("ask");
  });
});
