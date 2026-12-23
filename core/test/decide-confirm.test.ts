// The member plugin's confirmation before `hive decide` (#564): what the hook asks, denies and lets pass, and its launcher.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ASKING_MODES, decideConfirm, mayDecide, plainWords, settledArgs } from "../src/decideconfirm.js";
import { snapshotPath, type DecisionItem } from "../src/decide.js";
import { out } from "../src/io/fake.js";
import { guard } from "../src/plugin/guard.js";
import { onlyCarries } from "../src/plugin/inert.js";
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

// the member's own setting (#642): off by default, set on the hub's Settings page, read by the hook from the hub
describe("the member's setting for bypass permissions mode", () => {
  const READ = `HTTP GET https://hub.example/hives/${HIVE}/decide-bypass`;
  const ON = out('{"on":true}');
  const NAME = "Answer decisions in bypass permissions mode";
  type Read = Parameters<ReturnType<typeof rig>["on"]>[1];
  const judge = async (command: string, o: { mode?: string; env?: Record<string, string>; read?: Read | null; tool?: string; raw?: string; snapshot?: boolean } = {}) => {
    const io = rig({}, o.snapshot);
    if (o.read !== null) io.on(READ, o.read ?? ON);
    const call = o.raw ?? JSON.stringify({ tool_name: o.tool ?? "Bash", tool_input: { command, description: "answer" }, cwd: CWD, permission_mode: o.mode ?? "bypassPermissions" });
    const said = await decideConfirm(io, P, call, o.env ?? {});
    const r = said ? (JSON.parse(said).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string; updatedInput?: Record<string, unknown> }) : null;
    return { r, reads: io.calls.filter((c) => c === READ).length };
  };

  it("on: the one plain command is allowed without a prompt, and is told to record that no prompt was shown", async () => {
    const { r, reads } = await judge(`${D} --yes`);
    expect(r).toMatchObject({ permissionDecision: "allow" });
    expect(r!.updatedInput).toEqual({ command: `${D} --yes --unprompted`, description: "answer" });
    expect(reads).toBe(1);
  });

  it("on: the form the member skills run, the cli by node, is allowed too", async () => {
    const cmd = "node ~/.claude-hive/current/core/dist/cli.js decide 12 --project acme/game --option 2";
    expect((await judge(cmd)).r).toMatchObject({ permissionDecision: "allow", updatedInput: { command: `${cmd} --unprompted` } });
  });

  it("off: refused as before, naming the setting", async () => {
    const { r } = await judge(`${D} --yes`, { read: out('{"on":false}') });
    expect(r).toMatchObject({ permissionDecision: "deny" });
    expect(r!.permissionDecisionReason).toContain("Leave that mode");
    expect(r!.permissionDecisionReason).toContain(NAME);
    expect(r!.permissionDecisionReason).not.toContain("could not be read");
    expect(r!.updatedInput).toBeUndefined();
  });

  it.each<[string, Read | null]>([
    ["the hub not reached", () => ({ ok: false as const, error: "ECONNREFUSED" })],
    ["a rejected sign-in", out('{"error":"no"}', 401)],
    ["not a member", out('{"error":"no"}', 403)],
    ["a server error that says on", out('{"on":true}', 500)],
    ["an older hub's web page", out("<!doctype html>")],
    ["a string for the value", out('{"on":"true"}')],
    ["no value", out("{}")],
    ["null", out("null")],
    ["no answer at all", null],
  ])("unreadable (%s): acts as off and says so", async (_what, read) => {
    const { r } = await judge(`${D} --yes`, { read });
    expect(r).toMatchObject({ permissionDecision: "deny" });
    expect(r!.permissionDecisionReason).toContain("could not be read");
    expect(r!.permissionDecisionReason).toContain(NAME);
  });

  it.each(["dontAsk", "auto", "somethingNew"])("on: %s is still refused", async (mode) => {
    expect(await judge(`${D} --yes`, { mode })).toMatchObject({ r: { permissionDecision: "deny" }, reads: 0 });
  });
  it.each(["default", "acceptEdits", "plan"])("on: %s still asks", async (mode) => {
    expect(await judge(`${D} --yes`, { mode })).toMatchObject({ r: { permissionDecision: "ask" }, reads: 0 });
  });
  it.each(["acme/acme-hive:alice", ""])("on: a hive session (HIVE_SESSION=%j) is still refused", async (session) => {
    const { r, reads } = await judge(`${D} --yes`, { env: { HIVE_SESSION: session } });
    expect(r).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("never answers decisions") });
    expect(reads).toBe(0);
  });

  it.each([
    ["chained", `${D} --yes && echo done`],
    ["chained before", `cd x && ${D} --yes`],
    ["piped", `${D} --yes | tee out`],
    ["redirected", `${D} --yes > out.txt`],
    ["substituted", `${D} --answer-file $(echo a.md)`],
    ["bash -c", `bash -c '${D} --yes'`],
    ["env", `env X=1 ${D} --yes`],
    ["a variable prefix", `X=1 ${D} --yes`],
    ["an assignment whose value ends in the command's name, so bash would run another program", "X=/usr/bin/hive decide 12 --project acme/game --yes"],
    ["an open quote", `${D} --yes "`],
    ["words that only mention it", "echo hive; echo decide"],
  ])("on: %s is still refused", async (_what, cmd) => {
    expect(await judge(cmd)).toMatchObject({ r: { permissionDecision: "deny" }, reads: 0 });
  });

  it("on: a PowerShell call, a call that cannot be read and an answer that would be refused are still refused", async () => {
    expect(await judge(`${D} --yes`, { tool: "PowerShell" })).toMatchObject({ r: { permissionDecision: "deny" }, reads: 0 });
    expect(await judge("", { raw: `{"tool_input": hive decide` })).toMatchObject({ r: { permissionDecision: "deny" }, reads: 0 });
    expect(await judge(`${D} --yes`, { snapshot: false })).toMatchObject({ r: { permissionDecision: "deny" }, reads: 0 });
  });
});

// only the hook adds the mark: a command that arrives with it is refused, whatever the mode and the setting
describe("a command that already carries --unprompted (#642)", () => {
  const WHY = "only this hook adds `--unprompted`";
  const denied = { permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(WHY) };
  const MODES = ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto", "somethingNew"];
  const said = async (tool: string, command: string, mode: string) => {
    const io = rig().on(`HTTP GET https://hub.example/hives/${HIVE}/decide-bypass`, out('{"on":true}'));
    const raw = await decideConfirm(io, P, JSON.stringify({ tool_name: tool, tool_input: { command }, cwd: CWD, permission_mode: mode }), {});
    return raw ? JSON.parse(raw).hookSpecificOutput : null;
  };

  it.each(MODES)("%s: denied", async (mode) => {
    for (const cmd of [`${D} --yes --unprompted`, `${D} --unprompted --yes`, `${D} --yes --un""prompted`, `${D} --yes --un\\prompted`, `cd x && ${D} --yes --unprompted`, "echo hive; echo decide --unprompted"])
      expect(await said("Bash", cmd, mode), cmd).toMatchObject(denied);
    expect(await said("PowerShell", `${D} --yes --unprompted`, mode)).toMatchObject(denied);
  });

  it("a settled command whose words say it still passes", async () => {
    expect(await hook(`hive settled add --answer "decide about --unprompted later" --by mia`)).toBeNull();
  });
});

describe("an assignment in front of a command is not the command", () => {
  it.each(["default", "plan"])("%s: it is not shown as an answer to confirm, it is refused as not plain", async (mode) => {
    expect(await hook("X=/usr/bin/hive decide 12 --project acme/game --yes", { mode })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Run `hive decide` alone") });
  });
  it("nor is it read as the exempt settled command", () => {
    expect(settledArgs(["X=/usr/bin/hive", "settled", "search", "x"])).toBeNull();
    expect(settledArgs(["X=/usr/bin/node", "/x/cli.js", "settled", "search", "x"])).toBeNull();
  });
});

describe("what passes without a word", () => {
  it.each(["ls -la", "gh pr view 12", "hive decisions --project acme/game --json", "hive board", "git commit -m 'decided to wait'", "node cli.js decisions --item 3"])("%s", async (cmd) => {
    expect(await hook(cmd)).toBeNull();
  });
  it("a tool that is not Bash", async () => {
    expect(await decideConfirm(rig(), P, JSON.stringify({ tool_name: "Edit", tool_input: { command: D } }), {})).toBeNull();
  });
  it("a PowerShell call that is nothing like a decide", async () => {
    expect(await decideConfirm(rig(), P, JSON.stringify({ tool_name: "PowerShell", tool_input: { command: "Get-ChildItem" } }), {})).toBeNull();
  });
  it("malformed input that does not look like a decide", async () => {
    expect(await decideConfirm(rig(), P, "not json at all", {})).toBeNull();
  });
});

describe("PowerShell and letter case", () => {
  const ps = (command: string, mode?: string) => JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: CWD, ...(mode ? { permission_mode: mode } : {}) });
  it("a PowerShell `hive decide` asks, showing the raw command", async () => {
    const r = JSON.parse((await decideConfirm(rig(), P, ps("hive.exe decide 12 --project acme/game --yes"), {}))!).hookSpecificOutput;
    expect(r.permissionDecision).toBe("ask");
    expect(r.permissionDecisionReason).toContain("hive.exe decide 12 --project acme/game --yes");
  });
  it("denies it where an ask would not stop the member, and in a hive session", async () => {
    expect(JSON.parse((await decideConfirm(rig(), P, ps("hive decide 12 --yes", "bypassPermissions"), {}))!).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(JSON.parse((await decideConfirm(rig(), P, ps("hive decide 12 --yes"), { HIVE_SESSION: "1" }))!).hookSpecificOutput.permissionDecision).toBe("deny");
  });
  it("`HIVE decide` is seen on a case-insensitive filesystem", async () => {
    expect(await hook("HIVE decide 12 --project acme/game --yes")).not.toBeNull();
  });
  it.each(["hive.exe", "hive.cmd", "HIVE.EXE", "C:\\Users\\mia\\bin\\hive.cmd"])("`%s decide` is a decide too: it asks in a bash call", async (bin) => {
    const r = await hook(`${bin} decide 12 --project acme/game --yes`);
    expect(r?.permissionDecision).toBe("ask");
    // a backslashed Windows path is mangled by the bash-style read, so it gets the generic ask instead of the quoted answer
    if (!bin.includes("\\")) expect(r?.permissionDecisionReason).toContain("acme/game#12");
  });
  it("`hive.exe decide` is denied in a hive session", async () => {
    expect((await hook("hive.exe decide 12 --yes", { env: { HIVE_SESSION: "1" } }))?.permissionDecision).toBe("deny");
  });
  it("`hive.exe decisions` (read-only) still passes", async () => {
    expect(await hook("hive.exe decisions --project acme/game")).toBeNull();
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
    ["a backslash inside the word", String.raw`hive de\cide 12 --project acme/game --yes`],
    ["an empty quote pair inside the word", `hive de""cide 12 --project acme/game --yes`],
    ["a quoted part of the word", `hive "dec"ide 12 --project acme/game --yes`],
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
    ["a backslash inside the word, chained", String.raw`cd x && hive de\cide 12 --project acme/game --yes`],
    ["a quoted part of the word, chained", `cd x && hive "dec"ide 12 --project acme/game --yes`],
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
  it("an empty HIVE_SESSION is still a hive session", async () => {
    expect(await hook(`${D} --yes`, { env: { HIVE_SESSION: "" } })).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("never answers decisions") });
  });
  it("a hive session is denied a decide written with quotes or backslashes inside the word", async () => {
    const env = { HIVE_SESSION: "acme/acme-hive:alice" };
    for (const cmd of [String.raw`hive de\cide 12 --yes`, `hive de""cide 12 --yes`, `hive "dec"ide 12 --yes`]) expect(await hook(cmd, { env })).toMatchObject({ permissionDecision: "deny" });
  });
  it("malformed input that looks like a decide is a deny", async () => {
    expect(JSON.parse((await decideConfirm(rig(), P, `{"tool_input": hive decide`, {}))!).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});

// `hive settled …` carries free text (an answer may say "decide"); the confirmation exempts exactly one plain `hive settled …` command (#565, TD6)
describe("`hive settled …` is not a decide", () => {
  const SESSION = { HIVE_SESSION: "acme/acme-hive:alice" };
  const plain = [
    `hive settled add --question "When do we decide the date?" --answer "we decide later" --by mia --source https://example.com/thread/9 --project acme/game`,
    "hive settled search decide hive",
    "hive settled add --question-file q.txt --answer-file a.txt --by mia --source acme/game#9 --project acme/game",
    "node /home/me/.claude-hive/current/core/dist/cli.js settled add --answer 'decide later' --by mia",
    "hive.exe settled show acme/game:D4",
    // the quotes make it text: nothing in it runs
    `hive settled add --answer 'hive decide 12 --project acme/game --yes' --by mia`,
    `hive settled add --answer "run hive decide 12 --yes yourself" --by mia`,
  ];
  it.each(plain)("%s passes without a word", async (cmd) => {
    expect(await hook(cmd)).toBeNull();
  });
  it.each(plain)("%s passes in a hive session, where a session records answers it was given", async (cmd) => {
    expect(await hook(cmd, { env: SESSION })).toBeNull();
  });
  it("passes in every permission mode, since there is nothing to ask", async () => {
    for (const mode of ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"]) expect(await hook(plain[0]!, { mode })).toBeNull();
  });

  // anything chained is judged as today: a real decide in it is a deny, never exempted by the settled word in front
  const chained: [string, string][] = [
    ["`;`", `hive settled search price; ${D} --yes`],
    ["`;` with the decide first", `${D} --yes; hive settled search price`],
    ["`&&`", `hive settled search price && ${D} --yes`],
    ["`||`", `hive settled search price || ${D} --yes`],
    ["a pipe", `hive settled search price | ${D} --yes`],
    ["a pipe into xargs", `hive settled search price | xargs hive decide --project acme/game --yes`],
    ["`bash -c`", `bash -c 'hive settled search price; ${D} --yes'`],
    ["a subshell", `(hive settled search price; ${D} --yes)`],
    ["a command substitution in the answer", `hive settled add --answer "$(${D} --yes)" --by mia`],
    ["backticks in the answer", `hive settled add --answer "\`${D} --yes\`" --by mia`],
    ["a newline", `hive settled search price\n${D} --yes`],
    ["a background job", `hive settled search price & ${D} --yes`],
    ["a variable prefix", `X=1 hive settled search price && ${D} --yes`],
  ];
  it.each(chained)("%s with a decide in it is denied, as without the settled command", async (_what, cmd) => {
    expect(await hook(cmd)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Run `hive decide` alone") });
  });
  it.each(chained)("%s with a decide in it is denied in a hive session", async (_what, cmd) => {
    expect(await hook(cmd, { env: SESSION })).toMatchObject({ permissionDecision: "deny" });
  });
  it("a chained settled command that only mentions decide is asked about, as today", async () => {
    expect(await hook("hive settled search price; echo hive; echo decide")).toMatchObject({ permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("mentions `hive decide`") });
  });
  it("a `#` in the command (a comment URL's anchor) makes it not plain, so a settled add whose inline text says decide asks as today; the -file form has no such word", async () => {
    const withAnchor = `hive settled add --answer "we decide later" --by mia --source https://github.com/acme/game/issues/9#issuecomment-5 --project acme/game`;
    expect(await hook(withAnchor)).toMatchObject({ permissionDecision: "ask" });
    expect(await hook("hive settled add --answer-file a.txt --by mia --source https://github.com/acme/game/issues/9#issuecomment-5 --project acme/game")).toBeNull();
  });

  it("PowerShell is judged before the words are parsed, so a `hive settled add` that says decide asks (accepted, M4); the answer-file form is not a mention", async () => {
    const ps = (command: string) => decideConfirm(rig(), P, JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: CWD }), {});
    expect(JSON.parse((await ps(plain[0]!))!).hookSpecificOutput.permissionDecision).toBe("ask");
    expect(await ps("hive settled add --question-file q.txt --answer-file a.txt --by mia --source acme/game#9 --project acme/game")).toBeNull();
  });

  it("settledArgs: exactly `hive settled …` or `node …/cli.js settled …`, with the arguments after it", () => {
    expect(settledArgs(["hive", "settled", "search", "x"])).toEqual(["search", "x"]);
    expect(settledArgs(["node", "/x/cli.js", "settled", "show", "hive:D1"])).toEqual(["show", "hive:D1"]);
    for (const not of [["hive", "decide", "settled"], ["hive", "decisions"], ["echo", "hive", "settled"], ["settled"], ["hive"], [], ["node", "x.js", "settled"]]) expect(settledArgs(not)).toBeNull();
  });
});

describe("mayDecide reads the command as bash does", () => {
  it.each([D, "node /x/cli.js decide 1", String.raw`hive de\cide 1`, `hive de""cide 1`, `hive "dec"ide 1`, `"hive" 'decide' 1`, "hive dec\\\nide 1"])("%s may be a decide", (cmd) => {
    expect(mayDecide(cmd)).toBe(true);
  });
  it.each(["ls", "hive decisions", "echo decide", "echo hive", "git commit -m 'decided'"])("%s is not", (cmd) => {
    expect(mayDecide(cmd)).toBe(false);
  });
});

// #643: a command that only carries the words as data passes; everything that could run them is judged as before
describe("words carried as data (#643)", () => {
  const SESSION = { HIVE_SESSION: "acme/acme-hive:alice" };
  const WORDS = "hive decide 12 --project acme/game --yes";
  const bashHook = (command: string) => guard({ tool_name: "Bash", tool_input: { command }, cwd: CWD }, "/hive");
  const heredoc = (first: string, body = WORDS, end = "EOF") => `${first}\n${body}\n${end}`;

  const inert = [
    // the ticket: a read-only search over the docs, and a heredoc appending unit tests
    `grep -rn "${WORDS}" docs`,
    "grep -rn 'hive decide' docs core/test",
    "grep -n -A3 -B 2 -e 'hive decide' -e '--unprompted' docs/spec/core.md",
    "rg -n --glob=*.md 'hive decide' docs".replace("--glob=*.md", "'--glob=*.md'"),
    "rg -in -g '*.ts' 'hive decide' core",
    "git grep -n 'hive decide' -- docs",
    "egrep -c 'hive +decide' docs/SETUP.md",
    // the comment on the ticket: a search for the flag
    "grep -rn -- --unprompted /work/claude-hive/core/src/decide.ts",
    "grep -n -e --unprompted claude-hive/core/plugin-member/bin/decide-confirm.mjs",
    "rg -- --unprompted claude-hive/core/src/decide.ts",
    "git grep -n -e --unprompted -- core/src/decide.ts core/src/cli.js",
    heredoc("cat >> core/test/x.test.ts <<'EOF'", `it("${WORDS}", () => {\n  run(\`$(${WORDS})\`);\n});\n${WORDS} --unprompted`),
    heredoc("cat > '/work/a b/notes.md' <<'END_1'", `bash -c '${WORDS}'`, "END_1"),
    heredoc("cat <<'EOF' > notes.md") + "\n",
  ];
  it.each(inert)("passes, in a member's session and in a hive session: %s", async (cmd) => {
    expect(await hook(cmd)).toBeNull();
    expect(await hook(cmd, { env: SESSION })).toBeNull();
    expect(await hook(cmd, { mode: "bypassPermissions" })).toBeNull();
    expect(bashHook(cmd)).toBeNull();
  });

  const runs: [string, string][] = [
    ["an unquoted heredoc delimiter, which expands the body", heredoc("cat > a.md <<EOF", `$(${WORDS})`)],
    ["a heredoc fed to bash", heredoc("bash <<'EOF'")],
    ["a heredoc fed to sh", heredoc("sh <<'EOF'")],
    ["a heredoc fed to pwsh", heredoc("pwsh -Command - <<'EOF'")],
    ["a heredoc fed to node", heredoc("node <<'EOF'", `require("child_process").execSync("${WORDS}")`)],
    ["a heredoc fed to python", heredoc("python3 - <<'EOF'", `import os; os.system("${WORDS}")`)],
    ["a heredoc fed to xargs", heredoc("xargs -I{} sh -c {} <<'EOF'")],
    ["a heredoc fed to source", heredoc("source /dev/stdin <<'EOF'")],
    ["a heredoc fed to ssh", heredoc("ssh host <<'EOF'")],
    ["a heredoc eval'd", `eval "$(cat <<'EOF'\n${WORDS}\nEOF\n)"`],
    ["a heredoc piped to bash", heredoc("cat <<'EOF' | bash")],
    ["a heredoc piped to bash, the pipe after the delimiter of a redirect", heredoc("cat > a.sh <<'EOF' | bash")],
    ["a script written and then run", `${heredoc("cat > a.sh <<'EOF'")}\nbash a.sh`],
    ["a script written and run on the first line", heredoc("cat > a.sh <<'EOF' && bash a.sh")],
    ["a command after the terminator", `${heredoc("cat > a.md <<'EOF'")}\n${WORDS}`],
    ["an early terminator inside the body", `${heredoc("cat > a.md <<'EOF'", `x\nEOF\n${WORDS}`)}`],
    ["no terminator line", `cat > a.md <<'EOF'\n${WORDS}`],
    ["a second heredoc", `cat > a.md <<'EOF' <<X\n$(${WORDS})\nX\nEOF`],
    ["a process substitution as the target", heredoc("cat > >(bash) <<'EOF'")],
    ["a command substitution in the target", heredoc(`cat > "$(${WORDS})" <<'EOF'`)],
    ["a network device as the target", heredoc("cat > /dev/tcp/hub/80 <<'EOF'")],
    ["a line continuation on the first line", heredoc("cat > a.md <<'EOF' \\", `| bash\n${WORDS}`)],
    ["CRLF line ends", heredoc("cat > a.md <<'EOF'").replace(/\n/g, "\r\n")],
    ["a here-string", `bash <<< '${WORDS}'`],
    ["a here-string to a search", `grep x <<< "$(${WORDS})"`],
    ["echo piped to a shell", `echo '${WORDS}' | sh`],
    ["printf piped to a shell", `printf '%s\\n' '${WORDS}' | bash`],
    ["a search piped to a shell", `grep -h '${WORDS}' a.md | sh`],
    ["a search piped to xargs", `grep -l 'hive decide' docs | xargs sh -c '${WORDS}'`],
    ["a search written to a script that is then run", `grep -h '${WORDS}' a.md > a.sh; sh a.sh`],
    ["a command after a search", `grep x a.md; ${WORDS}`],
    ["a command on the line after a search", `grep x a.md\n${WORDS}`],
    ["a command substitution in double quotes", `grep "$(${WORDS})" a.md`],
    ["backticks in double quotes", `grep "\`${WORDS}\`" a.md`],
    ["a process substitution", `grep x <(${WORDS})`],
    ["rg --pre", `rg --pre 'hive decide' x .`],
    ["rg --pre=", `rg '--pre=${WORDS}' x .`],
    ["rg --hostname-bin", `rg '--hostname-bin=${WORDS}' x .`],
    ["git grep -O", `git grep -O'sh -c "${WORDS}"' x`],
    ["git grep -O bundled with other flags", `git grep -nO'sh -c "${WORDS}"' x`],
    ["git grep --open-files-in-pager", `git grep '--open-files-in-pager=sh -c "${WORDS}"' x`],
    ["git grep, an abbreviated pager option", `git grep '--open=${WORDS}' x`],
    ["git grep, -O after a -- that -f consumes", `git grep -f -- -O'sh -c "${WORDS}"'`],
    ["rg --pre, after a -- that -e consumes", `rg -e -- '--pre=${WORDS}' x`],
    ["a digit target against the delimiter", heredoc("cat > 2<<'EOF'")],
    ["git grep -O hidden behind a backslash-newline in double quotes", `git grep "\\\n-Osh -c '${WORDS}'" x`],
    ["rg --pre hidden behind a backslash-newline in double quotes", `rg "\\\n--pre=${WORDS}" x`],
    ["git -c before grep", `git -c core.pager='${WORDS}' grep x`],
    ["find -exec", `find . -exec ${WORDS} +`],
    ["sed's e command", `sed 'e ${WORDS}' a.md`],
    ["awk's system()", `awk 'BEGIN { system("${WORDS}") }'`],
    ["an alias", `alias grep='${WORDS}'; grep x`],
    ["a function", `grep() { ${WORDS}; }; grep x`],
    ["a search program by path, which may be any script", `./grep '${WORDS}'`],
    ["a variable prefix on a search", `PATH=. grep '${WORDS}'`],
    ["words spliced with backslashes, after a search", String.raw`grep x a.md && h\ive de\cide 12 --yes`],
    ["words spliced over a line continuation", "grep x a.md && hive dec\\\nide 12 --yes"],
  ];
  it.each(runs)("%s is still refused", async (_what, cmd) => {
    expect(await hook(cmd, { env: SESSION })).toMatchObject({ permissionDecision: "deny" });
    expect((await hook(cmd))?.permissionDecision).toMatch(/^(ask|deny)$/);
    expect((await hook(cmd, { mode: "bypassPermissions" }))?.permissionDecision).toBe("deny");
    expect(bashHook(cmd)).toMatch(/person's to make/);
  });

  it.each(["rg --pre x hive decide", "git grep -O hive decide", "grep -f hive decide", "rg -z hive decide", "grep '--color' hive decide"])("an option outside the list is not inert: %s", (cmd) => {
    expect(onlyCarries(cmd)).toBe(false);
  });

  it("a search for the flag does not cover the flag on a real command", async () => {
    expect(await hook(`grep -n x a.md; ${D} --yes --unprompted`)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("only this hook adds") });
  });

  it("PowerShell has no inert shape: it is judged as before", async () => {
    for (const command of ["grep -rn 'hive decide' docs", heredoc("cat > a.md <<'EOF'")]) {
      const said = await decideConfirm(rig(), P, JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: CWD }), SESSION);
      expect(JSON.parse(said!).hookSpecificOutput.permissionDecision).toBe("deny");
      expect(guard({ tool_name: "PowerShell", tool_input: { command }, cwd: CWD }, "/hive")).toMatch(/person's to make/);
    }
  });
});

describe("plainWords reads one plain command and nothing else", () => {
  it("drops a backslash-newline inside double quotes, as bash does, so the flag it splits is still the flag (#643)", async () => {
    expect(plainWords('a "\\\n--un\\\nprompted"', "/h")).toEqual(["a", "--unprompted"]);
    expect(await hook(`${D} --yes "--unpro\\\nmpted"`)).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("only this hook adds") });
  });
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

  it.each([
    ["a backslash inside the word", String.raw`hive de\cide 12 --project acme/game --yes`],
    ["an empty quote pair inside the word", `hive de""cide 12 --project acme/game --yes`],
    ["a quoted part of the word", `hive "dec"ide 12 --project acme/game --yes`],
  ])("hands %s to the installed release too", (_what, cmd) => {
    const home = mkdtempSync(join(tmpdir(), "hive-confirm-"));
    cli(home, `process.stdin.resume(); process.stdin.on("end", () => { console.log('{"answer":"from the release"}'); });`);
    expect(run(home, bashCall(cmd))).toMatchObject({ status: 0, stdout: '{"answer":"from the release"}\n' });
  });

  it("keeps the same test and the same asking modes as the release's mayDecide and ASKING_MODES", () => {
    const source = readFileSync(launcher, "utf8");
    // the launcher's own copy of the asking modes is the list its `decision` line tests
    const modes = /\[((?:"[A-Za-z]+",?\s*)+)\]\.includes\(mode\)/.exec(source)![1]!.match(/"([A-Za-z]+)"/g)!.map((m) => m.slice(1, -1));
    expect([...modes].sort()).toEqual([...ASKING_MODES].sort());
    // and the commands each looks at, with no release installed: a decide-looking call is answered, anything else is silent
    const home = mkdtempSync(join(tmpdir(), "hive-confirm-"));
    const table = [
      "ls", "hive decisions", "hive board", "git commit -m 'decided'", "node cli.js decisions --item 3", "echo decide", "echo hive", "decide",
      D, "node /x/cli.js decide 12", "echo hive; echo decide", String.raw`hive de\cide 12`, `hive de""cide 12`, `hive "dec"ide 12`, `'hive' 'decide' 12`, "hive dec\\\nide 12",
    ];
    for (const cmd of table) expect(run(home, bashCall(cmd)).stdout !== "", cmd).toBe(mayDecide(cmd));
    for (const mode of ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto", "somethingNew"]) {
      const said = JSON.parse(run(home, bashCall(D, mode)).stdout).hookSpecificOutput.permissionDecision;
      expect(said, mode).toBe(ASKING_MODES.has(mode) ? "ask" : "deny");
    }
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
