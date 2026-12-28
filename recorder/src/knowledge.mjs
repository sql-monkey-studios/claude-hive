// What the bot may look things up in when it answers in a call (#635): the checkouts of the studio's PUBLIC repos on this
// computer, their open tickets and their latest commits. Everyone in the voice channel hears an answer, so a repo GitHub does not
// report as public is left out, and so is one whose visibility cannot be read. Read-only: git and gh lookups, nothing written
// but the bot's own temp folder.
import { execFile as nodeExecFile } from "node:child_process";
import { mkdir, readdir as nodeReaddir, rename, rm, writeFile as nodeWriteFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const RUN_MS = 20_000;
const MAX_TICKETS = 500;
const MAX_BODY = 4_000;
const COMMITS = 40;
/** tickets and commits are read again when they are older than this */
export const REFRESH_MS = 5 * 60_000;

const messageOf = (e) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

export const makeRun = (exec = nodeExecFile) => (bin, args) =>
  new Promise((resolve, reject) => {
    exec(bin, args, { timeout: RUN_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });

/** every checkout the hive keeps on this computer: ~/.claude-hive/hives/<hive>/projects/<repo>, on main and kept up to date */
export async function hiveCheckouts({ home = homedir(), readdir = nodeReaddir } = {}) {
  const root = join(home, ".claude-hive", "hives");
  const list = (dir) => readdir(dir).catch(() => []);
  const out = [];
  for (const hive of await list(root)) for (const p of await list(join(root, hive, "projects"))) if (!p.startsWith(".")) out.push(join(root, hive, "projects", p));
  return out;
}

const REMOTE = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;

/** the checkouts whose repo is public: [{dir, repo: "owner/name", name}], one per repo */
export async function publicRepos({ dirs, run = makeRun(), log = () => {} }) {
  const seen = await Promise.all(
    dirs.map(async (dir) => {
      try {
        const slug = REMOTE.exec((await run("git", ["-C", dir, "remote", "get-url", "origin"])).trim())?.[1];
        if (!slug) return { dir, why: "it is not a GitHub checkout" };
        const r = JSON.parse(await run("gh", ["repo", "view", slug, "--json", "nameWithOwner,visibility"]));
        if (r.visibility !== "PUBLIC") return { dir, why: "the repo is not public" };
        return { dir, repo: r.nameWithOwner, name: r.nameWithOwner.split("/")[1] };
      } catch (e) {
        return { dir, why: messageOf(e) };
      }
    }),
  );
  for (const s of seen) if (s.why) log(`the bot cannot use ${s.dir}: ${s.why}`);
  return seen.filter((s, i) => s.repo && seen.findIndex((o) => o.repo === s.repo) === i);
}

/** the commit GitHub's main was at when `checkout` last fetched */
const mainOf = async (checkout, run) => {
  const at = (ref) => run("git", ["-C", checkout, "rev-parse", "--verify", ref]);
  return (await at("origin/HEAD").catch(() => at("origin/main"))).trim();
};

/** on Windows the system's own tar: the one Git brings takes "C:\\..." for a file on another computer */
export const tarCommand = (platform = process.platform, env = process.env) => (platform === "win32" ? join(env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar");

/** `copy.dir` becomes the files of `ref`; made beside it first, so that it is never half there */
export async function copyCode(copy, ref, run = makeRun()) {
  const next = `${copy.dir}.next`;
  const tar = `${copy.dir}.tar`;
  await rm(next, { recursive: true, force: true });
  await mkdir(next, { recursive: true });
  await run("git", ["-C", copy.checkout, "archive", "--format=tar", "-o", tar, ref]);
  await run(tarCommand(), ["-xf", tar, "-C", next]);
  await rm(tar, { force: true });
  await rm(copy.dir, { recursive: true, force: true });
  await rename(next, copy.dir);
}

/**
 * A copy of each repo's main branch as it is on GitHub, in `dir`: a checkout also has files that were never committed (Godot's
 * export passwords, notes, unpushed work), and the bot must not be able to read those out. Returns the repos with `dir` now the
 * copy, `checkout` the original and `ref` what was copied; one that cannot be copied is left out and logged.
 */
export async function committedCopies({ repos, dir, run = makeRun(), log = () => {} }) {
  const copies = await Promise.all(
    repos.map(async (r) => {
      try {
        const copy = { ...r, dir: join(dir, "code", r.repo.replace("/", "__")), checkout: r.dir, ref: await mainOf(r.dir, run) };
        await copyCode(copy, copy.ref, run);
        return copy;
      } catch (e) {
        log(`the bot cannot read the code of ${r.name}: ${messageOf(e)}`);
        return null;
      }
    }),
  );
  return copies.filter(Boolean);
}

const PRIORITIES = ["critical", "high", "medium", "low"];
const rank = (t) => (t.priority ? PRIORITIES.indexOf(t.priority) : PRIORITIES.indexOf("medium"));

/** an open ticket the team has taken on: anyone can file a needs-triage one on a public repo */
const isTicket = (labels) => !labels.includes("epic") && !labels.includes("needs-triage");

/**
 * The tickets and commits of `repos`, kept for REFRESH_MS. `summary()` is the text every question carries (totals and titles);
 * the ticket texts and the commits are files in `dir`, for the bot to look in.
 */
export function makeProjectFacts({ repos, dir, run = makeRun(), recopy = async () => {}, writeFile = nodeWriteFile, now = Date.now, log = () => {} }) {
  let text = "The ticket list is not available right now.";
  let readAt = -Infinity;
  let reading = null;
  let timer = null;
  // repo -> what was last read of it: a failed read keeps it
  const ticketsOf = new Map();
  const commitsOf = new Map();

  async function read() {
    const failed = [];
    await Promise.all(
      repos.map(async (r) => {
        const { repo, name, checkout } = r;
        try {
          const list = JSON.parse(await run("gh", ["issue", "list", "-R", repo, "--state", "open", "--limit", String(MAX_TICKETS), "--json", "number,title,body,labels,assignees"]));
          const tickets = [];
          for (const t of list) {
            const labels = t.labels.map((l) => l.name);
            if (isTicket(labels)) tickets.push({ name, number: t.number, title: t.title, priority: PRIORITIES.find((p) => labels.includes(p)) ?? null, labels, who: t.assignees.map((a) => a.login), body: String(t.body ?? "").slice(0, MAX_BODY) });
          }
          ticketsOf.set(repo, tickets);
        } catch (e) {
          if (!ticketsOf.has(repo)) failed.push(name);
          log(`could not read the tickets of ${repo}: ${messageOf(e)}`);
        }
        try {
          // the hive keeps the checkout up to date: what was merged during the call is seen too
          const ref = await mainOf(checkout, run);
          if (ref !== r.ref) {
            await recopy(r, ref);
            r.ref = ref;
          }
          commitsOf.set(repo, `# ${name}\n${await run("git", ["-C", checkout, "log", ref, `-${COMMITS}`, "--date=short", "--format=%h %ad %an: %s"])}`);
        } catch (e) {
          log(`could not read the newest code and commits of ${repo}: ${messageOf(e)}`);
        }
      }),
    );
    const tickets = [...ticketsOf.values()].flat();
    tickets.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.number - b.number);
    await writeFile(join(dir, "tickets.md"), tickets.map((t) => `# ${t.name}#${t.number} [${t.priority ?? "no priority"}] ${t.title}\nlabels: ${t.labels.join(", ")}\nassigned: ${t.who.join(", ") || "nobody"}\n\n${t.body}\n`).join("\n"));
    await writeFile(join(dir, "commits.md"), [...commitsOf.values()].sort().join("\n"));
    const count = (p) => tickets.filter((t) => t.priority === p).length;
    text = [
      `${tickets.length} open tickets: ${PRIORITIES.map((p) => `${count(p)} ${p}`).join(", ")}, ${count(null)} with no priority.`,
      ...(failed.length ? [`The tickets of ${failed.join(", ")} could not be read, so say that totals are incomplete.`] : []),
      ...tickets.map((t) => `- ${t.name}#${t.number} [${t.priority ?? "no priority"}] ${t.title.replace(/\s+/g, " ").slice(0, 120)}`),
    ].join("\n");
    readAt = now();
  }

  const refresh = () => (reading ??= read().catch((e) => log(`could not read the projects' tickets: ${messageOf(e)}`)).finally(() => (reading = null)));
  return {
    refresh,
    /** read now and every REFRESH_MS, so that the first question after a long talk is not answered from an old list */
    start() {
      void refresh();
      timer = setInterval(() => void refresh(), REFRESH_MS);
      timer.unref?.();
    },
    stop: () => clearInterval(timer),
    /** never waits: an old list is used while a new one is read */
    summary() {
      if (now() - readAt > REFRESH_MS) void refresh();
      return text;
    },
  };
}
