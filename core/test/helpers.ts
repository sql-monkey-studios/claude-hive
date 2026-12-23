import { join } from "node:path";
import { fakeIo, out, type FakeIo } from "../src/io/fake.js";
import { paths } from "../src/paths.js";
import { USAGE_URL } from "../src/usage.js";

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
    [join(dir, "hive.json")]: JSON.stringify({ name: "Acme", hubUrl: "https://hub.example", release: "v2.0.0", autoUpgrade: false, atlas: true }),
    [join(dir, "projects.json")]: JSON.stringify([{ repo: PROJ }]),
    [join(dir, "accounts", "alice.json")]: JSON.stringify({ succession: 1 }),
    ...over,
  };
}

/** Atlas as an organization syncs it into alice's Claude config dir (check A08): a healthy machine has it */
export const SYNCED_ATLAS_SKILL = `${HOME}/.claude/plugins/synced/org_1/atlas/skills/atlas-implement/SKILL.md`;

/** the member plugin as `hive install` or an upgrade leaves it in alice's Claude config dir (check A09): a healthy machine has it, at this version */
export const MEMBER_PLUGIN_FILE = `${HOME}/.claude/plugins/installed_plugins.json`;
export const memberPluginInstalled = (version: string) => JSON.stringify({ version: 2, plugins: { "hive-member@hive-members": [{ scope: "user", version }] } });

/** a machine with no old system and a healthy git/gh world; tests override single answers with longer prefixes */
export function world(files: Record<string, string> = {}): FakeIo {
  const io = fakeIo({ home: HOME, files: { [P.machineFile]: machineJson(), [SYNCED_ATLAS_SKILL]: "", [MEMBER_PLUGIN_FILE]: memberPluginInstalled("2.0.0"), ...files } });
  io.on("screen -ls", out("No Sockets found", 1))
    .on("crontab -l", out("", 1, "crontab: no crontab for me"))
    .on("launchctl list", out("PID\tStatus\tLabel\n-\t0\tdev.claude-hive.daemon\n"))
    .on("gh auth status", out("github.com\n  ✓ Logged in to github.com account alice (keyring)\n"))
    .on("gh auth token --user alice", out("tok-alice\n"))
    .on("gh api repos/acme/acme-hive", out("{}"))
    .on("gh api repos/sql-monkey-studios/claude-hive/git/ref/tags/", out("{}"))
    .on(`gh api repos/${PROJ} --jq .permissions.push`, out("true\n"))
    .on(`gh api repos/${PROJ}/labels`, out("review-passed\nreview-blocked\nconflict-risk\nverifying\nclaimed-by-human\nbug\n"))
    .on("gh api graphql", out(JSON.stringify(graphqlRepo())))
    .on("git -C", (args) => {
      const cmd = args.slice(2).join(" ");
      if (cmd.startsWith("symbolic-ref")) return out("origin/main\n");
      if (cmd.startsWith("branch --show-current")) return out("main\n");
      if (cmd.startsWith("status")) return out("");
      if (cmd.startsWith("rev-parse")) return out("abc1234def\n");
      if (cmd.startsWith("ls-tree")) return out("README.md\n.atlas/manifest.json\n");
      if (cmd.startsWith("show ")) return out(JSON.stringify({ guardrails_mode: "off", human_only_states: ["ready-for-human", "closed"] }));
      return out("");
    })
    // a signed-in Claude Code login, the usage endpoint and a calm machine (usage and pace, #333)
    .on("security find-generic-password", out(claudeCreds()))
    .on(`HTTP GET ${USAGE_URL}`, out(usageBody()))
    .on("sysctl -n vm.loadavg", out("{ 1.10 1.20 1.30 }\n8\n60\n"))
    .on("pmset -g therm", out("Note: No thermal warning level has been recorded\n"))
    .on("gh repo clone", (args) => {
      io.mkdirp(join(args[3]!, ".git"));
      return out("");
    });
  return io;
}

export interface FakePr {
  number: number;
  closes?: number[];
  fork?: boolean;
  createdAt?: string;
  labels?: string[];
  isDraft?: boolean;
  author?: string;
  updatedAt?: string;
  headRef?: string;
  mergeable?: string;
  checks?: { name: string; status: string; conclusion: string | null; startedAt?: string | null; completedAt?: string | null; workflow?: string }[];
  /** when it was last marked ready for review, after being a draft */
  readiedAt?: string;
  /** when review-passed went on (a labeled event); the label itself is in `labels` */
  reviewPassedAt?: string;
  /** when review-blocked went on (a labeled event) */
  reviewBlockedAt?: string;
  /** the head commit's committedDate */
  headCommittedAt?: string;
  /** when the head commit's check suites were opened */
  checkSuitesAt?: string[];
  /** the PR's comments, as the `[HIVE-REVIEW]` read sees them */
  comments?: { body: string; createdAt: string }[];
  lastComment?: { author: string; updatedAt: string };
}

export interface FakeMerged {
  number: number;
  mergedAt: string;
  labels?: string[];
  author?: string;
  mergedBy?: string;
  baseRef?: string;
}

/** a GitHub GraphQL answer for one repository page */
export function graphqlRepo(o: { mainState?: string | null; prs?: FakePr[]; issues?: { number: number; body?: string; labels?: string[]; assignees?: string[]; updatedAt?: string; lastComment?: { author: string; updatedAt: string }; handovers?: { author: string; body: string }[] }[]; morePrs?: boolean; merged?: FakeMerged[] } = {}) {
  return {
    data: {
      repository: {
        nameWithOwner: "acme/game-renamed",
        defaultBranchRef: { name: "main", target: { oid: "abc1234def", statusCheckRollup: o.mainState === null ? null : { state: o.mainState ?? "SUCCESS" } } },
        pullRequests: {
          pageInfo: { hasNextPage: !!o.morePrs, endCursor: o.morePrs ? "c1" : null },
          nodes: (o.prs ?? []).map((p) => ({
            number: p.number,
            title: `PR ${p.number}`,
            isDraft: !!p.isDraft,
            createdAt: p.createdAt ?? "2026-12-04T11:00:00Z",
            updatedAt: p.updatedAt ?? p.createdAt ?? "2026-12-04T11:00:00Z",
            headRefName: p.headRef ?? `b${p.number}`,
            baseRefName: "main",
            mergeable: p.mergeable ?? "MERGEABLE",
            reviewDecision: null,
            author: { login: p.author ?? "alice" },
            labels: { nodes: (p.labels ?? []).map((name) => ({ name })) },
            isCrossRepository: !!p.fork,
            labeledEvents: { nodes: [["review-passed", p.reviewPassedAt], ["review-blocked", p.reviewBlockedAt]].flatMap(([name, createdAt]) => (createdAt ? [{ createdAt, label: { name } }] : [])) },
            readied: { nodes: p.readiedAt ? [{ createdAt: p.readiedAt }] : [] },
            reviewMarks: { nodes: p.comments ?? [] },
            closingIssuesReferences: { nodes: (p.closes ?? []).map((c) => ({ number: c, repository: { nameWithOwner: "acme/game-renamed" } })) },
            comments: { nodes: p.lastComment ? [{ author: { login: p.lastComment.author }, updatedAt: p.lastComment.updatedAt }] : [] },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: `sha${p.number}`,
                    committedDate: p.headCommittedAt ?? null,
                    checkSuites: { nodes: (p.checkSuitesAt ?? []).map((createdAt) => ({ createdAt })) },
                    statusCheckRollup: {
                      state: "SUCCESS",
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: (p.checks ?? []).map(({ workflow, ...c }) => ({
                          __typename: "CheckRun", ...c, ...(workflow ? { checkSuite: { workflowRun: { workflow: { databaseId: Number(workflow) } } } } : {}),
                        })),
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
            body: i.body ?? "",
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: i.updatedAt ?? "2026-12-01T00:00:00Z",
            labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
            assignees: { nodes: (i.assignees ?? []).map((login) => ({ login })) },
            comments: { nodes: i.lastComment ? [{ author: { login: i.lastComment.author }, updatedAt: i.lastComment.updatedAt }] : [] },
            handovers: { nodes: (i.handovers ?? []).map((h) => ({ author: { login: h.author }, body: h.body })) },
          })),
        },
        merged: {
          nodes: (o.merged ?? []).map((m) => ({
            number: m.number,
            mergedAt: m.mergedAt,
            baseRefName: m.baseRef ?? "main",
            author: { login: m.author ?? "alice" },
            mergedBy: { login: m.mergedBy ?? "tm" },
            labels: { nodes: (m.labels ?? []).map((name) => ({ name })) },
          })),
        },
      },
    },
  };
}

/** Claude Code's stored login, as the keychain or .credentials.json holds it */
export function claudeCreds(o: { token?: string; expiresAt?: number; signInEnds?: number } = {}) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: o.token ?? "sk-ant-oat-SECRET",
      refreshToken: "sk-ant-ort-REFRESH",
      expiresAt: o.expiresAt ?? Date.UTC(2026, 11, 5),
      // the sign-in's end (check A07): the refresh token's expiry, far ahead unless a test says otherwise
      refreshTokenExpiresAt: o.signInEnds ?? Date.UTC(2027, 0, 15),
    },
  });
}

/** the usage endpoint's answer: utilization and resets_at as the endpoint writes them (ISO with fractions and an offset) */
export function usageBody(o: { five?: number | null; week?: number | null; r5?: string | null; r7?: string | null } = {}) {
  return JSON.stringify({
    five_hour: { utilization: o.five === undefined ? 42.7 : o.five, resets_at: o.r5 === undefined ? "2026-12-04T14:00:00.123456+00:00" : o.r5 },
    seven_day: { utilization: o.week === undefined ? 30 : o.week, resets_at: o.r7 === undefined ? "2026-12-08T09:00:00.5+00:00" : o.r7 },
    seven_day_opus: null,
  });
}
