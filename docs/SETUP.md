# Setting someone up on Claude Hive

This page is for Claude. A person pasted the README's quick-start prompt into Claude Code, and you are walking them through
setup. Keep it friendly and short: one step at a time, say what you are doing in a sentence, and run the commands yourself
whenever you can. Ask before you install anything or accept an invitation.

## 1. Find out what they want

Ask: **"Are you joining a hive someone invited you to, or starting a new hive for your own team?"** Most people are
joining. Starting a new hive is section 5.

## 2. Check the tools

They need `git`, Node 20 or newer, and the GitHub CLI `gh`, logged in. Check:

```sh
git --version; node -v; gh --version; gh auth status
```

- If something is missing, offer to install it: `brew install git node gh` on macOS (Homebrew from https://brew.sh first
  if `brew` is missing), `winget install Git.Git OpenJS.NodeJS.LTS GitHub.cli` on Windows, or the distro's package manager
  on Linux.
- If `gh` is not logged in, they must do it themselves. Tell them to type `! gh auth login -s workflow` in this chat,
  pick GitHub.com, HTTPS and "Login with a web browser", and tell you when it's done. The `workflow` scope lets the
  account push changes under `.github/workflows/`; without it the hive gives it no such ticket.

## 3. Get into the hive (joining)

A hive is a private GitHub repo, its **config repo** (for example `sql-monkey-studios/sqlmonkey-hive`). Being a
collaborator on it is what makes someone a member. There is no other sign-up.

1. Look for a pending invitation:
   `gh api user/repository_invitations --jq '.[] | "\(.id) \(.repository.full_name) from \(.inviter.login)"'`
   If there is one for a hive, confirm it with them, then accept it:
   `gh api -X PATCH user/repository_invitations/<id>`
2. With no invitation, ask them to send their GitHub username (`gh api user --jq .login`) to whoever invited them, and
   ask that person to add it as a collaborator on the hive's config repo. Wait, then repeat step 1.
3. Find the hive's web page, the **hub**:
   `gh api repos/<config-repo>/contents/hive.json -H "Accept: application/vnd.github.raw" --jq .hubUrl`
   Open it for them (`open <url>` on macOS, `start <url>` on Windows) and tell them to sign in with GitHub. The hub offers a
   one-minute tour on the first visit; tell them to take it.

They can stop here. The hub is enough to watch the hive, answer its questions and talk to it.

## 4. Optional: let the hive use this computer

Ask whether they want this computer's Claude account to build tickets for the hive in the background. The hive spends only
what Settings in the hub allows, and they can switch the account out there at any time. If yes:

1. The installer asks one question, whether to save a long-lived Claude sign-in, and that needs a real terminal. So they
   run it themselves. Copy the line for them (`pbcopy` on macOS, `Set-Clipboard` on Windows) and tell them to paste it into
   a new Terminal (macOS/Linux) or PowerShell (Windows) window, and press Enter at the question:
   - macOS / Linux:
     `curl -fsSL https://raw.githubusercontent.com/sql-monkey-studios/claude-hive/main/core/bootstrap/install.sh | bash -s -- <config-repo>`
   - Windows (PowerShell):
     `& ([scriptblock]::Create((irm https://raw.githubusercontent.com/sql-monkey-studios/claude-hive/main/core/bootstrap/install.ps1))) <config-repo>`
2. When they say it finished, check it: `node ~/.claude-hive/current/core/dist/cli.js status`. It should show a
   recent `last tick` and `PASS` lines for their login. On Windows the path is `%USERPROFILE%\.claude-hive\current\core\dist\cli.js`.
3. If the installer printed a FAIL or a fix, read it to them in plain words and help with it. A line saying Atlas is
   missing matters only when the hive's "Build with Atlas" setting is on (see below); most hives leave it off.
4. Tell them that in the hub's Settings they can switch their account in or out of the hive and set how much of its
   weekly budget the hive may use.

## 5. Starting a new hive

This deploys a private hub for their team to their own Fly.io account, so it costs them money: say so and get a yes first.
They need `flyctl` logged in (`brew install flyctl`, then `! fly auth login`) besides the tools in step 2. Then:

```sh
git clone https://github.com/sql-monkey-studios/claude-hive.git ~/claude-hive
cd ~/claude-hive/core && npm ci && npm run build
node dist/cli.js create <their-github-owner>/<hive-name> --dry-run
```

Show them the dry run, then run it without `--dry-run`. It stops once (exit code 2) for three secrets on Fly that only they
can make: a GitHub token and a GitHub OAuth app's client id and secret. Walk them through creating those on github.com and
setting them with `! fly secrets set ...`, then run the same `create` command again; it picks up where it stopped. Then
continue with section 4 to put their own computer in the hive, and section 3 to invite teammates (they add each one as a
collaborator on the new config repo).

## About Atlas

Atlas is Jahnel Group's Claude Code plugin for planning, building and reviewing work, and only accounts in Jahnel Group's
Claude organization have it. A hive builds tickets with plain Claude Code unless its "Build with Atlas" setting (hub
Settings) is on. `hive create` turns it on only when the creator's Claude Code already has Atlas. Nobody outside Jahnel
Group needs it or should turn it on.

## When something fails

Read the error to them in plain words and try the obvious fix. `node ~/.claude-hive/current/core/dist/cli.js check` lists
every check on this machine with a fix for each failure. If you are stuck, help them file an issue at
https://github.com/sql-monkey-studios/claude-hive/issues with what they ran and what it printed.
