import { join } from "node:path";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { paths } from "../src/paths.js";

export const HOME = "/home/me";
export const P = paths(HOME);
export const HIVE = "acme/acme-hive";
export const PROJ = "acme/game";

export function machineJson(hives = [HIVE]) {
  return JSON.stringify({ version: 1, machineId: "m-1", accounts: [{ login: "alice", claudeConfigDir: "~/.claude", hives }] });
}

export function hiveFiles(over: Record<string, string> = {}): Record<string, string> {
  const dir = P.config(HIVE);
  return {
    [join(dir, ".git", "HEAD")]: "ref: refs/heads/main",
    [join(dir, "hive.json")]: JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false }),
    [join(dir, "projects.json")]: JSON.stringify([{ repo: PROJ }]),
    [join(dir, "accounts", "alice.json")]: JSON.stringify({ succession: 1 }),
    ...over,
  };
}

/** a machine with no old system and a healthy git/gh world; tests override single answers with longer prefixes */
export function world(files: Record<string, string> = {}): FakeIo {
  const io = fakeIo({ home: HOME, files: { [P.machineFile]: machineJson(), ...files } });
  io.on("screen -ls", out("No Sockets found", 1))
    .on("crontab -l", out("", 1, "crontab: no crontab for me"))
    .on("launchctl list", out("PID\tStatus\tLabel\n-\t0\tdev.claude-hive.daemon\n"))
    .on("gh auth status", out("github.com\n  ✓ Logged in to github.com account alice (keyring)\n"))
    .on("gh auth token --user alice", out("tok-alice\n"))
    .on("gh api repos/acme/acme-hive", out("{}"))
    .on("gh api repos/tkneeland/claude-hive/git/ref/tags/", out("{}"))
    .on(`gh api repos/${PROJ} --jq .permissions.push`, out("true\n"))
    .on(`gh api repos/${PROJ}/labels`, out("review-passed\nreview-blocked\nconflict-risk\nbug\n"))
    .on("gh api graphql", out(JSON.stringify(graphqlRepo())))
    .on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("status")) return out("");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      return out("");
    })
    .on("gh repo clone", (args) => {
      io.mkdirp(join(args[3]!, ".git"));
      return out("");
    });
  return io;
}

export interface FakePr {
  number: number;
  createdAt?: string;
  labels?: string[];
  isDraft?: boolean;
  author?: string;
  checks?: { name: string; status: string; conclusion: string | null }[];
}

/** a GitHub GraphQL answer for one repository page */
export function graphqlRepo(o: { mainState?: string | null; prs?: FakePr[]; issues?: { number: number; labels?: string[] }[]; morePrs?: boolean } = {}) {
  return {
    data: {
      repository: {
        defaultBranchRef: { name: "main", target: { oid: "abc1234def", statusCheckRollup: o.mainState === null ? null : { state: o.mainState ?? "SUCCESS" } } },
        pullRequests: {
          pageInfo: { hasNextPage: !!o.morePrs, endCursor: o.morePrs ? "c1" : null },
          nodes: (o.prs ?? []).map((p) => ({
            number: p.number,
            title: `PR ${p.number}`,
            isDraft: !!p.isDraft,
            createdAt: p.createdAt ?? "2026-12-04T11:00:00Z",
            updatedAt: p.createdAt ?? "2026-12-04T11:00:00Z",
            headRefName: `b${p.number}`,
            baseRefName: "main",
            mergeable: "MERGEABLE",
            reviewDecision: null,
            author: { login: p.author ?? "alice" },
            labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: `sha${p.number}`,
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: (p.checks ?? []).map((c) => ({ __typename: "CheckRun", ...c })),
                      },
                    },
                  },
                },
              ],
            },
          })),
        },
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: (o.issues ?? []).map((i) => ({
            number: i.number,
            title: `I ${i.number}`,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
            labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
            assignees: { nodes: [] },
          })),
        },
      },
    },
  };
}
