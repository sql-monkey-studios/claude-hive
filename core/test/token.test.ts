// The long-lived Claude sign-in (#426): stored per OS without the token in any argv, file or log outside the store,
// made by `hive token` from `claude setup-token`'s output, read by A07 and used by usage. Every token here is a fake.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runChecks } from "../src/checks/rules.js";
import type { CheckResult } from "../src/checks/types.js";
import { gatherFacts } from "../src/checks/gather.js";
import { loadMachine } from "../src/config/load.js";
import { out, slash, type FakeIo } from "../src/io/fake.js";
import { forgetToken, getToken, KEYCHAIN_SERVICE, putToken, tokenMeta, TOKEN_LIFETIME_MS, TOKEN_RE } from "../src/io/tokenstore.js";
import { err, ok } from "../src/result.js";
import { MESSAGES_URL, refreshUsage, signInEnds, USAGE_URL } from "../src/usage.js";
import { saysYes, scrub, SetupOutput, setupToken, sessionTokenEnv, tokenCommandRun, tokenLogin } from "../src/token.js";
import { chatDenied } from "../src/ask.js";
import { P, claudeCreds, usageBody, world } from "./helpers.js";

const byId = (rs: CheckResult[], id: string) => rs.filter((r) => r.id === id);
const TOKEN = `sk-ant-oat01-${"a1B2c3D4e5-_".repeat(8)}`;
const ALICE = { login: "alice", claudeConfigDir: "~/.claude-alice", hives: [] as string[] };
const target = { node: "/node", cli: "/cli.js", logFile: "/l", path: "" };

/** nothing a test wrote anywhere (files, argv, logs) may hold the token, except the stores a test names */
const leaks = (io: FakeIo, allowed: string[] = []) => [
  ...[...io.files].filter(([f, v]) => v.includes(TOKEN) && !allowed.map(slash).includes(f)).map(([f]) => `file ${f}`),
  ...io.calls.filter((c) => c.includes(TOKEN)).map((c) => `argv ${c}`),
];

describe("token store", () => {
  it("macOS: the keychain item is written through `security -i` on stdin, never in argv, and read back to prove it", async () => {
    const io = world();
    let stored = "";
    io.on("security -i", (_a, o) => ((stored = /-w "([^"]+)"/.exec(o.input ?? "")?.[1] ?? ""), out("")));
    io.on("security find-generic-password", () => out(stored ? stored + "\n" : "", stored ? 0 : 44));
    const m = await putToken(io, P, "Alice", TOKEN);
    expect(m).toEqual(ok({ version: 1, fetchedAt: io.now(), issuedAt: io.now(), endsAt: io.now() + TOKEN_LIFETIME_MS }));
    expect(io.inputs.join("\n")).toContain(`add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "alice"`);
    expect(leaks(io)).toEqual([]);
    expect(await getToken(io, P, "alice")).toEqual(ok(TOKEN));
    expect(io.calls.find((c) => c.startsWith("security find-generic-password"))).toContain(`-s ${KEYCHAIN_SERVICE} -a alice -w`);
    // forgetting removes the item and the record
    io.on("security delete-generic-password", out(""));
    expect(await forgetToken(io, P, "alice")).toEqual(ok(undefined));
    expect(tokenMeta(io, P, "alice")).toEqual(ok(null));
  });

  it("macOS: a locked or refusing keychain is an error that names no token; nothing is recorded when the write cannot be read back", async () => {
    const io = world();
    io.on("security -i", out("", 1));
    const r = await putToken(io, P, "alice", TOKEN);
    expect(r.ok).toBe(false);
    expect(tokenMeta(io, P, "alice")).toEqual(ok(null));
    io.on("security -i", out(""));
    io.on("security find-generic-password", out("", 44));
    expect((await putToken(io, P, "alice", TOKEN)).ok).toBe(false);
    expect(tokenMeta(io, P, "alice")).toEqual(ok(null));
    // recorded but the keychain now refuses (locked): an error, not "no token"
    io.writeFile(P.tokenMeta("alice"), JSON.stringify({ version: 1, issuedAt: 1, endsAt: 2 }));
    io.on("security find-generic-password", out("", 36));
    const g = await getToken(io, P, "alice");
    expect(g.ok).toBe(false);
    expect(JSON.stringify(g)).not.toContain(TOKEN);
  });

  it("Linux: a 0600 file under ~/.claude-hive/secrets, the only file that holds the token", async () => {
    const io = world();
    io.platform = "linux";
    expect(await putToken(io, P, "Alice", TOKEN)).toMatchObject({ ok: true });
    expect([...io.secrets].map(slash)).toEqual([slash(`${P.secrets}/alice.token`)]);
    expect(leaks(io, [`${P.secrets}/alice.token`])).toEqual([]);
    expect(await getToken(io, P, "alice")).toEqual(ok(TOKEN));
    await forgetToken(io, P, "alice");
    expect(io.exists(`${P.secrets}/alice.token`)).toBe(false);
    expect(await getToken(io, P, "alice")).toEqual(ok(null));
  });

  it("Windows: DPAPI through a fixed encoded script, the token on stdin only, ciphertext in the file", async () => {
    const io = world();
    io.platform = "win32";
    io.on("powershell", (a, o) => (o.input?.includes(TOKEN) ? out("CIPHERTEXT\n") : out(TOKEN + "\r\n")));
    expect(await putToken(io, P, "alice", TOKEN)).toMatchObject({ ok: true });
    expect(io.files.get(`${P.secrets}/alice.dpapi`)).toBe("CIPHERTEXT\n");
    expect(io.inputs).toContain(TOKEN + "\n");
    expect(io.calls.every((c) => c.includes("-EncodedCommand"))).toBe(true);
    expect(leaks(io)).toEqual([]);
    io.on("powershell", (_a, o) => (o.input?.startsWith("CIPHERTEXT") ? out(TOKEN + "\r\n") : out("")));
    expect(await getToken(io, P, "alice")).toEqual(ok(TOKEN));
  });

  it("refuses a login that is not a login, a value that is not a token, and a damaged store", async () => {
    const io = world();
    io.platform = "linux";
    expect((await putToken(io, P, "../etc", TOKEN)).ok).toBe(false);
    expect((await putToken(io, P, "alice", "not a token")).ok).toBe(false);
    await putToken(io, P, "alice", TOKEN);
    io.files.set(`${P.secrets}/alice.token`, "garbage\n");
    const g = await getToken(io, P, "alice");
    expect(g).toMatchObject({ ok: false, error: expect.stringContaining("hive token alice") });
    expect(TOKEN_RE.test(TOKEN)).toBe(true);
  });
});

describe("setup-token output", () => {
  const run = (text: string, chunk = 5) => {
    const shown: string[] = [];
    const o = new SetupOutput((l) => shown.push(l));
    for (let i = 0; i < text.length; i += chunk) o.feed(text.slice(i, i + chunk));
    o.end();
    return { shown, o };
  };

  it("shows every line but the token's, however the output is chunked, and finds the token", () => {
    const text = `Opening your browser\nVisit https://claude.ai/x\n\x1b[32mDone\x1b[0m\nYour token:\n\n${TOKEN}\n\nStore it safely\n`;
    for (const chunk of [1, 3, 7, 1000]) {
      const { shown, o } = run(text, chunk);
      expect(shown.join("\n")).not.toContain("sk-ant");
      expect(shown.join("\n")).not.toContain(TOKEN.slice(20, 40));
      expect(shown).toEqual(["Opening your browser", "Visit https://claude.ai/x", "Done", "Your token:", "Store it safely"]);
      expect(o.candidates()).toEqual([TOKEN]);
    }
  });

  it("holds back a token wrapped over lines, and offers the joined candidates shortest first", () => {
    const text = `${TOKEN.slice(0, 40)}\r\n${TOKEN.slice(40)}\r\nnext\r\n`;
    const { shown, o } = run(text, 4);
    // a following one-word line cannot be told from a wrapped piece, so it is held back too and tried as a longer candidate
    expect(shown).toEqual([]);
    expect(o.candidates()).toEqual([TOKEN.slice(0, 40), TOKEN, `${TOKEN}next`]);
  });

  it("shows a prompt that has no newline yet, but never half a token", () => {
    const shown: string[] = [];
    const o = new SetupOutput((l) => shown.push(l));
    o.feed("Paste the code here: ");
    o.feed(TOKEN.slice(0, 30) + ": ");
    expect(shown).toEqual(["Paste the code here:"]);
  });

  it("scrub removes the exact token and anything token-shaped", () => {
    expect(scrub(`a ${TOKEN} b sk-ant-oat01-zzzzzzzzzzzzzz c`, TOKEN)).toBe("a [token] b [token] c");
    expect(scrub("sk-ant-short", null)).toBe("sk-ant-short");
  });
});

/** a world where claude setup-token prints `printed` and a real call with the token works (or not) */
function signIn(printed: string, works = true, code = 0, only = TOKEN) {
  const io = world();
  io.platform = "linux";
  const envs: Record<string, string>[] = [];
  io.on("claude setup-token", out(printed, code));
  io.on("claude -p", (_a, o) => (envs.push(o.env ?? {}), works && o.env?.CLAUDE_CODE_OAUTH_TOKEN === only ? out("OK\n") : out("", 1, "401")));
  return { io, envs };
}

describe("hive token", () => {
  const printed = `Opening browser\nYour token:\n${TOKEN}\nkeep it safe\n`;

  it("signs in, proves the token with a real call, stores it, and says only the end date", async () => {
    const { io, envs } = signIn(printed);
    const said: string[] = [];
    const r = await tokenCommandRun(io, P, ALICE, (l) => said.push(l));
    expect(r).toEqual(ok(undefined));
    expect(said.join("\n")).toContain("ends about 2027-12-04");
    expect(said.join("\n")).not.toContain("sk-ant");
    expect(envs[0]).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_API_KEY: "", CLAUDE_CONFIG_DIR: join("/home/me/.claude-alice") });
    expect(leaks(io, [`${P.secrets}/alice.token`])).toEqual([]);
    expect(await getToken(io, P, "alice")).toEqual(ok(TOKEN));
  });

  it("stores nothing when setup-token fails, gives no token, or gives one that does not sign in", async () => {
    for (const [text, works, code, why] of [[printed, true, 1, "exited 1"], ["no token here\n", true, 0, "gave no token"], [printed, false, 0, "did not sign in"]] as const) {
      const { io } = signIn(text, works, code);
      const r = await setupToken(io, P, ALICE, { say: () => {} });
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining(why) });
      expect(JSON.stringify(r)).not.toContain(TOKEN);
      expect(tokenMeta(io, P, "alice")).toEqual(ok(null));
      expect(io.secrets.size).toBe(0);
    }
  });

  it("a wrapped token is tried joined and stored once it signs in", async () => {
    const { io } = signIn(`${TOKEN.slice(0, 40)}\n${TOKEN.slice(40)}\n`);
    expect(await setupToken(io, P, ALICE, { say: () => {} })).toMatchObject({ ok: true });
    expect(await getToken(io, P, "alice")).toEqual(ok(TOKEN));
  });
});

describe("hive token <login>", () => {
  // the machine's gh login is someone else: a named login must still be the account, never the gh one
  const gh = (login: string) => {
    const asked = { n: 0 };
    return { asked, activeGh: async () => (asked.n++, ok(login)) };
  };

  it("the login named is the account, even when the active gh login is someone else", async () => {
    const g = gh("tkneeland");
    expect(await tokenLogin(["sam"], g.activeGh)).toEqual(ok("sam"));
    expect(await tokenLogin(["--forget", "sam"], g.activeGh)).toEqual(ok("sam"));
    expect(g.asked.n).toBe(0);
  });

  it("--account names it too; with no login named, the active gh login", async () => {
    const g = gh("tkneeland");
    expect(await tokenLogin(["--account", "sam"], g.activeGh)).toEqual(ok("sam"));
    expect(g.asked.n).toBe(0);
    expect(await tokenLogin([], g.activeGh)).toEqual(ok("tkneeland"));
    expect(g.asked.n).toBe(1);
  });

  it("two different logins are refused, the same one given twice is fine, and --account with no value is refused", async () => {
    const g = gh("tkneeland");
    expect(await tokenLogin(["sam", "--account", "bob"], g.activeGh)).toEqual(err("one login at a time, not sam and bob"));
    expect(await tokenLogin(["sam", "--account", "SAM"], g.activeGh)).toEqual(ok("sam"));
    expect(await tokenLogin(["--account"], g.activeGh)).toEqual(err("--account needs a login"));
    expect(g.asked.n).toBe(0);
  });

  it("a gh login that cannot be read is the error, when no login is named", async () => {
    expect(await tokenLogin([], async () => err("no gh login on this machine"))).toEqual(err("no gh login on this machine"));
  });

  it("only Enter, y or yes says yes to saving a sign-in; anything else is no", () => {
    for (const a of ["", "  ", "y", "Y", "yes", "YES\n"]) expect(saysYes(a)).toBe(true);
    for (const a of ["n", "no", "x", "maybe"]) expect(saysYes(a)).toBe(false);
  });
});

describe("a run's environment", () => {
  it("is CLAUDE_CODE_OAUTH_TOKEN when a token is stored, nothing when none is, and a said problem (no value) when unreadable", async () => {
    const io = world();
    io.platform = "linux";
    expect(await sessionTokenEnv(io, P, "alice")).toEqual({ env: {}, token: null, problem: null });
    await putToken(io, P, "alice", TOKEN);
    expect(await sessionTokenEnv(io, P, "alice")).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, token: TOKEN, problem: null });
    io.files.set(`${P.secrets}/alice.token`, "junk");
    const bad = await sessionTokenEnv(io, P, "alice");
    expect(bad.env).toEqual({});
    expect(bad.problem).toContain("damaged");
  });

  it("chat may not read the store or a process's environment", () => {
    const d = chatDenied("~/.claude-alice");
    for (const x of ["Read(~/.claude-hive/secrets/**)", "Read(/proc/**)", "Grep(/proc/**)", "Glob(/proc/**)"]) expect(d).toContain(x);
  });
});

describe("A07 with a long-lived token", () => {
  async function a07(io: FakeIo) {
    return byId(runChecks(await gatherFacts(io, P, loadMachine(io, P), "v2.0.0", target)), "A07")[0]!;
  }

  it("reads the token's end without the keychain, warns 14 days ahead, and names the one command", async () => {
    const io = world();
    io.platform = "linux";
    io.on("security", { ok: false, error: "must not be called" });
    const end = Date.UTC(2027, 11, 4, 12, 0);
    io.writeFile(P.tokenMeta("alice"), JSON.stringify({ version: 1, issuedAt: end - TOKEN_LIFETIME_MS, endsAt: end }));
    io.writeFile(`${P.secrets}/alice.token`, TOKEN + "\n");
    expect(await a07(io)).toMatchObject({ status: "PASS", scope: "account:alice", detail: "the long-lived sign-in ends 2027-12-04 12:00 UTC (estimated: a year from when it was made)" });
    io.setNow(end - 15 * 86_400_000);
    expect(await a07(io)).toMatchObject({ status: "PASS" });
    io.setNow(end - 14 * 86_400_000);
    expect(await a07(io)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("within 14 days: run `hive token alice`") });
    io.setNow(end + 1);
    expect(await a07(io)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("ended 2027-12-04 12:00 UTC") });
  });

  it("is UNKNOWN when the token is recorded but gone from the store (deleted, or the keychain item removed), naming the command", async () => {
    const io = world();
    io.platform = "linux";
    io.writeFile(P.tokenMeta("alice"), JSON.stringify({ version: 1, issuedAt: 1, endsAt: io.now() + 1e10 }));
    expect(await a07(io)).toMatchObject({ status: "UNKNOWN", detail: expect.stringContaining("hive token alice") });
    const mac = world();
    mac.writeFile(P.tokenMeta("alice"), JSON.stringify({ version: 1, issuedAt: 1, endsAt: mac.now() + 1e10 }));
    mac.on("security find-generic-password", out("", 44));
    expect(await a07(mac)).toMatchObject({ status: "UNKNOWN" });
    mac.on("security find-generic-password", out("attributes only", 0));
    expect(await a07(mac)).toMatchObject({ status: "PASS" });
    // the presence check never asks for the secret
    expect(mac.calls.filter((c) => c.startsWith("security find-generic-password")).every((c) => !c.includes(" -w"))).toBe(true);
  });

  it("is UNKNOWN when the token record is unreadable, and the normal login's check names the command too", async () => {
    const io = world();
    io.writeFile(P.tokenMeta("alice"), "{nope");
    expect(await a07(io)).toMatchObject({ status: "UNKNOWN" });
    io.remove(P.tokenMeta("alice"));
    io.on("security find-generic-password", out(claudeCreds({ signInEnds: io.now() + 86_400_000 })));
    expect(await a07(io)).toMatchObject({ status: "FAIL", detail: expect.stringContaining("within 3 days: run `hive token alice` for a year-long one") });
    expect(await signInEnds(io, P, ALICE)).toEqual(ok({ endsAt: io.now() + 86_400_000, longLived: false }));
  });
});

describe("usage with a long-lived token", () => {
  const acct = { login: "alice", claudeConfigDir: "~/.claude", hives: [] as string[] };
  const HEADERS = JSON.stringify({
    "anthropic-ratelimit-unified-5h-utilization": "0.427",
    "anthropic-ratelimit-unified-5h-reset": "1796400000",
    "anthropic-ratelimit-unified-7d-utilization": "0.3",
    "anthropic-ratelimit-unified-7d-reset": "1796800000",
  });
  async function world2() {
    const io = world();
    io.platform = "linux";
    await putToken(io, P, "alice", TOKEN);
    const sent: { url: string; auth: string; body?: string }[] = [];
    const origHttp = io.http;
    io.http = (url, req) => (sent.push({ url, auth: req.headers?.Authorization ?? "", body: req.body }), origHttp(url, req));
    return { io, sent };
  }
  const next = (io: FakeIo) => io.setNow(io.now() + 600_000);

  it("a lapsed login (or none): usage comes from the rate-limit headers of a one-token message sent with the token", async () => {
    const { io, sent } = await world2();
    io.on(`HTTP POST ${MESSAGES_URL}`, out("{}", 0, HEADERS));
    const r = await refreshUsage(io, P, acct, 0);
    expect(r).toMatchObject({ ok: true, value: { error: null, snapshot: { fiveHour: { usedPct: 42, resetsAt: 1796400000_000 }, weekly: { usedPct: 30, resetsAt: 1796800000_000 } } } });
    expect(sent.map((x) => x.url)).toEqual([MESSAGES_URL]);
    expect(sent[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(sent[0]!.body!)).toMatchObject({ max_tokens: 1 });
    expect(leaks(io, [`${P.secrets}/alice.token`])).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it("a login the endpoint refuses (401) falls through to the probe; a working login never costs a probe", async () => {
    const { io, sent } = await world2();
    io.platform = "darwin";
    io.on("security find-generic-password", (a) => (a.includes("-w") && a.join(" ").includes("Claude Code-credentials") ? out(claudeCreds({ token: "login-access", expiresAt: io.now() + 3_600_000 })) : out("x")));
    io.on(`HTTP GET ${USAGE_URL}`, out("", 401));
    io.on(`HTTP POST ${MESSAGES_URL}`, out("{}", 0, HEADERS));
    // darwin reads the token from the keychain too
    io.on("security -i", out(""));
    io.on(`security find-generic-password -s ${KEYCHAIN_SERVICE}`, out(TOKEN + "\n"));
    expect(await refreshUsage(io, P, acct, 0)).toMatchObject({ ok: true, value: { snapshot: { fiveHour: { usedPct: 42 } } } });
    expect(sent.map((x) => x.url)).toEqual([USAGE_URL, MESSAGES_URL]);
    next(io);
    sent.length = 0;
    io.on(`HTTP GET ${USAGE_URL}`, out(usageBody()));
    await refreshUsage(io, P, acct, 0);
    expect(sent.map((x) => x.url)).toEqual([USAGE_URL]);
    expect(sent[0]!.auth).toBe("Bearer login-access");
  });

  it("records why when the probe fails (refused token names the command, no headers, a bad number), keeps the last snapshot, never shows the token", async () => {
    const { io } = await world2();
    io.on(`HTTP POST ${MESSAGES_URL}`, out("{}", 0, HEADERS));
    await refreshUsage(io, P, acct, 0);
    const bad = async (o: ReturnType<typeof out>, want: string) => {
      next(io);
      io.on(`HTTP POST ${MESSAGES_URL}`, o);
      const r = await refreshUsage(io, P, acct, 0);
      expect(r).toMatchObject({ ok: true, value: { snapshot: { fiveHour: { usedPct: 42 } }, error: expect.stringContaining(want) } });
      expect(JSON.stringify(r)).not.toContain(TOKEN);
    };
    await bad(out("", 401), "hive token alice");
    await bad(out("{}", 0, "{}"), "no rate-limit headers");
    await bad(out("{}", 0, JSON.stringify({ "anthropic-ratelimit-unified-5h-utilization": "lots" })), "not numbers");
    await bad(out("", 500), "HTTP 500");
  });

  it("with no token stored, a lapsed login is still just an error", async () => {
    const io = world();
    io.platform = "linux";
    const r = await refreshUsage(io, P, acct, 0);
    expect(r).toMatchObject({ ok: true, value: { snapshot: null, error: expect.stringContaining("no Claude Code login") } });
  });
});
