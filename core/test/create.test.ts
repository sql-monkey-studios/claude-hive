// `hive create` (#335): faked gh and flyctl, in one stateful "world" so a re-run sees what the first run made.
import { describe, expect, it } from "vitest";
import { create, defaultApp, hubConfig, PENDING_MARKER, type CreateOptions } from "../src/create.js";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { ok } from "../src/result.js";
import { SETTLED_README_TEXT } from "../src/shared/settled.js";

const SECRET = "s3cr3t-session-value-0123456789";
const ROOT = "/rel/claude-hive";
const STAGE = "/tmp/hive-create-x";
const APP = "hive-hub-acme-new-hive";

interface World {
  io: FakeIo;
  repo: Map<string, string> | null;
  empty: boolean;
  topics: string[];
  apps: Set<string>;
  volumes: Set<string>;
  secrets: Map<string, string>;
  imports: string[];
  deploys: string[][];
  cleaned: number;
  failOn: string | null;
}

function world(): World {
  const io = fakeIo({ files: { [`${ROOT}/hub/hub.config.json`]: "DEVELOPER'S OWN", [`${ROOT}/hub/fly.toml`]: 'app = "hive-hub"\nprimary_region = "ams"\n' } });
  const w: World = { io, repo: null, empty: false, topics: [], apps: new Set(), volumes: new Set(), secrets: new Map(), imports: [], deploys: [], cleaned: 0, failOn: null };
  io.on("gh auth token --user alice", out("tok-alice\n"));
  io.on("git ls-remote", out("abc\trefs/tags/v2.0.3\n"));
  io.on("gh", (args) => {
    const line = args.join(" ");
    if (w.failOn && line.includes(w.failOn)) return out("", 1, "gh: boom (HTTP 500)");
    if (args[0] === "repo" && args[1] === "create") return (w.repo = new Map()), (w.empty = true), out("");
    const m = /^api (?:-X (\w+) )?repos\/acme\/new-hive(\/contents\/([^\s]+)|\/topics|\/commits\S*)?/.exec(line);
    if (!m) return out("", 1, "unexpected " + line);
    const [, method, sub, path] = m;
    if (!w.repo) return out("", 1, "gh: Not Found (HTTP 404)");
    if (!sub) return out("{}");
    if (sub.startsWith("/commits")) return w.empty ? out("", 1, "gh: Git Repository is empty. (HTTP 409)") : out("[]");
    if (sub === "/topics") return w.topics.push("claude-hive-config"), out("{}");
    if (!method) return w.repo.has(path!) ? out(line.includes("--jq .sha") ? "sha1\n" : line.includes("raw") ? w.repo.get(path!)! : "{}") : out("", 1, "gh: Not Found (HTTP 404)");
    if (method === "PUT") {
      w.repo.set(path!, Buffer.from(/content=(\S+)/.exec(line)![1]!, "base64").toString());
      w.empty = false;
      return out("{}");
    }
    return w.repo.delete(path!), out("{}");
  });
  io.on("flyctl auth whoami", out("me@example.com\n"));
  io.on("flyctl apps list", () => out(JSON.stringify([...w.apps].map((Name) => ({ Name })))));
  io.on("flyctl apps create", (a) => (w.apps.add(a[2]!), out("")));
  io.on("flyctl volumes list", () => out(JSON.stringify([...w.volumes].map((Name) => ({ Name })))));
  io.on("flyctl volumes create", (a) => (w.volumes.add(a[2]!), out("")));
  io.on("flyctl secrets list", () => out(JSON.stringify([...w.secrets.keys()].map((Name) => ({ Name })))));
  io.on("flyctl secrets import", (_a, o) => {
    if (w.failOn === "secrets") return out("", 1, `flyctl: could not set ${SECRET}`);
    w.imports.push(o.input ?? "");
    for (const l of (o.input ?? "").split("\n").filter(Boolean)) w.secrets.set(l.split("=")[0]!, l.slice(l.indexOf("=") + 1));
    return out("");
  });
  io.on("flyctl deploy", (a) => {
    if (w.failOn === "deploy") return out("", 1, "build failed");
    w.deploys.push(a);
    expect(io.files.get(`${STAGE}/hub/hub.config.json`)).toContain("acme/new-hive");
    return out("");
  });
  return w;
}

const userSecrets = (w: World) => ["GITHUB_TOKEN", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"].forEach((k) => w.secrets.set(k, "x"));

function run(w: World, over: Partial<CreateOptions> = {}) {
  const said: string[] = [];
  const p = create(w.io, new GhAs(w.io), {
    login: "alice", hive: "acme/new-hive", flyApp: null, flyOrg: null, dryRun: false, repoRoot: ROOT, release: null,
    say: (l) => void said.push(l), newSecret: () => SECRET,
    stage: () => ok({ dir: STAGE, cleanup: () => void w.cleaned++ }),
    ...over,
  });
  return p.then((r) => ({ r, said }));
}
const errOf = (r: { ok: boolean; error?: string }) => (r.ok ? "" : r.error!);
const flyMutations = (w: World) => w.io.calls.filter((c) => /^flyctl (apps create|volumes create|secrets|deploy)/.test(c));

/** the first run pauses for the user's own secrets; the user sets them; the second run finishes */
async function fullRun(w: World) {
  const first = await run(w);
  expect(errOf(first.r)).toMatch(/paused.*GITHUB_TOKEN/s);
  userSecrets(w);
  return run(w);
}

describe("hive create", () => {
  it("creates the repo, stages secrets, pauses for the user's own, deploys from a copy, writes hubUrl, adds the topic", async () => {
    const w = world();
    const { r, said } = await fullRun(w);
    expect(r.ok).toBe(true);
    expect([...w.repo!.keys()].sort()).toEqual(["README.md", "accounts/alice.json", "decisions/README.md", "hive.json", "memory.md", "projects.json"]);
    expect(JSON.parse(w.repo!.get("hive.json")!)).toMatchObject({ hubUrl: `https://${APP}.fly.dev`, release: "v2.0.3" });
    // #565: the decisions folder is the settled log now, and memory.md holds standing preferences only
    expect(w.repo!.get("decisions/README.md")).toBe(SETTLED_README_TEXT);
    expect(w.repo!.get("decisions/README.md")).not.toContain("never reads");
    expect(w.repo!.get("decisions/README.md")).toContain("hive settled search");
    expect(w.repo!.get("memory.md")).toMatch(/^# Team memory\n\nStanding preferences/);
    expect(w.repo!.get("memory.md")).toContain("settled log");
    expect(w.repo!.get("memory.md")).toContain("hive memory add");
    expect(w.repo!.get("memory.md")).not.toMatch(/\bPR\b/);
    expect(w.topics).toEqual(["claude-hive-config"]);
    expect(w.apps.has(APP) && w.volumes.has("hub_data")).toBe(true);
    expect(w.io.calls.some((c) => c.startsWith("flyctl volumes create hub_data --size 1 --region ams"))).toBe(true);
    expect(w.io.calls.some((c) => c.startsWith("flyctl secrets import --stage"))).toBe(true);
    expect(w.deploys).toHaveLength(1);
    expect(w.deploys[0]![1]).toBe(STAGE);
    expect(w.cleaned).toBe(1);
    expect(w.io.calls.some((c) => c.startsWith("gh repo create acme/new-hive --private"))).toBe(true);
    expect(said.at(-1)).toBe("next: hive install acme/new-hive");
  });

  it("never touches the developer's own hub/hub.config.json", async () => {
    const w = world();
    await fullRun(w);
    expect(w.io.files.get(`${ROOT}/hub/hub.config.json`)).toBe("DEVELOPER'S OWN");
  });

  it("pauses before deploying when the hub's own GitHub secrets are not set, and never asks for their values", async () => {
    const w = world();
    const { r, said } = await run(w);
    expect(errOf(r)).toMatch(/GITHUB_TOKEN, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET/);
    expect(errOf(r)).toContain(`flyctl secrets set --stage -a ${APP}`);
    expect(w.deploys).toHaveLength(0);
    expect(w.repo!.has(PENDING_MARKER)).toBe(true);
    expect(w.topics).toEqual([]);
    expect(said.join()).not.toContain(SECRET);
  });

  it("refuses a repo that already exists and changes nothing", async () => {
    const w = world();
    w.repo = new Map([["hive.json", "{}"]]);
    w.empty = false;
    const { r } = await run(w);
    expect(errOf(r)).toMatch(/already exists/);
    expect(flyMutations(w)).toEqual([]);
    expect(w.repo.size).toBe(1);
  });

  it("refuses an existing Fly app for a new repo (never deploys over an app it did not make)", async () => {
    const w = world();
    w.apps.add(APP);
    w.secrets.set("SESSION_SECRET", "theirs");
    const { r } = await run(w);
    expect(errOf(r)).toMatch(/already exists.*never deploys over/);
    expect(w.repo).toBeNull();
    expect(flyMutations(w)).toEqual([]);
  });

  it("refuses the production hub's app name", async () => {
    const w = world();
    expect(errOf((await run(w, { flyApp: "hive-hub" })).r)).toMatch(/production/);
    expect(w.io.calls).toEqual([]);
  });

  it("gives acme/team and me/team different default apps", () => {
    expect(defaultApp("acme/team")).not.toBe(defaultApp("me/team"));
    expect(defaultApp("Acme/My Hive!")).toBe("hive-hub-acme-my-hive");
  });

  it("stops with a clear message when flyctl is not logged in, before making anything", async () => {
    const w = world();
    w.io.on("flyctl auth whoami", out("", 1, "Error: no access token available"));
    const { r } = await run(w);
    expect(errOf(r)).toMatch(/flyctl is not logged in.*flyctl auth login/);
    expect(w.repo).toBeNull();
    expect(w.io.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
  });

  it("resumes after a failed deploy: no second repo, app, volume or secret; the topic and hive.json wait for the deploy", async () => {
    const w = world();
    userSecrets(w);
    w.failOn = "deploy";
    const first = await run(w);
    expect(errOf(first.r)).toMatch(/run the same command again/);
    expect(w.cleaned).toBe(1);
    expect(w.repo!.has(PENDING_MARKER)).toBe(true);
    expect(w.repo!.has("hive.json")).toBe(false);
    expect(w.topics).toEqual([]);
    w.failOn = null;
    const second = await run(w, { newSecret: () => "another-secret-value" });
    expect(second.r.ok).toBe(true);
    expect(second.said[0]).toMatch(/resuming/);
    expect(w.io.calls.filter((c) => c.startsWith("gh repo create"))).toHaveLength(1);
    expect(w.io.calls.filter((c) => c.startsWith("flyctl apps create"))).toHaveLength(1);
    expect(w.io.calls.filter((c) => c.startsWith("flyctl volumes create"))).toHaveLength(1);
    expect(w.imports).toHaveLength(1);
    expect(w.secrets.get("SESSION_SECRET")).toBe(SECRET);
    expect(w.repo!.has("hive.json") && !w.repo!.has(PENDING_MARKER)).toBe(true);
    expect(w.topics).toEqual(["claude-hive-config"]);
  });

  it("resumes after a failure while seeding, writing exactly the files still missing", async () => {
    const w = world();
    w.failOn = "contents/memory.md";
    expect(errOf((await run(w)).r)).toMatch(/memory\.md/);
    expect([...w.repo!.keys()].sort()).toEqual([PENDING_MARKER, "README.md", "projects.json"].sort());
    w.failOn = null;
    userSecrets(w);
    const { r } = await run(w);
    expect(r.ok).toBe(true);
    expect([...w.repo!.keys()].sort()).toEqual(["README.md", "accounts/alice.json", "decisions/README.md", "hive.json", "memory.md", "projects.json"]);
    expect(w.io.calls.filter((c) => c.includes("-X PUT repos/acme/new-hive/contents/README.md"))).toHaveLength(1);
  });

  it("resumes an empty repo left by a run that died right after `gh repo create`", async () => {
    const w = world();
    w.repo = new Map();
    w.empty = true;
    userSecrets(w);
    const { r, said } = await run(w);
    expect(r.ok).toBe(true);
    expect(said[0]).toMatch(/empty/);
    expect(w.io.calls.some((c) => c.startsWith("gh repo create"))).toBe(false);
  });

  it("resumes with the Fly app recorded in the marker, and refuses a different --fly-app", async () => {
    const w = world();
    expect(errOf((await run(w, { flyApp: "my-first" })).r)).toMatch(/paused/);
    const bad = await run(w, { flyApp: "my-second" });
    expect(errOf(bad.r)).toMatch(/does not match/);
    expect(w.apps.has("my-second")).toBe(false);
    userSecrets(w);
    const { r } = await run(w);
    expect(r.ok).toBe(true);
    expect(JSON.parse(w.repo!.get("hive.json")!).hubUrl).toBe("https://my-first.fly.dev");
  });

  it("a re-run after the marker removal failed finishes it", async () => {
    const w = world();
    userSecrets(w);
    w.failOn = "-X DELETE";
    expect(errOf((await run(w)).r)).toMatch(/could not remove/);
    expect(w.topics).toEqual(["claude-hive-config"]);
    w.failOn = null;
    expect((await run(w)).r.ok).toBe(true);
    expect(w.repo!.has(PENDING_MARKER)).toBe(false);
  });

  it("never lets the secret reach stdout, argv, files or the repo, even when flyctl echoes it", async () => {
    const w = world();
    w.failOn = "secrets";
    const bad = await run(w);
    expect(errOf(bad.r)).not.toContain(SECRET);
    expect(errOf(bad.r)).toContain("***");
    const good = world();
    const done = await fullRun(good);
    const everything = [...done.said, ...good.io.calls, ...good.repo!.values(), ...good.io.files.values()];
    expect(everything.some((s) => s.includes(SECRET))).toBe(false);
    expect(good.imports[0]).toContain(`SESSION_SECRET=${SECRET}`);
  });

  it("--dry-run prints the steps and touches nothing", async () => {
    const w = world();
    const { r, said } = await run(w, { dryRun: true, flyApp: "my-hub", flyOrg: "acme-org" });
    expect(r.ok).toBe(true);
    expect(said.join("\n")).toMatch(/Fly app my-hub in org acme-org/);
    expect(w.io.calls).toEqual([]);
  });

  it("passes the org as one --org=<org> argument", async () => {
    const w = world();
    await run(w, { flyOrg: "acme-org" });
    expect(w.io.calls).toContain(`flyctl apps create ${APP} --org=acme-org`);
  });

  it("writes a hub config the hub accepts: no projects, the new hive served (hub loadConfig allows this shape)", async () => {
    expect(JSON.parse(hubConfig("acme/new-hive", "new-hive"))).toEqual({ hiveName: "new-hive", studioName: "new-hive", projects: [], hives: ["acme/new-hive"] });
    const w = world();
    let seen = "";
    w.io.on("flyctl deploy", () => ((seen = w.io.files.get(`${STAGE}/hub/hub.config.json`) ?? ""), out("")));
    await fullRun(w);
    expect(JSON.parse(seen).hives).toEqual(["acme/new-hive"]);
  });

  it("rejects a --release that is not a vX.Y.Z tag before changing anything", async () => {
    const w = world();
    for (const release of ["2.0.3", "main", "v2", "latest"]) expect(errOf((await run(w, { release })).r), release).toMatch(/not a release tag/);
    expect(w.io.calls).toEqual([]);
    userSecrets(w);
    expect((await run(w, { release: "v3.1.0" })).r.ok).toBe(true);
    expect(JSON.parse(w.repo!.get("hive.json")!).release).toBe("v3.1.0");
  });

  it("lets a different --fly-app replace the recorded one when that app was never created (name taken elsewhere)", async () => {
    const w = world();
    w.io.on("flyctl apps create", (a) => (a[2] === "taken-name" ? out("", 1, "Name has already been taken") : (w.apps.add(a[2]!), out(""))));
    expect(errOf((await run(w, { flyApp: "taken-name" })).r)).toMatch(/could not create Fly app taken-name/);
    expect(JSON.parse(w.repo!.get(PENDING_MARKER)!).app).toBe("taken-name");
    const { r, said } = await run(w, { flyApp: "free-name", flyOrg: "acme-org" });
    expect(errOf(r)).toMatch(/paused/);
    expect(said.join("\n")).toMatch(/taken-name was never created: using free-name in org acme-org/);
    expect(JSON.parse(w.repo!.get(PENDING_MARKER)!)).toEqual({ app: "free-name", org: "acme-org" });
    expect(w.apps.has("free-name")).toBe(true);
    userSecrets(w);
    expect((await run(w)).r.ok).toBe(true);
    expect(JSON.parse(w.repo!.get("hive.json")!).hubUrl).toBe("https://free-name.fly.dev");
  });

  it("lets a different --fly-org replace the recorded one when the app was never created, but not when it exists", async () => {
    const w = world();
    w.failOn = "apps create";
    w.io.on("flyctl apps create", () => out("", 1, "org not found"));
    await run(w, { flyOrg: "wrong-org" });
    expect(JSON.parse(w.repo!.get(PENDING_MARKER)!).org).toBe("wrong-org");
    w.io.on("flyctl apps create", (a) => (w.apps.add(a[2]!), out("")));
    expect(errOf((await run(w, { flyOrg: "right-org" })).r)).toMatch(/paused/);
    expect(JSON.parse(w.repo!.get(PENDING_MARKER)!).org).toBe("right-org");
    expect(w.io.calls).toContain(`flyctl apps create ${APP} --org=right-org`);
    expect(errOf((await run(w, { flyOrg: "other-org" })).r)).toMatch(/does not match/);
  });

  it("refuses a new --fly-app that already exists in the account, even when the recorded one was never created", async () => {
    const w = world();
    w.io.on("flyctl apps create", () => out("", 1, "taken"));
    await run(w, { flyApp: "first-try" });
    w.apps.add("someone-elses");
    expect(errOf((await run(w, { flyApp: "someone-elses" })).r)).toMatch(/already exists.*never deploys over/);
    expect(JSON.parse(w.repo!.get(PENDING_MARKER)!).app).toBe("first-try");
  });

  it("refuses a --fly-org on a re-run when the recorded app was made with no org, and leaves the marker alone", async () => {
    const w = world();
    expect(errOf((await run(w)).r)).toMatch(/paused/);
    const before = w.repo!.get(PENDING_MARKER);
    const { r, said } = await run(w, { flyOrg: "acme-org" });
    expect(errOf(r)).toMatch(/default Fly org; --fly-org acme-org does not match/);
    expect(said.join("\n")).not.toMatch(/never created/);
    expect(w.repo!.get(PENDING_MARKER)).toBe(before);
  });

  it("reports an error, not ready, when the marker's sha cannot be looked up (anything but a 404)", async () => {
    const w = world();
    userSecrets(w);
    w.failOn = "--jq .sha";
    const { r, said } = await run(w);
    expect(errOf(r)).toMatch(/could not look up .*hive-create-pending/);
    expect(said.join("\n")).not.toMatch(/is ready/);
    w.failOn = null;
    expect((await run(w)).r.ok).toBe(true);
  });

  it("marks the secrets pause as paused, not failed", async () => {
    const w = world();
    const { r } = await run(w);
    expect(r).toMatchObject({ ok: false, paused: true });
    expect(errOf(r)).toContain("hive create acme/new-hive");
    expect(errOf(r)).not.toMatch(/FAILED|not failed/);
    userSecrets(w);
    w.failOn = "deploy";
    expect((await run(w)).r).not.toHaveProperty("paused");
  });

  it("checks names before doing anything", async () => {
    const w = world();
    for (const hive of ["nonsense", "-x/y", "acme/..", "acme/.", "a/b/c", "acme/x.git"]) expect(errOf((await run(w, { hive })).r), hive).toMatch(/not a valid/);
    expect((await run(w, { login: "-bad" })).r.ok).toBe(false);
    expect((await run(w, { flyApp: "Bad_Name" })).r.ok).toBe(false);
    expect((await run(w, { flyOrg: "-o" })).r.ok).toBe(false);
    expect(w.io.calls).toEqual([]);
  });
});
