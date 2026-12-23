import { describe, expect, it } from "vitest";
import { ACCESS_REFRESH_MS, ACCESS_STALE_MS, accessCheck, accessDue, planAccess, readAccess, syncAccess, type AccessFile } from "../src/access.js";
import { syncConfig, loadHive } from "../src/config/load.js";
import { tick } from "../src/daemon.js";
import { TM_FRESH_MS } from "../src/resolve.js";
import { out } from "../src/io/fake.js";
import { GhAs } from "../src/io/ghas.js";
import { ok, err } from "../src/result.js";
import { HIVE, P, PROJ, hiveFiles, world } from "./helpers.js";

const live = (machineId: string, receivedAt = 0) => ({ tm: { login: "alice", machineId, since: 0 }, receivedAt });

/** a GitHub where alice is an admin of the project; the lists are the test's */
function github(o: { members?: string; pending?: string; direct?: string; invites?: string; admin?: string } = {}) {
  const io = world(hiveFiles());
  io.on(`gh api repos/${HIVE}/collaborators`, out(o.members ?? "alice\nbob\n"))
    .on(`gh api repos/${HIVE}/invitations`, out(o.pending ?? ""))
    .on(`gh api repos/${PROJ} --jq .permissions.admin`, out(`${o.admin ?? "true"}\n`))
    .on(`gh api repos/${PROJ}/collaborators?affiliation=direct`, out(o.direct ?? "alice\nbob\n"))
    .on(`gh api repos/${PROJ}/invitations`, out(o.invites ?? ""))
    .on("gh api -X PUT", out(""))
    .on("gh api -X DELETE", out(""));
  return io;
}

async function sync(io: ReturnType<typeof world>, accounts = ["alice"]) {
  await syncConfig(io, P, HIVE);
  const cfg = loadHive(io, P, HIVE);
  if (!cfg.ok) throw new Error(cfg.error);
  return syncAccess(io, P, new GhAs(io), HIVE, cfg.value, accounts);
}

const writes = (io: ReturnType<typeof world>) => io.calls.filter((c) => c.startsWith("gh api -X"));

describe("planAccess", () => {
  it("invites missing members, removes non-members, withdraws their invitations", () => {
    expect(planAccess({ members: ["alice", "bob", "carol"], pendingMembers: [], direct: ["alice", "mallory"], invited: ["carol", "eve"], untouchable: ["acme", "alice"] })).toEqual({
      invite: ["bob"],
      remove: ["mallory"],
      withdraw: ["eve"],
    });
  });

  it("keeps a login with a pending config-repo invitation (schans2, 2026-12-07)", () => {
    expect(planAccess({ members: ["alice"], pendingMembers: ["schans2"], direct: ["alice", "schans2"], invited: [], untouchable: [] })).toEqual({ invite: [], remove: [], withdraw: [] });
  });

  it("never touches the owner or the acting login, and compares logins case-insensitively", () => {
    expect(planAccess({ members: ["Acme", "Bob"], pendingMembers: [], direct: ["bob", "root"], invited: [], untouchable: ["acme", "root"] })).toEqual({ invite: [], remove: [], withdraw: [] });
  });
});

describe("syncAccess", () => {
  it("changes nothing when the lists already match", async () => {
    const io = github();
    const s = await sync(io);
    expect(writes(io)).toEqual([]);
    expect(s.projects).toEqual([expect.objectContaining({ repo: PROJ, ok: true, actor: "alice" })]);
    expect(readAccess(io, P, HIVE)).toEqual(ok(s));
  });

  it("invites a new member with push and removes a former one", async () => {
    const io = github({ members: "alice\nbob\ncarol\n", direct: "alice\nbob\nmallory\n" });
    const s = await sync(io);
    expect(writes(io)).toEqual([
      `gh api -X PUT repos/${PROJ}/collaborators/carol -f permission=push --silent`,
      `gh api -X DELETE repos/${PROJ}/collaborators/mallory --silent`,
    ]);
    expect(s.projects[0]).toMatchObject({ ok: true, invited: ["carol"], removed: ["mallory"] });
  });

  it("withdraws a project invitation sent to a non-member, by its id", async () => {
    const io = github({ invites: "77 eve\n" });
    await sync(io);
    expect(writes(io)).toEqual([`gh api -X DELETE repos/${PROJ}/invitations/77 --silent`]);
  });

  it("does not invite someone already invited", async () => {
    const io = github({ members: "alice\nbob\ncarol\n", invites: "5 carol\n" });
    await sync(io);
    expect(writes(io)).toEqual([]);
  });

  it("FAILs with the reason when no account on the machine is an admin (an org repo)", async () => {
    const io = github({ admin: "false", members: "alice\nbob\ncarol\n" });
    const s = await sync(io);
    expect(writes(io)).toEqual([]);
    expect(s.projects[0]).toMatchObject({ ok: false, actor: null });
    expect(s.projects[0]!.detail).toMatch(/alice is not an admin/);
  });

  it("tries the next account when the first is not an admin", async () => {
    const io = github({ members: "alice\nbob\ncarol\n" });
    io.on("gh auth token --user bob", out("tok-bob\n"));
    io.on(`gh api repos/${PROJ} --jq .permissions.admin`, (_a, opts) => out(opts.env?.GH_TOKEN === "tok-bob" ? "true\n" : "false\n"));
    const s = await sync(io, ["alice", "bob"]);
    expect(s.projects[0]).toMatchObject({ ok: true, actor: "bob", invited: ["carol"] });
  });

  it("fails closed: an unreadable or empty member list, or one without this machine's accounts, changes nothing", async () => {
    for (const io of [
      github({ direct: "alice\nbob\nmallory\n" }).on(`gh api repos/${HIVE}/collaborators`, out("", 1, "HTTP 502")),
      github({ members: "", direct: "alice\nmallory\n" }),
      github({ members: "zed\n", direct: "alice\nmallory\n" }),
      github({ direct: "alice\nmallory\n" }).on(`gh api repos/${HIVE}/invitations`, out("", 1, "HTTP 403: Must have admin rights")),
    ]) {
      const s = await sync(io);
      expect(writes(io)).toEqual([]);
      expect(s.projects[0]!.ok).toBe(false);
    }
  });

  it("reports a refused change as a FAIL with GitHub's reason", async () => {
    const io = github({ direct: "alice\nbob\nmallory\n" }).on("gh api -X DELETE", out("", 1, "HTTP 403: Must have admin rights to Repository."));
    const s = await sync(io);
    expect(s.projects[0]).toMatchObject({ ok: false });
    expect(s.projects[0]!.detail).toMatch(/could not remove mallory: HTTP 403/);
  });
});

describe("P08", () => {
  const file = (at: number, okay = true): AccessFile => ({ version: 1, at, projects: [{ repo: PROJ, ok: okay, detail: okay ? "fine" : "no admin", actor: null, invited: [], removed: [], withdrawn: [] }] });
  const check = (o: Partial<Parameters<typeof accessCheck>[0]>) =>
    accessCheck({ hive: HIVE, repo: PROJ, machineId: "m-1", live: live("m-1", o.now ?? 1000), access: ok(file(1000)), now: 1000, ...o });

  it("passes on the TM's machine when the last sync matched", () => expect(check({}).status).toBe("PASS"));
  it("fails with the sync's reason", () => expect(check({ access: ok(file(1000, false)) })).toMatchObject({ status: "FAIL", detail: "no admin" }));
  it("fails when the sync went stale", () => expect(check({ now: 1000 + ACCESS_STALE_MS }).status).toBe("FAIL"));
  it("is UNKNOWN on a live state too old to say who the TM is (#679)", () =>
    expect(check({ live: live("m-1", 1000), now: 1000 + TM_FRESH_MS + 1 }).status).toBe("UNKNOWN"));
  it("is UNKNOWN with no sync yet, or no live state", () => {
    expect(check({ access: err("no access sync yet") }).status).toBe("UNKNOWN");
    expect(check({ live: null }).status).toBe("UNKNOWN");
  });
  it("fails when the hub has no TM", () => expect(check({ live: { tm: null, receivedAt: 0 } }).status).toBe("FAIL"));
  it("passes on another machine: the TM's machine owns it", () => expect(check({ machineId: "m-9", access: err("none") }).status).toBe("PASS"));
});

describe("daemon tick", () => {
  const opts = { release: "v2.0.0", bootTarget: { node: "/n", cli: "/c", logFile: "/l" }, launchers: [], coexist: false };

  it("syncs on the TM's machine at most every ACCESS_REFRESH_MS, and reports a change as an action", async () => {
    const io = github({ members: "alice\nbob\ncarol\n" });
    const s = await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(s.actions).toContain(`access ${PROJ}: collaborators match 3 members (as alice); invited carol`);
    expect(s.results.find((r) => r.id === "P08")?.status).toBe("PASS");
    expect(accessDue(io, P, HIVE)).toBe(false);
    const before = writes(io).length;
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now()) });
    expect(writes(io).length).toBe(before);
    io.setNow(io.now() + ACCESS_REFRESH_MS);
    expect(accessDue(io, P, HIVE)).toBe(true);
  });

  it("does not sync on the TM's machine once the hub's word is old (#679)", async () => {
    const io = github({ members: "alice\nbob\ncarol\n" });
    await tick(io, P, { ...opts, live: async () => live("m-1", io.now() - TM_FRESH_MS - 1) });
    expect(writes(io)).toEqual([]);
    expect(accessDue(io, P, HIVE)).toBe(true);
  });

  it("does not sync on a machine that is not the TM's", async () => {
    const io = github({ members: "alice\nbob\ncarol\n" });
    const s = await tick(io, P, { ...opts, live: async () => live("m-2", io.now()) });
    expect(writes(io)).toEqual([]);
    expect(io.calls.some((c) => c.includes("affiliation=direct"))).toBe(false);
    expect(s.results.find((r) => r.id === "P08")).toMatchObject({ status: "PASS", detail: "synced on alice's machine" });
  });
});
