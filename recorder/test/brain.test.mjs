// Answering on this computer (#635): claude, gh and git are faked. Every name, ticket and sentence is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { MAX_SAY, TooSlow, claudeArgs, gameText, makeBrain, spoken } from "../src/brain.mjs";
import { makeProjectFacts, publicRepos } from "../src/knowledge.mjs";
import { gameReader, withFallback } from "../src/local.mjs";

const REPOS = [{ dir: "/code/lantern", repo: "inv/lantern", name: "lantern" }];
const tick = () => new Promise((r) => setTimeout(r, 5));
const Q = { speaker: "Ann", question: "how many doors?", lines: [{ speaker: "Bob", text: "The door sticks." }] };

function setup({ timeoutMs, game = async () => null, view } = {}) {
  const children = [];
  const spawn = (bin, args, opts) => {
    const c = Object.assign(new EventEmitter(), { bin, args, opts, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), written: [], killed: false });
    c.stdin.write = (s) => c.written.push(s);
    c.kill = () => (c.killed = true);
    c.line = (o) => c.stdout.emit("data", `${JSON.stringify(o)}\n`);
    c.answer = (result) => c.line({ type: "result", subtype: "success", is_error: false, result });
    children.push(c);
    return c;
  };
  const env = { PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_SESSION: "x", CLAUDE_CONFIG_DIR: "/acct" };
  const brain = makeBrain({ repos: REPOS, dir: "/tmp/answers", facts: { summary: () => "2 open tickets" }, game, view, spawn, env, timeoutMs });
  return { brain, children };
}

test("claude is started before the question, answers one, and a fresh one waits for the next", async () => {
  const s = setup({ game: async () => ({ players: [{ player: "Cy", game: "lantern", kind: "boss", ago: 2_000, state: { gold: 7 } }], recent: [] }) });
  s.brain.warm();
  assert.equal(s.children.length, 1);
  const got = s.brain.ask(Q);
  await tick();
  const sent = JSON.parse(s.children[0].written[0]).message.content;
  for (const part of ["Ann asks: how many doors?", "Bob: The door sticks.", "2 open tickets", 'Cy in lantern, 2 s ago, boss: {"gold":7}']) assert.ok(sent.includes(part), part);
  s.children[0].answer("There are **two** doors.");
  assert.deepEqual(await got, { say: "There are two doors." });
  assert.equal(s.children[0].killed, true);
  assert.equal(s.children.length, 2);
  // the second process was never told what the first was asked
  assert.deepEqual(s.children[1].written, []);
  s.brain.close();
  assert.equal(s.children[1].killed, true);
});

test("it can only read, loads no settings or servers, keeps no session, and no variable of an outer session reaches it", () => {
  const s = setup();
  s.brain.warm();
  const { args, opts } = s.children[0];
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("--tools"), "Read,Grep,Glob");
  assert.equal(after("--permission-mode"), "default");
  assert.equal(after("--setting-sources"), "");
  assert.equal(after("--add-dir"), "/code/lantern");
  for (const flag of ["--strict-mcp-config", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
  assert.ok(!claudeArgs(REPOS).some((a) => /dangerous|bypass/i.test(a)));
  assert.equal(opts.cwd, "/tmp/answers");
  assert.deepEqual(opts.env, { PATH: "/bin", CLAUDE_CONFIG_DIR: "/acct" });
});

test("no answer in time is TooSlow; one that died is replaced, and an error result rejects", async () => {
  const slow = setup({ timeoutMs: 10 });
  await assert.rejects(slow.brain.ask(Q), TooSlow);
  assert.equal(slow.children[0].killed, true);

  const s = setup();
  s.brain.warm();
  s.children[0].emit("close", 1);
  const got = s.brain.ask(Q);
  await tick();
  assert.equal(s.children.length, 2);
  s.children[1].line({ type: "result", subtype: "error_max_turns", is_error: true });
  await assert.rejects(got, /could not answer/);
});

test("the hub is asked when claude failed, and the log says what the answer lacks; not when it was slow", async () => {
  const logs = [];
  const asked = [];
  const hub = { ask: async (b) => (asked.push(b), { say: "Two." }) };
  const make = (error) => withFallback({ brain: { ask: async () => { throw error; } }, hub, callId: "call-1", log: (m) => logs.push(m) });
  assert.deepEqual(await make(new Error("spawn claude ENOENT"))(Q), { say: "Two." });
  assert.equal(asked[0].id, "call-1");
  assert.match(logs[0], /WITHOUT the games' code.*ENOENT/);
  await assert.rejects(make(new TooSlow("late"))(Q), TooSlow);
  assert.equal(asked.length, 1);
});

test("a hub without the live state is said once, and questions go on without it", async () => {
  const logs = [];
  const read = gameReader({ hub: { gameNow: async () => { throw Object.assign(new Error("no"), { status: 404 }); } }, callId: "c", log: (m) => logs.push(m) });
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(logs.length, 1);
  assert.match(gameText(null), /could not be read/);
  assert.match(gameText({ players: [], recent: [] }), /Nobody has joined/);
});

test("an answer is plain words, cut at a sentence end", () => {
  assert.equal(spoken("# Doors\n- **Two** `doors`, see [the map](https://x.y/z) [[volm 1]]"), "Doors Two doors, see the map volm 1");
  const long = spoken("This sentence is about a door. ".repeat(40));
  assert.ok(long.length <= MAX_SAY && long.endsWith("door."));
});

test("only repos GitHub reports as public are used, once each; one that cannot be checked is left out and logged", async () => {
  const remotes = { "/a": "https://github.com/old/lantern.git", "/b": "git@github.com:inv/lantern.git", "/c": "https://github.com/inv/books", "/d": "https://github.com/inv/gone" };
  const run = async (bin, args) => {
    if (bin === "git") return `${remotes[args[1]]}\n`;
    if (args[2] === "inv/gone") throw new Error("not found");
    return JSON.stringify(args[2] === "inv/books" ? { nameWithOwner: "inv/books", visibility: "PRIVATE" } : { nameWithOwner: "inv/lantern", visibility: "PUBLIC" });
  };
  const logs = [];
  const repos = await publicRepos({ dirs: ["/a", "/b", "/c", "/d"], run, log: (m) => logs.push(m) });
  assert.deepEqual(repos, [{ dir: "/a", repo: "inv/lantern", name: "lantern" }]);
  assert.equal(logs.length, 2);
});

test("tickets: totals and titles go with the question, texts to a file; untriaged ones and epics are left out", async () => {
  const files = {};
  const issue = (number, labels) => ({ number, title: `Door ${number}`, body: `body ${number}`, labels: labels.map((name) => ({ name })), assignees: [] });
  const run = async (bin) => (bin === "git" ? "abc 2026-01-01 Ann: open the door" : JSON.stringify([issue(1, ["low"]), issue(2, ["high"]), issue(3, ["needs-triage"]), issue(4, ["epic", "high"]), issue(5, [])]));
  const facts = makeProjectFacts({ repos: REPOS, dir: "/t", run, writeFile: async (p, s) => void (files[p] = s) });
  assert.match(facts.summary(), /not available/);
  await facts.refresh();
  const text = facts.summary();
  assert.match(text, /^3 open tickets: 0 critical, 1 high, 0 medium, 1 low, 1 with no priority\./);
  assert.ok(text.indexOf("lantern#2") < text.indexOf("lantern#5") && text.indexOf("lantern#5") < text.indexOf("lantern#1"));
  assert.match(files["/t/tickets.md"], /body 2/);
  assert.doesNotMatch(files["/t/tickets.md"], /body 3|body 4/);
  assert.match(files["/t/commits.md"], /# lantern\nabc/);
});

test("pictures of the asker's game go with the question, and the words say which is which; without any it says so", async () => {
  const s = setup({ view: async (from) => (from.userId === "1" ? [{ at: Date.now() - 4_000, jpeg: Buffer.from("one") }, { at: Date.now(), jpeg: Buffer.from("two") }] : null) });
  void s.brain.ask(Q, { userId: "1", startAt: 0 }).catch(() => {});
  await tick();
  const content = JSON.parse(s.children[0].written[0]).message.content;
  assert.deepEqual(content.map((c) => c.type), ["image", "image", "text"]);
  assert.equal(Buffer.from(content[0].source.data, "base64").toString(), "one");
  assert.match(content[2].text, /picture 1 is from 4 s ago, picture 2 is from 0 s ago/);
  void s.brain.ask(Q, { userId: "2", startAt: 0 }).catch(() => {});
  await tick();
  assert.match(JSON.parse(s.children[1].written[0]).message.content, /You cannot see Ann's screen/);
  s.brain.close();
});
