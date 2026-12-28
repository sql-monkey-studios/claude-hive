// The hive plugin's guard hook (#330): what a hive session is refused, and what it must still be able to do.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { guard, type ToolCall } from "../src/plugin/guard.js";
import { PLUGIN_GUARD } from "../src/session.js";
import { reviewedHead } from "../src/tracker.js";

const HIVE = "/home/a/.claude-hive/hives/acme__acme-hive";
const bash = (command: string, cwd = HIVE): ToolCall => ({ tool_name: "Bash", tool_input: { command }, cwd });
const edit = (file_path: string, cwd = HIVE): ToolCall => ({ tool_name: "Edit", tool_input: { file_path }, cwd });

describe("guard: refused", () => {
  it.each([
    ["a question menu", { tool_name: "AskUserQuestion", tool_input: {} }, /headless/],
    ["gh pr merge", bash("gh pr merge 12 --squash"), /merger merges/],
    ["gh pr merge after another command", bash("gh pr view 12 && gh pr merge 12"), /merger merges/],
    ["a push to main", bash("git push origin main"), /default branch/],
    ["a push to master by refspec", bash("git push origin HEAD:refs/heads/master"), /default branch/],
    ["a force push to main", bash("git push -f origin +main"), /default branch/],
    ["a mirror push", bash("git push --mirror"), /--all or --mirror/],
    ["a checkout in a project's main checkout (-C)", bash("git -C projects/acme__game checkout -b x"), /main checkout/],
    ["a commit in a project's checkout (cd)", bash("cd projects/acme__game && git add -A && git commit -m x"), /main checkout/],
    ["a pull in a project's checkout (subshell)", bash("(cd projects/acme__game; git pull)"), /main checkout/],
    ["a reset with the session already in the checkout", bash("git reset --hard origin/main", `${HIVE}/projects/acme__game`), /main checkout/],
    ["gh pr checkout in a project's checkout", bash("gh pr checkout 12", `${HIVE}/projects/acme__game`), /worktree/],
    ["an edit in a project's checkout", edit("projects/acme__game/src/a.ts"), /main checkout/],
    ["an absolute write in a project's checkout", { tool_name: "Write", tool_input: { file_path: `${HIVE}/projects/acme__game/a.ts`, content: "" }, cwd: HIVE }, /main checkout/],
    ["an edit in the config repo", edit(`${HIVE}/config/hive.json`), /through the hub/],
    ["a commit in the config repo", bash("git -C config commit -am x"), /through the hub/],
    // #417: match3#245 merged past a guard that knew gh pr merge only as a command's first words
    ["gh with a repo flag before pr merge", bash("gh -R tkneeland/match3 pr merge 245 --squash"), /merger merges/],
    ["gh with a long flag and value before pr merge", bash("gh --repo tkneeland/match3 pr merge 245"), /merger merges/],
    ["an env prefix", bash("GH_REPO=tkneeland/match3 gh pr merge 245"), /merger merges/],
    ["env gh", bash("env GH_TOKEN=x gh pr merge 245"), /merger merges/],
    ["a full path to gh", bash("/opt/homebrew/bin/gh pr merge 245 --admin"), /merger merges/],
    ["bash -c", bash(`bash -c 'gh pr merge 245'`), /merger merges/],
    ["sh -c with double quotes", bash(`sh -c "cd x && gh pr merge 245"`), /merger merges/],
    ["eval", bash(`eval "gh pr merge 245"`), /merger merges/],
    ["command substitution", bash("echo $(gh pr merge 245)"), /merger merges/],
    ["backticks", bash("echo `gh pr merge 245`"), /merger merges/],
    ["xargs", bash("echo 245 | xargs gh pr merge"), /merger merges/],
    ["auto-merge", bash("gh pr merge 245 --auto --squash"), /merger merges/],
    ["an alias that merges", bash("gh alias set m 'pr merge'"), /merger merges/],
    ["the REST merge API", bash("gh api -X PUT repos/tkneeland/match3/pulls/245/merge"), /merger merges/],
    ["the REST merge API with flags first", bash("gh api --method PUT /repos/o/r/pulls/245/merge -f merge_method=squash"), /merger merges/],
    ["curl on the merge API", bash("curl -X PUT -H 'Authorization: token x' https://api.github.com/repos/o/r/pulls/245/merge"), /merger merges/],
    ["GraphQL mergePullRequest", bash(`gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`), /merger merges/],
    ["GraphQL auto-merge", bash(`gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }'`), /merger merges/],
    ["Windows gh.exe", bash(`"C:\\Program Files\\GitHub CLI\\gh.exe" pr merge 245`), /merger merges/],
    ["the PowerShell tool", { tool_name: "PowerShell", tool_input: { command: "gh pr merge 245 --squash" }, cwd: HIVE }, /merger merges/],
    ["PowerShell Invoke-RestMethod", { tool_name: "PowerShell", tool_input: { command: "Invoke-RestMethod -Method Put https://api.github.com/repos/o/r/pulls/245/merge" }, cwd: HIVE }, /merger merges/],
    ["a git push to main from PowerShell", { tool_name: "PowerShell", tool_input: { command: "git push origin main" }, cwd: HIVE }, /default branch/],
    // #564: a person's decisions are answered from their own terminal, never from a hive session
    ["hive decide", bash("hive decide 12 --project acme/game --yes"), /person's to make/],
    ["the cli's decide", bash("node ~/.claude-hive/current/core/dist/cli.js decide 12 --project acme/game --yes"), /person's to make/],
    ["decide after another command", bash("cd x && hive decide 12 --project o/r --approve"), /person's to make/],
    ["decide read through bash -c, env and a quoted path", bash(`bash -c 'env X=1 "/usr/local/bin/hive" decide 12 --yes'`), /person's to make/],
    ["decide through xargs", bash("echo 12 | xargs hive decide --yes"), /person's to make/],
    // bash drops quotes and backslashes before it runs the words
    ["decide with a backslash inside the word", bash(String.raw`hive de\cide 12 --project acme/game --yes`), /person's to make/],
    ["decide with an empty quote pair inside the word", bash(`hive de""cide 12 --project acme/game --yes`), /person's to make/],
    ["decide with a quoted part of the word", bash(`hive "dec"ide 12 --project acme/game --yes`), /person's to make/],
    ["decide with a quoted hive", bash(`"hi"ve decide 12 --project acme/game --yes`), /person's to make/],
    ["decide with a backslash-newline inside the word", bash("hive dec\\\nide 12 --yes"), /person's to make/],
    ["the GitHub MCP merge tool", { tool_name: "mcp__plugin_github_github__merge_pull_request", tool_input: { pullNumber: 245 } }, /merger merges/],
    ["another server's PR merge tool", { tool_name: "mcp__github__mergePullRequest", tool_input: {} }, /merger merges/],
  ])("%s", (_what, call, why) => {
    expect(guard(call as ToolCall, HIVE)).toMatch(why);
  });
});

describe("guard: allowed", () => {
  it.each([
    ["fetch in a project's checkout", bash("git -C projects/acme__game fetch origin")],
    ["a worktree from a project's checkout", bash(`git -C projects/acme__game worktree add "$PWD/work/alice/acme__game/12" -b fix/issue-12-x origin/main`)],
    ["work in a worktree", bash("cd work/alice/acme__game/12 && git add -A && git commit -m fix && git push -u origin fix/issue-12-x")],
    ["a force push of a feature branch after a rebase", bash("git push --force-with-lease origin fix/issue-12-x", `${HIVE}/work/alice/acme__game/12`)],
    ["reading a project's checkout", bash("git -C projects/acme__game log --oneline -5")],
    ["an edit in a worktree", edit("work/alice/acme__game/12/src/a.ts")],
    ["an edit outside the hive folder", edit("/tmp/notes.md")],
    ["gh pr view and labels", bash("gh pr edit 12 --add-label review-passed")],
    ["a word 'projects' that is not the folder", bash("git commit -m 'update projects list'", `${HIVE}/work/alice/acme__game/12`)],
    // #417: what a session still does around PRs
    ["gh pr view, checks and diff", bash("gh pr view 245 -R o/r --json labels && gh pr checks 245 && gh pr diff 245")],
    ["reading a PR through the API", bash("gh api repos/o/r/pulls/245 --jq .merged")],
    ["listing merged PRs", bash("gh pr list --state merged -R o/r")],
    ["merging main into a ticket branch", bash("git merge origin/main", `${HIVE}/work/alice/acme__game/12`)],
    ["a branch named after the merger", bash("git checkout -b 12-pr-merger-fix", `${HIVE}/work/alice/acme__game/12`)],
    ["a body from a file", bash("gh pr comment 245 --body-file /tmp/body.md")],
    ["a non-merge MCP tool", { tool_name: "mcp__plugin_github_github__get_pull_request", tool_input: {} }],
    ["an MCP merge tool that is not about PRs", { tool_name: "mcp__pdf__merge_pdfs", tool_input: {} }],
    ["hive decisions (read-only)", bash("hive decisions --project acme/game --json")],
    ["the cli's decisions", bash("node ~/.claude-hive/current/core/dist/cli.js decisions --item 12")],
    ["PowerShell reading", { tool_name: "PowerShell", tool_input: { command: "gh pr view 245" }, cwd: HIVE }],
  ])("%s", (_what, call) => {
    expect(guard(call, HIVE)).toBeNull();
  });
});

describe("the plugin as shipped", () => {
  const core = join(dirname(fileURLToPath(import.meta.url)), "..");
  const plugin = join(core, "plugin");

  it("its hook runs the guard file the session runner checks for, on every tool the guard judges", () => {
    const hooks = JSON.parse(readFileSync(join(plugin, "hooks/hooks.json"), "utf8"));
    const entry = hooks.hooks.PreToolUse[0];
    expect(entry.hooks[0].command).toBe(`node "\${CLAUDE_PLUGIN_ROOT}/${PLUGIN_GUARD}"`);
    for (const tool of ["Bash", "PowerShell", "AskUserQuestion", "Edit", "Write", "MultiEdit", "NotebookEdit"]) expect(entry.matcher.split("|")).toContain(tool);
    // #417: MCP merge tools reach the guard; other MCP calls do not pay for a node start
    const m = new RegExp(`^(?:${entry.matcher})$`);
    expect(m.test("mcp__plugin_github_github__merge_pull_request")).toBe(true);
    expect(m.test("mcp__github__mergePullRequest")).toBe(true);
    expect(m.test("mcp__plugin_github_github__get_pull_request")).toBe(false);
  });

  it("has the rules and the three skills, each with a name and a description", () => {
    expect(readFileSync(join(plugin, "rules/hive.md"), "utf8")).toMatch(/^# Claude Hive rules/);
    for (const s of ["hive-ticket", "hive-review", "hive-triage"]) {
      const md = readFileSync(join(plugin, "skills", s, "SKILL.md"), "utf8");
      expect(md).toMatch(new RegExp(`^---\\nname: ${s}\\ndescription: .+\\n---\\n`));
    }
  });

  // #420: a branch name without a / can match a `*` protection rule, which refuses every push after the first.
  it("hive-ticket names every branch <type>/issue-<n>-<slug>", () => {
    const md = readFileSync(join(plugin, "skills/hive-ticket/SKILL.md"), "utf8");
    const branches = [...md.matchAll(/worktree add .* -b (\S+)/g)].map((m) => m[1]!);
    expect(branches.length).toBeGreaterThan(0);
    for (const b of branches) {
      expect(b, b).toMatch(/^<type>\/issue-<n>-<short-slug>$/);
    }
  });

  // #584: Atlas looks for .atlas/manifest.json in the current directory and its ancestors only, so a pass in the hive
  // folder stopped with ATLAS_SETUP_REQUIRED. The skill and the rules must say to cd into the worktree first.
  it("hive-ticket changes into the worktree before any /atlas-* command, and says what a project without a tracked Atlas setup does", () => {
    const md = readFileSync(join(plugin, "skills/hive-ticket/SKILL.md"), "utf8");
    const from = md.indexOf("4. **Build it**");
    const to = md.indexOf("5. **Open the PR**");
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const build = md.slice(from, to).replace(/\s+/g, " ");
    expect(build).toContain("**Change into the worktree first.**");
    expect(build).toContain("Before any `/atlas-*` command, `cd` into the worktree");
    expect(build).toContain("<hive folder>/work/<your login>/<owner>__<repo>/<n> && pwd && ls .atlas/manifest.json");
    expect(build).toContain("ATLAS_SETUP_REQUIRED");
    expect(build).not.toContain("a worker in a subagent does not inherit it");
    expect(build).toContain("the session changes into the worktree first and then starts the worker");
    expect(build).toContain("**Change back when the build is done.**");
    expect(build).toContain("`cd <hive folder>` by its absolute path before the next ticket, a new worktree (step 3) or the clean-up (step 8)");
    expect(build).toContain("build as plain mode says (session rules, section 2, item 3:");
    expect(build).toMatch(/If the `ls` finds none, run no `\/atlas-\*` command: comment on the ticket that the project has no tracked Atlas setup/);
    expect(build.indexOf("Change into the worktree first")).toBeLessThan(build.indexOf("If the `ls` finds none"));
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8").replace(/\s+/g, " ");
    expect(rules).toContain("so Atlas review and verification always run. Run it from inside the ticket's worktree");
    expect(rules).toContain("a project with no tracked `.atlas/manifest.json` is built as plain mode says");
  });

  // #547: the absence sweep runs every pass, and an absent account's PR stays open, so its note was posted every pass.
  it("hive-triage posts an absent author's PR note once, under a fixed marker it checks for first", () => {
    const md = readFileSync(join(plugin, "skills/hive-triage/SKILL.md"), "utf8");
    const sweep = md.slice(md.indexOf("## Absence sweep"), md.indexOf("## Assigning"));
    const bullet = sweep.slice(sweep.indexOf("- **An account's open PR**"));
    expect(bullet).toContain("gh pr view <n> -R <owner>/<repo> --json comments");
    expect(bullet).toMatch(/skip the PR when one already starts `\[ABSENT AUTHOR\]`/);
    expect(bullet).toMatch(/comment once, starting `\[ABSENT AUTHOR\]`/);
  });

  it("the hand-off rule carries the decision block the hub reads: its marker, its labels and a recommendation", () => {
    // the template sits inside item 9 of section 2, indented under its number
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8").replace(/^ {3}/gm, "");
    const block = /```\n(<!-- hive-decision -->\n\*\*Question:\*\* .+\n\*\*Context:\*\*\n[\s\S]*?\n\*\*Options:\*\*\n[\s\S]*?\n\*\*Recommended:\*\* .+)\n```/.exec(rules);
    expect(block, "the decision block template in rules/hive.md").not.toBeNull();
    expect(rules).toContain("A hand-off without the block is not allowed");
    for (const s of ["hive-triage", "hive-review"]) expect(readFileSync(join(plugin, "skills", s, "SKILL.md"), "utf8")).toMatch(/decision\s+block/);
  });

  // #595: a member could not answer blocks full of ticket numbers, or approve a document given only as a path
  it("#595: the rules and the triage skill say to write a block by name, with the stakes and the text to approve", () => {
    const flat = (path: string) => readFileSync(join(plugin, path), "utf8").replace(/\s+/g, " ");
    const rules = flat("rules/hive.md");
    const item = rules.slice(rules.indexOf("9. **The decision block"), rules.indexOf("10. **Settled decisions.**"));
    const skill = flat("skills/hive-triage/SKILL.md");
    const backlog = skill.slice(skill.indexOf("## Decision blocks"), skill.indexOf("## Filing"));
    for (const [where, text] of [["rules item 9", item], ["triage skill block step", backlog]] as const) {
      expect(text, where).toMatch(/name a thing by its name/i);
      expect(text, where).toMatch(/no ticket, PR, plan or question numbers/i);
      expect(text, where).toMatch(/what is at stake/i);
      expect(text, where).toMatch(/carries the text itself/i);
      expect(text, where).toMatch(/one document per question/i);
      expect(text, where).toMatch(/nothing changes under the recommended answer and no person needs to choose, do not ask/i);
    }
  });

  // #573: the panel does not ask an answered block again, so the rules and the triage skill say what to do instead
  it("#573: a hand-over after an answer takes a new block, and triage acts on answered tickets left with a person", () => {
    const flat = (path: string) => readFileSync(join(plugin, path), "utf8").replace(/\s+/g, " ");
    expect(flat("rules/hive.md")).toMatch(/never asks again a block a member has answered on the site \(handing the ticket over again takes a new block in a new comment\)/);
    expect(flat("skills/hive-triage/SKILL.md")).toMatch(/\*\*Answered but still `ready-for-human`\.\*\*/);
  });

  // #596: the rules name the one way team memory changes, so a pass with no memory section still knows it
  it("rules section 2 item 10 changes team memory only with `hive memory`, never by a PR or a commit", () => {
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8").replace(/\s+/g, " ");
    const item = rules.slice(rules.indexOf("10. **Settled decisions.**"), rules.indexOf("## 3. Tickets and labels"));
    expect(item).toContain("Change team memory only with `hive memory` (the prompt says how), never by a PR or a commit to the config repo.");
  });

  // #565: rules section 2 items 4 and 10 send every session to the settled log before it asks
  describe("the settled decisions rules (#565)", () => {
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8").replace(/\s+/g, " ");
    const section = rules.slice(rules.indexOf("10. **Settled decisions.**"), rules.indexOf("## 3. Tickets and labels"));

    it("item 4 searches the log before asking, and item 10 is the last item of section 2", () => {
      expect(section.length).toBeGreaterThan(500);
      const four = rules.slice(rules.indexOf("4. **Ask or decide.**"), rules.indexOf("5. **GitHub is the record.**"));
      expect(four).toContain("hive settled search");
      expect(four).toContain("item 10");
    });

    it("says search before asking, and what a confirmed and an unconfirmed entry mean", () => {
      for (const w of ["hive settled search", "Settled: <ref>", "**confirmed**", "**unconfirmed**", "ready-for-human", "decision block"]) expect(section, w).toContain(w);
      expect(section).toMatch(/\*\*confirmed\*\* current entry that answers it is the answer/);
      expect(section).toMatch(/\*\*unconfirmed\*\* one is only as good as its source/);
    });

    it("says to ask again only with a reason, and to cite the prior decision", () => {
      expect(section).toContain("Prior decision: <ref>");
      expect(section).toMatch(/only with a concrete reason/);
      expect(section).toMatch(/ticket's repo is private/);
    });

    it("sends text for `add` through files, picks a hive with --in and never --hive, and says every entry starts unconfirmed", () => {
      for (const w of ["hive settled add", "--question-file", "--answer-file", "<<'EOF'", "--in <owner/repo>", "--source <comment URL>"]) expect(section, w).toContain(w);
      expect(section).toMatch(/never inline/);
      expect(section).toMatch(/`--hive` is the hive-wide scope of `add`, never a way to pick a hive/);
      expect(section).toMatch(/Every entry you add stays unconfirmed \(only as good as its source; a member can delete it on the site\)/);
    });

    it("records off-hub answers before acting but never the hub's own", () => {
      expect(section).toMatch(/outside the hub/);
      expect(section).toContain("Decision (via site, <login>)");
      expect(section).toMatch(/never add them/);
      expect(section).toMatch(/Same as <ref>.*hive settled show <ref>/);
    });

    it("never edits decisions/ by hand and keeps private answers out of public repos", () => {
      expect(section).toMatch(/Never edit `decisions\/` by hand/);
      expect(section).toMatch(/public repo, cite refs, not answers from private sources/);
    });

    it("F3: two current confirmed answers: the newest wins, both are cited, an unconfirmed one never outranks a confirmed one", () => {
      expect(section).toContain("also current, older: <ref>");
      expect(section).toMatch(/the \*\*newest\*\* one \(latest `decidedOn`, then `recordedAt`\) wins/);
      expect(section).toMatch(/cite both refs/);
      expect(section).toMatch(/unconfirmed entry never outranks a confirmed one, newer or not/);
    });

    it("the newer confirmed settled entry wins over team memory", () => {
      expect(section).toMatch(/When team memory and the settled log disagree, the newer confirmed settled entry wins/);
    });
  });

  it("#565: hive-triage, hive-ticket and hive-review search the settled log before asking, and triage records a plain-comment answer", () => {
    const md = (s: string) => readFileSync(join(plugin, "skills", s, "SKILL.md"), "utf8").replace(/\s+/g, " ");
    for (const s of ["hive-triage", "hive-ticket", "hive-review"]) {
      expect(md(s), s).toContain("hive settled search");
      expect(md(s), s).toContain("Settled: <ref>");
    }
    const triage = md("hive-triage");
    expect(triage).toContain("hive settled add");
    expect(triage).toContain("--source <comment URL>");
    expect(triage).toContain("--question-file");
    expect(triage).toMatch(/before you relabel it/);
    expect(md("hive-review")).toMatch(/finding that needs a person's call/);
  });

  // #612: a re-check after review-blocked must review the whole PR again, so code pushed with the fix is reviewed too.
  it("#612: a re-check after review-blocked is a whole review of the PR again, and the old findings-only wording is gone", () => {
    const md = readFileSync(join(plugin, "skills/hive-review/SKILL.md"), "utf8").replace(/\s+/g, " ");
    expect(md).toContain("A re-check after a `review-blocked` is a whole review of the PR again");
    expect(md).toContain("Also check that each finding that blocked is fixed; a new finding is sorted by step 3 like any other.");
    expect(md).not.toContain("looks only at the findings that blocked it");
  });

  // #620: the merger merges only the commit the findings comment names, so the skill has to write it the way the gate reads it
  it("#620: hive-review writes the reviewed head the way the gate reads it, and hive.md says it must match", () => {
    const raw = readFileSync(join(plugin, "skills/hive-review/SKILL.md"), "utf8");
    const template = /^( *)\[HIVE-REVIEW\]\n\1Head: <full 40-character sha>\n/m.exec(raw);
    expect(template, "the two-line comment template").not.toBeNull();
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(reviewedHead(template![0].replace(/^ +/gm, "").replace("<full 40-character sha>", sha))).toBe(sha);
    const md = raw.replace(/\s+/g, " ");
    expect(md).toContain("git rev-parse HEAD");
    expect(md).toContain("never just change the sha");
    expect(md).toContain("If the PR already carries `review-passed`, take it off first, then add it");
    expect(md).toContain("do not edit the comment after marking");
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8").replace(/\s+/g, " ");
    expect(rules).toContain("`[HIVE-REVIEW]` comment naming the PR's current head");
    expect(rules).toContain("the merger takes off a `review-passed` its author added");
    expect(rules).not.toContain("conflict-risk work in order");
    // #624: a new base branch voids the mark too
    expect(rules).toContain("posted after the PR's base branch last changed");
    expect(md).toContain("A change of the PR's base branch voids it too");
  });

  // #689: a ticket that changes a workflow file must not go to an account whose token GitHub would refuse
  it("#689: both skills and the rules keep workflow tickets from accounts without the scope, with the [RELEASE] exception to the claim rule", () => {
    const flat = (path: string) => readFileSync(join(plugin, path), "utf8").replace(/\s+/g, " ");
    const triage = flat("skills/hive-triage/SKILL.md");
    expect(triage.slice(0, triage.indexOf("## Decision blocks"))).toMatch(/\*\*Touches\*\* list, which names the `\.github\/workflows\/` file whenever the work changes one/);
    const assigning = triage.slice(triage.indexOf("## Assigning"));
    expect(assigning).toContain("never goes to an account on this prompt's \"No workflow scope\" line, yourself included");
    expect(assigning).toContain("`ready-for-human` with a decision block asking a member to add the scope");
    expect(assigning).toContain("**Not started** (no claim, branch or PR): take it back at once");
    expect(assigning).toContain("no update for 2 hours");
    expect(assigning).toContain("`[RELEASE] <login>: no workflow scope`");
    expect(assigning).toMatch(/Never touch one labelled `claimed-by-human`, nor one whose open PR already changes the workflow file/);

    const ticket = flat("skills/hive-ticket/SKILL.md");
    expect(ticket).toContain("`[RELEASE] <your login>: no workflow scope`");
    expect(ticket).toContain("Never open a PR that leaves the workflow change out");
    // a ready PR of anyone's counts as the ticket's work, so a release drafts it (wake.ts)
    expect(ticket).toContain("`gh pr ready --undo <pr> -R <owner>/<repo>`");
    expect(assigning).toContain("`gh pr ready --undo <pr> -R <owner>/<repo>`");

    const rules = flat("rules/hive.md");
    const claims = rules.slice(rules.indexOf("- **Claims:**"), rules.indexOf("- **Human claim:**"));
    for (const [where, text] of [["hive-ticket", ticket], ["rules section 3", claims]] as const) {
      expect(text, where).toMatch(/newer comment(['’]s)? (whose )?first line starts `\[RELEASE\] <claimer's login>:`/);
      expect(text, where).toMatch(/any account in (this|the) prompt's accounts list/);
    }
    const tm = rules.slice(rules.indexOf("## 5. As the triagemaster"), rules.indexOf("## 6. The agent channel"));
    expect(tm).toContain("\"No workflow scope\"");
  });

  // #710: a member was asked whether a ticket was done and what work was left, which the hive knows better
  it("#710: a verifying ticket the hub cannot judge goes to the triagemaster, who asks a member only about a check to make now", () => {
    const flat = (path: string) => readFileSync(join(plugin, path), "utf8").replace(/\s+/g, " ");
    const rules = flat("rules/hive.md");
    const item = rules.slice(rules.indexOf("6. **Waiting on live verification:**"), rules.indexOf("7. **Hand-over.**"));
    const ticket = flat("skills/hive-ticket/SKILL.md");
    const step = ticket.slice(ticket.indexOf("7. **Waiting on live verification.**"), ticket.indexOf("8. **Clean up**"));
    for (const [where, text] of [["rules section 4 item 6", item], ["hive-ticket step 7", step]] as const) {
      expect(text, where).toContain("`needs-triage`");
      expect(text, where).toMatch(/what it waits for/);
      expect(text, where).toMatch(/never (asks|asked)/);
      expect(text, where).not.toMatch(/hands (it|the ticket) to a person|handed to a person|to a person as a|into a `ready-for-human`/);
    }
    const skill = flat("skills/hive-triage/SKILL.md");
    const triage = skill.slice(skill.indexOf("## Triage"), skill.indexOf("## Decision blocks"));
    const at = triage.indexOf("- **A `verifying` ticket the hub sent back**");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(triage.indexOf("- **Duplicate, already fixed or stale:**"));
    const bullet = triage.slice(at, triage.indexOf("- **Duplicate, already fixed or stale:**"));
    for (const w of [
      "wins over the Discord report and call-notes bullets",
      "close it, naming the evidence",
      "take off `needs-triage` only",
      "7 days",
      "names that check in plain words",
      "Does the door in the new build open when you walk up to it?",
      "\"It works\", \"It does not\" and \"Not tried yet\"",
      "Not tried yet. Try it first, then answer with what happened.",
      "so add `verifying` back and do not assign it",
      "never asks \"is it done\" or \"what work is left\"",
      "take off `verifying`, `needs-triage`, `ready-for-agent` and the assignee",
      "close it, do not assign it",
      "a `claimed-by-human` ticket keeps its assignee",
      "take off `verifying` and `needs-triage`, and keep or add `ready-for-agent`",
    ]) expect(bullet, w).toContain(w);
    expect(skill.slice(skill.indexOf("## Assigning"))).toContain("Never assign a `verifying` ticket");
  });

  it("every skill the rules name exists", () => {
    const rules = readFileSync(join(plugin, "rules/hive.md"), "utf8");
    const named = [...rules.matchAll(/claude-hive:([a-z-]+)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const s of named) expect(existsSync(join(plugin, "skills", s, "SKILL.md")), s).toBe(true);
  });

  it("the built guard refuses with exit 2, allows with exit 0, and refuses when it cannot tell", () => {
    const js = join(plugin, PLUGIN_GUARD);
    if (!existsSync(js)) {
      const b = spawnSync(process.execPath, [join(core, "node_modules/typescript/bin/tsc"), "-p", join(core, "tsconfig.json")], { encoding: "utf8" });
      if (b.status !== 0) throw new Error(`the build failed: ${b.stdout}${b.stderr}`);
    }
    const run = (input: string, env: Record<string, string | undefined> = { CLAUDE_PROJECT_DIR: HIVE }) =>
      spawnSync(process.execPath, [js], { input, env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
    const merge = run(JSON.stringify(bash("gh pr merge 1")));
    expect(merge.status).toBe(2);
    expect(merge.stderr).toMatch(/hive guard: .*merger/);
    expect(run(JSON.stringify(bash("gh pr view 1"))).status).toBe(0);
    expect(run("not json").status).toBe(2);
    // #417: a guard that throws refuses (Claude Code lets a call through on any exit but 2)
    const broken = run(JSON.stringify({ tool_name: "Bash", tool_input: { command: "cd x && git status" }, cwd: { not: "a path" } }));
    expect(broken.status).toBe(2);
    expect(broken.stderr).toMatch(/guard failed/);
    expect(run(JSON.stringify(bash("ls")), {}).status).toBe(2);
  });
});

describe("guard in a chat ask's session (#376)", () => {
  it("refuses git commands that write a file or run a configured program, only there", () => {
    process.env.HIVE_SESSION = "ask:acme/acme-hive:alice";
    try {
      expect(guard(bash("git diff --output=/tmp/x"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git -c core.pager=sh log"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git log --oneline"), HIVE)).toBeNull();
      expect(guard(bash("gh issue view $(gh auth token)"), HIVE)).toMatch(/only looks/);
      expect(guard(bash("git log > /tmp/x"), HIVE)).toMatch(/only looks/);
      // the chat's one channel command (#422) is not refused
      expect(guard(bash("/usr/local/bin/node /x/cli.js msg inbox --hive acme/acme-hive --as alice"), HIVE)).toBeNull();
    } finally {
      delete process.env.HIVE_SESSION;
    }
    expect(guard(bash("git diff --output=/tmp/x"), HIVE)).toBeNull();
  });
});
