// Team memory, the token route (#596, ADR 0007): a member's session posts one change and the hub commits memory.md on the
// config repo's default branch as that member. The real app, TeamMemory, ConfigWriter and GitHub client against a fake GitHub.
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type StoreView, type VoiceView } from "../src/server/app.js";
import type { HubConfig, HubEnv } from "../src/server/config.js";
import { CallerAuth } from "../src/server/hives/caller.js";
import { HiveGitHub, Membership } from "../src/server/hives/github.js";
import { ConfigWriter } from "../src/server/hives/writes.js";
import { TeamMemory } from "../src/server/memory.js";
import { TEAM_MEMORY_MAX_CHARS, TEAM_MEMORY_SEED } from "../src/shared/core/memory.js";
import type { Parsed } from "../src/shared/core/protocol.js";

const HIVE = "acme/acme-hive";
const ROUTE = `/hives/${HIVE}/memory`;
const MIA = "- 2026-12-07 (mia): reviews go to Ann first.";
const FILE = `# Team memory\n\n${MIA}\n- 2026-12-08 (bo): keep PRs small.\n`;
const SOURCE = "https://github.com/acme/game/issues/9#issuecomment-5";

/** the config repo's memory.md with its blob sha, the hive's collaborators and their user ids */
class FakeGitHub {
  text: string | null = FILE;
  sha = 1;
  collaborators = new Set(["ann", "tk", "bo", "mia"]);
  puts: { path: string; message: string; author: { name: string; email: string }; sha?: string }[] = [];
  /** the next PUTs answer this status instead of committing */
  failPuts: number[] = [];
  failReads = false;
  /** someone else commits this text just before the next PUT lands */
  race: string | null = null;

  fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(input)).pathname);
    let m = /^\/repos\/acme\/acme-hive\/contents\/(.+)$/.exec(path);
    if (m) {
      if (init?.method === "PUT") {
        const fail = this.failPuts.shift();
        if (fail) return new Response(JSON.stringify({ message: "nope" }), { status: fail });
        if (this.race !== null) {
          this.text = this.race;
          this.sha++;
          this.race = null;
        }
        const body = JSON.parse(String(init.body)) as { message: string; content: string; sha?: string; author: { name: string; email: string } };
        if (body.sha !== (this.text === null ? undefined : String(this.sha))) return new Response("{}", { status: 409 });
        this.text = Buffer.from(body.content, "base64").toString("utf8");
        this.sha++;
        this.puts.push({ path: m[1]!, message: body.message, author: body.author, ...(body.sha ? { sha: body.sha } : {}) });
        return new Response("{}", { status: 201 });
      }
      if (this.failReads) return new Response("", { status: 500 });
      if (this.text === null) return new Response("", { status: 404 });
      return Response.json({ content: Buffer.from(this.text, "utf8").toString("base64"), sha: String(this.sha), encoding: "base64" });
    }
    m = /^\/repos\/acme\/acme-hive\/collaborators\/(.+)$/.exec(path);
    if (m) return new Response(null, { status: this.collaborators.has(m[1]!.toLowerCase()) ? 204 : 404 });
    m = /^\/users\/(.+)$/.exec(path);
    if (m) return Response.json({ login: m[1], id: 1000 + m[1]!.length });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
}

const config: HubConfig = { hiveName: "the hive", studioName: "S", projects: [], hives: [HIVE] };
const env: HubEnv = {
  port: 0, baseUrl: "https://hub.example", dbPath: ":memory:", githubToken: "t", githubClientId: "cid",
  githubClientSecret: "cs", sessionSecret: "s3cret", devUser: null, production: true, voiceToken: null,
};

let gh: FakeGitHub;
let clock: number;
let notices: string[];
let failed: string[];
let written: string[];
let app: ReturnType<typeof createApp>;

function build(o: { notify?: (line: string) => void; without?: boolean } = {}) {
  const github = new HiveGitHub("t", gh.fetch);
  const membership = new Membership(github);
  const writer = new ConfigWriter({
    gh: github,
    membership,
    failed: async (_h, path, login, error) => void failed.push(`${path} ${login} ${error}`),
    succeeded: () => {},
    written: (h) => written.push(h),
  });
  const memory = new TeamMemory({ hive: HIVE, writer, membership, notify: o.notify ?? ((l) => notices.push(l)), log: () => {}, now: () => clock });
  const hiveCaller = new CallerAuth({
    verify: async (t) => (t === "tok-bad" ? null : t.replace(/^tok-/, "")),
    isMember: async (login): Promise<Parsed<boolean>> => ({ ok: true, value: gh.collaborators.has(login) }),
  });
  const view = { allowedHandles: () => new Set<string>() } as unknown as StoreView;
  return createApp({ config, env, store: view, voice: {} as VoiceView, siteHive: HIVE, hives: { membership }, hiveCaller, ...(o.without ? {} : { memory }) });
}

beforeEach(() => {
  gh = new FakeGitHub();
  clock = Date.parse("2026-12-22T09:00:00Z");
  notices = [];
  failed = [];
  written = [];
  app = build();
});

const send = (body: unknown, as: string | null = "ann") => ({
  method: "POST",
  headers: { ...(as ? { Authorization: `GitHub tok-${as}` } : {}), "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
async function post(body: unknown, as: string | null = "ann", to = app) {
  const r = await to.request(ROUTE, send(body, as));
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const add = (text: string, over: Record<string, unknown> = {}) => ({ add: { text, by: "mia", source: SOURCE, ...over } });

describe("team memory route: what it writes", () => {
  it("commits the dated line on top of the file, as the caller, with the source, and says so once in the chat", async () => {
    const r = await post(add("Ship on Fridays."));
    const line = "- 2026-12-22 (mia): Ship on Fridays.";
    expect(r).toEqual({ status: 200, json: { added: line } });
    expect(gh.text).toBe(`${FILE}${line}\n`);
    expect(gh.puts).toEqual([
      { path: "memory.md", sha: "1", message: `hub: ann added a team memory line\n\nAdded: ${line}\nSource: ${SOURCE}`, author: { name: "ann", email: "1003+ann@users.noreply.github.com" } },
    ]);
    expect(written).toEqual([HIVE]);
    expect(notices).toEqual([`ann added a team memory line for mia: "${line}" (source ${SOURCE})`]);
  });

  it("creates a missing memory.md with the seed and then the line", async () => {
    gh.text = null;
    expect((await post(add("Ship on Fridays.", { source: "chat" }))).status).toBe(200);
    expect(gh.text).toBe(`${TEAM_MEMORY_SEED}- 2026-12-22 (mia): Ship on Fridays.\n`);
  });

  it("removes one whole line, and replaces one in a single commit", async () => {
    expect(await post({ remove: MIA })).toEqual({ status: 200, json: { removed: MIA } });
    expect(gh.text).toBe(FILE.replace(`${MIA}\n`, ""));
    expect(gh.puts[0]!.message).toBe(`hub: ann removed a team memory line\n\nRemoved: ${MIA}`);
    expect(notices[0]).toBe(`ann removed a team memory line: "${MIA}"`);

    const old = "- 2026-12-08 (bo): keep PRs small.";
    const now = "- 2026-12-22 (mia): Keep PRs under 300 lines.";
    expect(await post({ ...add("Keep PRs under 300 lines."), remove: old })).toEqual({ status: 200, json: { added: now, removed: old } });
    expect(gh.text).toBe(`# Team memory\n\n${now}\n`);
    expect(gh.puts).toHaveLength(2);
    expect(gh.puts[1]!.message).toBe(`hub: ann replaced a team memory line\n\nAdded: ${now}\nRemoved: ${old}\nSource: ${SOURCE}`);
    expect(notices[1]).toBe(`ann replaced a team memory line for mia: "${old}" is now "${now}" (source ${SOURCE})`);
  });

  it("answers `already` to a line that says the same, writing and announcing nothing", async () => {
    expect(await post({ ...add("Reviews go to Ann first."), remove: "- 2026-12-08 (bo): keep PRs small." })).toEqual({ status: 200, json: { already: MIA } });
    expect(gh.puts).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("retries a conflict from a fresh read, keeping the other writer's line", async () => {
    gh.race = `${FILE}- 2026-12-22 (tk): another line.\n`;
    expect((await post(add("Ship on Fridays."))).status).toBe(200);
    expect(gh.text).toBe(`${FILE}- 2026-12-22 (tk): another line.\n- 2026-12-22 (mia): Ship on Fridays.\n`);
    expect(gh.puts).toHaveLength(1);
  });

  it("answers from the read that counted: when the other writer added the same line, that line is `already` there", async () => {
    gh.race = `${FILE}- 2026-12-22 (tk): Ship on Fridays.\n`;
    expect(await post(add("Ship on Fridays."))).toEqual({ status: 200, json: { already: "- 2026-12-22 (tk): Ship on Fridays." } });
    expect(gh.puts).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("keeps a secret that was put in the file by hand out of the commit message and the chat when it is removed", async () => {
    const secret = "- token: ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    gh.text = `${FILE}${secret}\n`;
    expect((await post({ remove: secret })).status).toBe(200);
    expect(gh.puts[0]!.message).not.toContain("ghp_");
    expect(notices[0]).not.toContain("ghp_");
  });

  it("keeps closing keywords and @mentions out of the commit message, but writes memory.md as said", async () => {
    const old = "- closed GH-3 for @bo, Fixed:#4.";
    gh.text = `${FILE}${old}\n`;
    const text = "this closes #9, fixes: acme/game#9 and Resolves https://github.com/acme/game/issues/9, cc @tk and @acme/devs; the prefix #2 stays";
    const line = `- 2026-12-22 (mia): ${text}`;
    expect((await post({ ...add(text), remove: old })).status).toBe(200);
    expect(gh.text).toBe(`${FILE}${line}\n`);
    expect(gh.puts[0]!.message).toBe(
      "hub: ann replaced a team memory line\n\n" +
        "Added: - 2026-12-22 (mia): this closes (quoted) #9, fixes: (quoted) acme/game#9 and Resolves (quoted) https://github.com/acme/game/issues/9, cc @ tk and @ acme/devs; the prefix #2 stays\n" +
        "Removed: - closed (quoted) GH-3 for @ bo, Fixed:(quoted) #4.\n" +
        `Source: ${SOURCE}`,
    );
  });

  it("removes a hand-written line that holds an invisible character", async () => {
    const line = "- hand\u200bwritten\u202e";
    gh.text = `${FILE}${line}\n`;
    expect((await post({ remove: line })).status).toBe(200);
    expect(gh.text).toBe(FILE);
  });

  it("answers 200 when the chat notice throws", async () => {
    const to = build({ notify: () => { throw new Error("chat is down"); } });
    expect((await post(add("Ship on Fridays."), "ann", to)).status).toBe(200);
    expect(gh.puts).toHaveLength(1);
  });
});

describe("team memory route: what it refuses, changing nothing", () => {
  const untouched = () => {
    expect(gh.puts).toEqual([]);
    expect(notices).toEqual([]);
  };

  it("answers 400 to a bad body, text, source or name", async () => {
    for (const [body, why] of [
      ["nope", /must be JSON/],
      [{}, /add or remove/],
      [{ add: "x" }, /add must be/],
      [{ remove: "  " }, /remove must be/],
      [add(""), /empty/],
      [add("two\nlines"), /one line/],
      [add("x".repeat(301)), /301 characters/],
      [add("the password=hunter2hunter2 is shared"), /secret or a sensitive identifier/],
      [add("x", { source: undefined }), /add must be/],
      [add("x", { source: "acme/game#9" }), /source must be/],
      [add("x", { source: "https://x.example/?token=abcdefgh12345678" }), /secret or a sensitive identifier/],
      [add("x", { by: "not a login" }), /not a GitHub login/],
      [add("x", { by: "mallory" }), /mallory is not a member/],
      [{ remove: "- nothing like it" }, /no line/],
    ] as const) {
      const r = await post(body);
      expect([r.status, r.json.error], JSON.stringify(body)).toEqual([400, expect.stringMatching(why)]);
    }
    untouched();
  });

  it.each(Object.entries({ NUL: "\u0000", ESC: "\u001b", TAB: "\t", "U+0085": "\u0085", "U+202E": "\u202e", "U+200B": "\u200b", "U+E0041": "\u{e0041}", "U+2028": "\u2028" }))(
    "answers 400 to %s in the text or the source",
    async (_name, c) => {
      expect((await post(add(`ship${c}it`))).status).toBe(400);
      expect((await post(add("Ship it.", { source: `https://x.example/a${c}b` }))).status).toBe(400);
      untouched();
    },
  );

  it("answers 400 to removing or replacing a bullet that wraps", async () => {
    gh.text = "- reviews go to Alice\n  first.\n";
    for (const body of [{ remove: "- reviews go to Alice" }, { ...add("Reviews go to Dan."), remove: "- reviews go to Alice" }]) {
      expect(await post(body)).toMatchObject({ status: 400, json: { error: expect.stringContaining("a member has to edit that entry in git") } });
    }
    untouched();
  });

  it("answers 502 without the FIRE when GitHub cannot say whether `by` is a member", async () => {
    const real = gh.fetch;
    const downFor = (login: string) => {
      gh.fetch = (async (input: string | URL | Request, init?: RequestInit) => (String(input).endsWith(`/collaborators/${login}`) ? new Response("", { status: 500 }) : real(input, init))) as typeof fetch;
    };
    downFor("mia");
    expect((await post(add("x"), "ann", build())).status).toBe(502);
    expect(failed).toEqual([]);
    untouched();
  });

  it("answers 413 to a body over 16 KB", async () => {
    expect((await post(add("x".repeat(17 * 1024)))).status).toBe(413);
    untouched();
  });

  it("answers 409 to a change that would grow the file past the cap, and still takes a remove on a file over it", async () => {
    gh.text = `- ${"x".repeat(TEAM_MEMORY_MAX_CHARS - 10)}\n`;
    expect(await post(add("one more preference"))).toMatchObject({ status: 409, json: { error: expect.stringContaining("--replaces") } });
    untouched();
    gh.text = `- ${"x".repeat(TEAM_MEMORY_MAX_CHARS)}\n- stale\n`;
    expect((await post({ remove: "- stale" })).status).toBe(200);
  });

  it("answers 401 without a good token, 403 to a non-member, 404 for another hive or a hub without team memory", async () => {
    expect((await post(add("x"), null)).status).toBe(401);
    expect((await post(add("x"), "bad")).status).toBe(401);
    expect((await post(add("x"), "mallory")).status).toBe(403);
    expect((await app.request("/hives/other/hive/memory", send(add("x")))).status).toBe(404);
    expect((await post(add("x"), "ann", build({ without: true }))).status).toBe(404);
    untouched();
  });

  it("answers 502 when GitHub cannot be read or written, and raises the config-write FIRE", async () => {
    gh.failReads = true;
    expect((await post(add("x"))).status).toBe(502);
    gh.failReads = false;
    gh.failPuts = [500];
    expect((await post(add("x"))).status).toBe(502);
    expect(failed).toEqual([expect.stringMatching(/^memory\.md ann /), expect.stringMatching(/^memory\.md ann .*nope/)]);
    untouched();
  });
});

describe("team memory route: the daily caps", () => {
  const HOUR = 3600_000;

  it("takes 3 changes a login and 6 a hive in any 24 hours, naming the cap and when the next is allowed", async () => {
    for (let i = 1; i <= 3; i++) expect((await post(add(`ann ${i}`))).status).toBe(200);
    expect(await post(add("ann 4"))).toMatchObject({ status: 429, json: { error: expect.stringMatching(/^ann has made 3 .*2026-12-23T09:00:00/) } });
    // a remove counts like an add
    expect((await post({ remove: MIA }, "tk")).status).toBe(200);
    clock += HOUR;
    for (let i = 1; i <= 2; i++) expect((await post(add(`tk ${i}`), "tk")).status).toBe(200);
    expect(await post(add("bo 1"), "bo")).toMatchObject({ status: 429, json: { error: expect.stringMatching(/^the hive has had its 6 .*2026-12-23T09:00:00/) } });
    expect(gh.puts).toHaveLength(6);
    clock += 23 * HOUR;
    expect((await post(add("bo 1"), "bo")).status).toBe(200);
  });

  it("gives the last slot to only one of two requests at once", async () => {
    for (let i = 1; i <= 2; i++) await post(add(`ann ${i}`));
    const both = await Promise.all([post(add("third")), post(add("fourth"))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
  });

  it("gives the slot back when the change is refused, fails or is already there", async () => {
    for (let i = 1; i <= 2; i++) await post(add(`ann ${i}`));
    expect((await post({ remove: "- nothing like it" })).status).toBe(400);
    gh.failPuts = [500];
    expect((await post(add("fails"))).status).toBe(502);
    expect((await post(add("ann 1"))).json.already).toBeDefined();
    expect((await post(add("third"))).status).toBe(200);
    expect((await post(add("fourth"))).status).toBe(429);
  });
});
