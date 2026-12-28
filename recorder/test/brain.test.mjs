// Answering on this computer (#635): claude, gh and git are faked. Every name, ticket and sentence is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SAY, TooSlow, claudeArgs, gameText, makeBrain, spoken } from "../src/brain.mjs";
import { committedCopies, copyCode, makeProjectFacts, publicRepos, tarCommand } from "../src/knowledge.mjs";
import { gameReader, withFallback } from "../src/local.mjs";
import { readTickets, wantsTicket } from "../src/tickets.mjs";

const REPOS = [{ dir: "/code/lantern", checkout: "/work/lantern", ref: "abc", repo: "inv/lantern", name: "lantern" }];
const tick = () => new Promise((r) => setTimeout(r, 5));
const Q = { speaker: "Ann", question: "how many doors?", lines: [{ speaker: "Bob", text: "The door sticks." }] };

function setup({ timeoutMs, game = async () => null, view, file } = {}) {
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
  const brain = makeBrain({ repos: REPOS, dir: "/tmp/answers", facts: { summary: () => "2 open tickets" }, game, view, file, spawn, env, timeoutMs });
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

test("a hub that cannot answer does not turn off a computer that can", async () => {
  const brain = { ask: async () => { throw new Error("overloaded"); } };
  const hub = { ask: async () => { throw Object.assign(new Error("not found"), { status: 404 }); } };
  await assert.rejects(withFallback({ brain, hub, callId: "c" })(Q), (e) => e.status === undefined);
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
  assert.equal(spoken("17. That is what you have."), "17. That is what you have.");
  assert.equal(spoken("1. The hall\n2. The attic"), "The hall The attic");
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

test("anyone's question gets the pictures, and the words say which is which; when the game cannot be seen they say so, and why", async () => {
  const shot = (ago, data) => ({ at: Date.now() - ago, jpeg: Buffer.from(data), what: "the game's own window" });
  let view = { who: "Ann", shots: [shot(4_000, "one"), shot(0, "two")], problem: null };
  const s = setup({ view: async () => view });
  void s.brain.ask({ ...Q, speaker: "Bob" }, { userId: "2", startAt: 0 }).catch(() => {});
  await tick();
  const content = JSON.parse(s.children[0].written[0]).message.content;
  assert.deepEqual(content.map((c) => c.type), ["image", "image", "text"]);
  assert.equal(Buffer.from(content[0].source.data, "base64").toString(), "one");
  assert.match(content[2].text, /computer of Ann.*picture 1: the game's own window, 4 s ago; picture 2: the game's own window, 0 s ago/);
  assert.doesNotMatch(content[2].text, /CANNOT see/);
  for (const [v, want] of [[{ who: "Ann", shots: [], problem: "the screen is locked" }, /CANNOT see the game right now, on the computer of Ann.*: the screen is locked/], [null, /CANNOT see the game: watching it is turned off/]]) {
    view = v;
    void s.brain.ask(Q, { userId: "1", startAt: 0 }).catch(() => {});
    await tick();
    assert.match(JSON.parse(s.children.at(-1).written[0]).message.content, want);
  }
  s.brain.close();
});

const TICKET = 'Sure.\nTICKET: {"project": "Lantern", "title": "The door sticks", "body": "It does not open."}';

test("spoken words that ask for a ticket, and only those, file one; the bot says the number the hub gave", async () => {
  const filed = [];
  const s = setup({ file: async (t) => (filed.push(t), { repo: "inv/lantern", issue: 12 }) });
  const ask = async (question, answer, userId = "1") => {
    const got = s.brain.ask({ ...Q, question }, { userId, startAt: 0 });
    await tick();
    const child = s.children.at(-1);
    child.answer(answer);
    return { ...(await got), prompt: JSON.parse(child.written[0]).message.content };
  };
  const yes = await ask("file a ticket that the door sticks", TICKET);
  assert.equal(yes.say, "Filed in lantern, number 12: The door sticks.");
  assert.match(yes.prompt, /TICKET: /);
  assert.deepEqual(filed, [{ repo: "inv/lantern", title: "The door sticks", body: "It does not open." }]);
  // nobody asked: whatever the model was talked into, nothing is filed
  const no = await ask("how many doors are there?", TICKET);
  assert.equal(no.say, "Sure.");
  assert.doesNotMatch(no.prompt, /TICKET: /);
  assert.equal(filed.length, 1);
  // it asked back, so the next words may be the answer; once
  assert.equal((await ask("make a bug ticket for that", "Which project is that for?")).say, "Which project is that for?");
  const there = await ask("the lantern one", TICKET);
  assert.match(there.say, /^Filed/);
  assert.equal(there.note, there.say);
  assert.match(there.prompt, /Filed on this call already[\s\S]*lantern#12: The door sticks/);
  // somebody else's next words are not the answer to what Ann was asked
  await ask("file a ticket", "For which project?");
  assert.equal((await ask("nice game", TICKET, "2")).say, "Sure.");
  assert.equal((await ask("thanks", TICKET)).say, "Sure.");
  assert.equal(filed.length, 2);
  // an open ticket covers it: nothing is filed, and what is said next is not taken for a ticket
  assert.match((await ask("file a ticket for the door", "Ticket 9 covers that already.")).say, /covers/);
  assert.equal((await ask("okay", TICKET)).say, "Sure.");
  assert.match((await ask("file a ticket for the door", "TICKET: {oops")).say, /nothing is filed/);
  assert.equal(filed.length, 2);
  const two = await ask("file two tickets", `${TICKET}\nTICKET: {"project": "lantern", "title": "The lamp is dim"}`);
  assert.equal(two.say, "Filed 1: lantern number 12.");
  assert.equal(two.note, "Filed in lantern, number 12: The door sticks. Filed in lantern, number 12: The lamp is dim.");
  // asked back, and then told not to
  await ask("file a ticket", "For which project?");
  assert.equal((await ask("no, don't file a ticket", TICKET)).say, "Sure.");
  assert.equal(filed.length, 4);
  s.brain.close();
});

test("a ticket the hub refused is said to be not filed; one it did not answer about is not claimed either way", async () => {
  for (const [error, want] of [[Object.assign(new Error("no"), { status: 429 }), /^I could not file/], [Object.assign(new Error("no"), { status: 502 }), /^I could not tell whether/], [new Error("timed out"), /^I could not tell whether/]]) {
    const s = setup({ file: async () => { throw error; } });
    const got = s.brain.ask({ ...Q, question: "file a ticket about the door" }, { userId: "1", startAt: 0 });
    await tick();
    s.children[0].answer(TICKET);
    const { say, note } = await got;
    assert.match(say, want);
    assert.equal(note, say); // in the transcript even when it is not spoken
    s.brain.close();
  }
});

test("when one of several could not be filed, that is said first; an existing one is said to be that", async () => {
  const file = async (t) => {
    if (t.title === "b") throw Object.assign(new Error("limit"), { status: 429 });
    return { repo: "inv/lantern", issue: 7, ...(t.title === "c" ? { existing: true } : {}) };
  };
  const s = setup({ file });
  const got = s.brain.ask({ ...Q, question: "file three tickets" }, { userId: "1", startAt: 0 });
  await tick();
  s.children[0].answer(["a", "b", "c"].map((title) => `TICKET: {"project": "lantern", "title": "${title}"}`).join("\n"));
  const { say, note } = await got;
  assert.equal(say, "1 of 3 did not go through; the call notes say which. Filed 1: lantern number 7. Filed before: lantern number 7.");
  assert.match(note, /^I could not file this in lantern: b\..*Filed in lantern, number 7: a\. That was filed on this call already, in lantern, number 7: c\.$/);
  s.brain.close();
});

test("which words ask for a ticket", () => {
  for (const q of ["file a ticket that the music is loud", "can you make me a new bug ticket", "open an issue for this", "log a bug", "ticket that", "create a high priority ticket", "yes, file one", "put in a ticket", "file something about the shop", "file a feature request for doors", "report this bug", "log this bug", "turn that into a ticket", "file two tickets", "the doors don't open, file a ticket", "the doors don't open file a ticket", "don't forget to file a ticket", "file a ticket that the lamps don't turn on", "I don't know why, file a ticket", "for this create a ticket", "after that make a ticket", "about that file a ticket", "Did you see that? File a ticket.", "Did that just happen? Log a bug.", "I did the tutorial, file a ticket about it."]) assert.ok(wantsTicket(q), q);
  for (const q of ["how many open tickets are there", "what does ticket twelve say", "which file has the shop code", "what is the most important issue", "open the shop", "do not file a ticket for this", "don't make that a ticket", "please don't file that", "don't file the ticket", "do not file these bugs", "did you file the ticket?", "don't file my issue yet", "don't file two tickets", "no need to file the ticket", "don't bother to file a ticket", "don't go and file a ticket", "why is this file that big", "don't open an issue for it", "which file has the shop bug", "is the turn timer bug fixed", "is the add button bug fixed", "what does the file that loads the shop do", "which file this is in", "did anyone file a bug for the door"]) assert.ok(!wantsTicket(q), q);
  assert.deepEqual(readTickets("Two doors.", REPOS), { say: "Two doors.", tickets: [], broken: 0 });
  for (const mark of ["Okay. TICKET: ", "- TICKET: ", "**TICKET:** ", "\n  TICKET: "]) assert.equal(readTickets(`${mark}{"project": "lantern", "title": "x"}`, REPOS).tickets.length, 1, mark);
  assert.equal(readTickets('TICKET: {"project": "other", "title": "x"}', REPOS).broken, 1);
});

test("a question cancelled while the game state is read is never sent, to claude or to the hub", async () => {
  let release;
  const s = setup({ game: () => new Promise((r) => (release = r)) });
  const hubAsked = [];
  const ask = withFallback({ brain: s.brain, hub: { ask: async (b) => void hubAsked.push(b) }, callId: "c" });
  const abort = new AbortController();
  const got = assert.rejects(ask(Q, { userId: "1", startAt: 0, signal: abort.signal }), /opted out/);
  await tick();
  abort.abort(new Error("opted out"));
  release(null);
  await got;
  assert.deepEqual(s.children[0].written, []);
  assert.equal(s.children[0].killed, true);
  assert.deepEqual(hubAsked, []);
  // and one cancelled while claude is thinking ends it at once
  const later = new AbortController();
  const second = assert.rejects(ask(Q, { userId: "1", startAt: 0, signal: later.signal }), /stopped/);
  await tick();
  release(null);
  await tick();
  assert.equal(s.children[1].written.length, 1);
  later.abort(new Error("stopped"));
  await second;
  assert.equal(s.children[1].killed, true);
  assert.deepEqual(hubAsked, []);
  s.brain.close();
});

test("a failed read keeps the tickets that were read before, and does not call the totals incomplete", async () => {
  let down = false;
  const run = async (bin) => {
    if (bin === "git") return "abc open the door";
    if (down) throw new Error("rate limit");
    return JSON.stringify([{ number: 1, title: "Door", body: "", labels: [{ name: "high" }], assignees: [] }]);
  };
  const facts = makeProjectFacts({ repos: REPOS, dir: "/t", run, writeFile: async () => {} });
  await facts.refresh();
  down = true;
  await facts.refresh();
  assert.match(facts.summary(), /^1 open tickets: 0 critical, 1 high/);
  assert.doesNotMatch(facts.summary(), /incomplete/);
});

test("the bot gets what is on GitHub's main and nothing else of a checkout", async () => {
  const work = await mkdtemp(join(tmpdir(), "hive-copy-test-"));
  try {
    const run = (bin, args) => new Promise((ok, no) => execFile(bin, args, (e, out) => (e ? no(e) : ok(out))));
    const origin = join(work, "origin");
    const checkout = join(work, "checkout");
    const git = (dir, ...a) => run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a]);
    await run("git", ["init", "-q", "-b", "main", origin]);
    await writeFile(join(origin, "door.gd"), "open");
    await git(origin, "add", ".");
    await git(origin, "commit", "-q", "-m", "door");
    await run("git", ["clone", "-q", origin, checkout]);
    await writeFile(join(checkout, "passwords.cfg"), "never committed");
    await writeFile(join(checkout, "unpushed.gd"), "x");
    await git(checkout, "add", "unpushed.gd");
    await git(checkout, "commit", "-q", "-m", "not pushed");
    await writeFile(join(checkout, "door.gd"), "changed, not pushed");
    const logs = [];
    const [copy, ...others] = await committedCopies({ repos: [{ dir: checkout, repo: "inv/lantern", name: "lantern" }, { dir: join(work, "gone"), repo: "inv/gone", name: "gone" }], dir: work, log: (m) => logs.push(m) });
    assert.equal(others.length, 0);
    assert.match(logs.join(), /code of gone/);
    assert.deepEqual(await readdir(copy.dir), ["door.gd"]);
    assert.equal(await readFile(join(copy.dir, "door.gd"), "utf8"), "open");
    assert.equal(copy.checkout, checkout);
    // merged during the call: the next read has it, and what was deleted is gone
    await git(origin, "mv", "door.gd", "gate.gd");
    await git(origin, "commit", "-q", "-m", "door is a gate");
    await git(checkout, "fetch", "-q");
    const files = {};
    const facts = makeProjectFacts({ repos: [copy], dir: "/t", recopy: copyCode, run: (bin, a) => (bin === "gh" ? Promise.resolve("[]") : run(bin, a)), writeFile: async (p, s) => void (files[p] = s) });
    await facts.refresh();
    assert.deepEqual(await readdir(copy.dir), ["gate.gd"]);
    assert.match(files["/t/commits.md"], /door is a gate/);
    assert.doesNotMatch(files["/t/commits.md"], /not pushed/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("on Windows the system's tar opens the copy, not one that takes C: for another computer", () => {
  assert.match(tarCommand("win32", { SystemRoot: "D:\\Win" }), /^D:.*System32.*tar\.exe$/);
  assert.match(tarCommand("win32", {}), /Windows.*System32.*tar\.exe$/);
  assert.equal(tarCommand("linux"), "tar");
});
