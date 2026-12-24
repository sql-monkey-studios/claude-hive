// The `workflow` scope of a gh sign-in (#689): GitHub refuses a push of any change under .github/workflows/ from a
// token without it. Read from `gh auth status`, which prints each login's scopes; only the answer leaves the machine.
// Pure TypeScript with no imports: the hub's build copies this folder (hub/scripts/sync-core.mjs).

/** true: has `workflow`; false: scopes are listed without it; null: none are listed (a fine-grained token) */
export type WorkflowScope = boolean | null;

/** lower-cased login -> the answer, for each github.com login `gh auth status` shows as signed in */
export function workflowScopes(text: string): Record<string, WorkflowScope> {
  const entries: { login: string; env: boolean; has: WorkflowScope }[] = [];
  let open: (typeof entries)[number] | null = null;
  for (const line of text.split("\n")) {
    const signIn = /Logged in to github\.com (?:account|as) (\S+) \(([^)]*)\)/.exec(line);
    if (signIn) {
      open = { login: signIn[1]!.toLowerCase(), env: /^(GH_TOKEN|GITHUB_TOKEN)$/.test(signIn[2]!), has: null };
      entries.push(open);
    } else if (/(?:Logged in|log in) to /.test(line)) open = null;
    else if (open) {
      const scopes = /Token scopes:(.*)$/.exec(line);
      if (scopes) open.has = scopes[1]!.split(",").map((x) => x.replace(/['"\s]/g, "")).includes("workflow");
    }
  }
  // the same login can be there twice: the stored token wins, because `gh auth token --user` returns that one
  const out: Record<string, WorkflowScope> = {};
  for (const e of [...entries.filter((x) => x.env), ...entries.filter((x) => !x.env)]) out[e.login] = e.has;
  return out;
}

/** how a member adds the scope; separate commands, because `&&` does not work in Windows PowerShell 5 */
export const workflowScopeFix = (login: string) =>
  `on that account's machine, run \`gh auth switch -u ${login}\`, then \`gh auth refresh -h github.com -s workflow\`, then switch back with \`gh auth switch -u <the other login>\` if another account was active`;
