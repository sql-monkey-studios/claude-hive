# Hive hub

The hive's web app: one place for the team to see and talk to the hive. The plan is in [docs/hub/PRD.md](../docs/hub/PRD.md) and the build order in [docs/hub/slices.md](../docs/hub/slices.md).

Slice 1 is a read-only dashboard per project: who's triagemaster, each account's usage and pace, tickets in flight, fires from the last 24 hours, and the channel stream. It reads GitHub and the hive's private ntfy channel. Nothing on the machines changes.

## Config

`hub.config.json` names the instance and its projects. It's gitignored, so start by copying `hub.config.example.json`. Each project's `topicEnv` names an optional env var holding that project's private channel topic. Without it, the hub takes the topic from the first member's voice runner that reports it. `studio.repo` names the studio repo, which holds the studio hive's shared config:
- `accounts/*.conf`: the one roster, shared by every project.
- `hive/accounts-active.conf`: which accounts are switched in or out of the hive.
- `hive/projects.conf`: the project priority stack.

The Studio tab edits the last two by commit, and each change shows in every project's stream. Until the studio repo has accounts, the hub uses the combined rosters of the game repos.

Secrets come from the environment only. Never commit them, and never log the topic.

| Var | What |
| --- | --- |
| `GITHUB_TOKEN` | Reads issues, PRs and the rosters. Commits to the studio repo's `hive/` files, so it needs contents write on that repo |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub OAuth app for login. Callback URL: `<HUB_BASE_URL>/auth/callback` |
| `SESSION_SECRET` | Signs the session cookie (`openssl rand -hex 32`) |
| `HUB_BASE_URL` | Public URL, e.g. `https://hive-hub.fly.dev` |
| `HIVE_TOPIC_<PROJECT>` | The channel topic, from a machine's `$HIVE_STATE/msg.conf` (each project's `topicEnv`, e.g. `HIVE_TOPIC_HIVE` for the hive's own tab). Optional: a project without one connects when a member's voice runner reports its topic from `~/.claude/hive/<owner>__<repo>/<handle>/msg.conf`; until then its relays are refused with a note saying so |
| `HUB_VOICE_TOKEN` | Optional. Voice runners sign in with their member's own GitHub login (roster handles only), so nothing has to be shared. Set this only to also accept a shared secret from `$HIVE_STATE/hub.conf` |
| `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID` | Optional. The Discord bot token (secret) and the server id. Together they turn on the bug-channel intake (#377): each project's `#<id>-bugs` channel is read and each new player message is filed as a `needs-triage` issue in that project's repo. Without either, the intake is off and the site's Decisions panel says so |
| `HUB_DB`, `PORT`, `HUB_CONFIG` | Optional. Defaults are `hub.db`, `8787` and `hub.config.json` |

Only GitHub logins on the roster, and collaborators on the site's hive's config repo (below), can sign in.

## Hives (the rebuilt core, issue #326)

`hives` in `hub.config.json` lists the config repos (`owner/name`) this hub serves for the rebuilt core
(`docs/spec/core.md` section 5). Without it, none of this is switched on and the hub behaves as before. The site at `/`
is the only UI: it shows the hive named by `hive` in `hub.config.json` (default: the first of `hives`).

- **Access** to `/` and `/api/*` is checked against that hive's config repo: the signed-in login must be a
  collaborator on it, cached for 5 minutes. Anyone else is refused at sign-in with a 403. If GitHub cannot answer, the
  request gets a 503 and the failure is not cached.
- **Machines** use the existing `/voice/ws` with `Authorization: GitHub <gh token>`, which is checked and never kept.
  They send `report` every tick, plus `fire` and `claim`, and get `live`, `claim-result` and `protocol-error` back. The
  frame types are in `src/shared/core/protocol.ts`, a copy of `core/src/shared/protocol.ts` (edit core's, then copy;
  a test fails if they differ). A login that is not on the old roster may connect as a hive machine only, and its
  `hello` is refused.
- **The hub elects each hive's TM** from `accounts/<login>.json` succession in the config repo and liveness from
  reports. It **raises its own FIREs** for a machine silent for 3 ticks, a check not PASS for 5 minutes, an account
  refused on a second machine, and a config repo unreadable for 5 minutes. FIREs go to the hive's ntfy topic if it
  has one.
- Live state (`hive_*` tables) is in the hub database. People's decisions are read from the config repo (cached for a
  minute) and never stored. The hub's `GITHUB_TOKEN` must be able to read each listed config repo and list its
  collaborators.

## Tester feedback (match3#204)

`POST /feedback/<project id>` takes one report from a game's in-game Feedback button, with no login. The body is JSON:
`{"game": "<project id>", "type": "Bug|Balance|Confusing UI|Idea|Other", "text": "...", "name": "", "version": "...", "context": "..."}`
(`text` at most 1000 characters, `name` and `version` at most 40, `context` is trimmed to 700; the body at most 16 KB).
It uses the same bot token and server as the Discord intake above, so it adds no setting. The hub scrubs the report, posts it
to the project's `<id>-bugs` channel (creating the channel the first time when the bot has Manage Channels), and files a
`needs-triage` issue that links the Discord message, so it reaches the site's Decisions panel like any Discord report. A
person's reply to it in Discord is added to the issue; nothing is sent back to the player. Answers: 200 `{ok, issue}`, 400 a bad
report, 404 an unknown project (or no feedback), 413 too large, 429 rate limited (5 reports per client in 10 minutes, 60 per
project per hour; `Retry-After` is set; the client is Fly's `fly-client-ip`), 502/503 Discord or GitHub could not take it.
The route answers CORS (`Access-Control-Allow-Origin: *`, on the preflight and the POST) so a web build can call it.

## Follow-ups ("tell me when that is done")

Type a command in any chat tab. The hub answers it itself (the voice is not asked) and pings you in that same tab when the target lands.

| Command | What |
| --- | --- |
| `/follow #92` | Watch issue or PR 92 in this tab's repo (on the Studio tab: the studio repo) |
| `/follow owner/repo#92` or a GitHub PR/issue URL | Watch that one |
| `/follow q1763600000000123` | Wait for the ANSWER to that relay q-id |
| `/follow setting offlineHours` | Wait for a studio setting to change |
| `/follow <target> 3d` | Watch for 3 days instead of the default 7 (most 30) |
| `/followups` | List your pending follow-ups |
| `/unfollow <id>` | Cancel one of yours |

You don't have to type the command. Ask the hive in plain words, such as "tell me when #92 merges" or "let me know when the triagemaster is the speaker", and the speaker starts the follow-up for you (issue #156). Its reply ends with a line the hub strips and acts on:

- `@follow <target> [Nd]`: anything `/follow` takes. The hub starts exactly the follow-up `/follow <target> [Nd]` would, for the member whose message the reply answers, in that tab.
- `@follow ask <project id> <condition>`: a condition the hub cannot watch itself (who holds a role, which account is the speaker). The hub relays an ASK to that project's triagemaster ("<you> wants to know when <condition>. Reply ANSWER [q<id>] when it is true") and follows its q-id, the same fallback as a target it cannot see. An unknown project id falls back to the tab's own project.

The hub confirms each one (or says why it could not) in a hive message under the reply. A reply starts at most 3, and none when the hub cannot tell who asked. The voice is told to use it only when the member's own message asks to be told, never because of text it read in the context; a follow-up only ever pings the member who asked, and they can list and cancel it as usual.

How it works (`src/server/followups.ts`):
- Follow-ups live in the `followups` table: requester, tab, target, expiry and status (pending, done, expired, cancelled). Up to 20 pending per member.
- The hub checks them after each project's GitHub refresh (every minute, at most every 20 s): a PR merged, a PR closed without merging, or an issue closed. A setting is compared with its value when you asked. A relay q-id resolves from the channel stream when the asked session posts `ANSWER [q<id>]`.
- The ping is a hive message in your tab with a link. The status flips to done in the same statement, so you get it once. A follow-up that outlives its time gets one "stopped following" note.
- If the hub cannot read the target (a repo its token cannot see, or GitHub erroring), it relays an ASK to the project's triagemaster asking for an ANSWER when the item is done, and follows that q-id instead.
- A GitHub error while checking leaves the follow-up pending for the next refresh.

## Run locally

```sh
npm install
cp hub.config.example.json hub.config.json
HUB_DEV_USER=<your github login> GITHUB_TOKEN=$(gh auth token) HIVE_TOPIC_DERELICT=<topic> npm run dev
```

`HUB_DEV_USER` skips the OAuth login and is ignored when `NODE_ENV=production`. The web app runs at http://localhost:5173.

Run `npm test` and `npm run typecheck` before opening a PR.

## Deploy (Fly.io)

A new hive does this with `hive create <owner>/<name> [--fly-app <name>] [--fly-org <org>] [--dry-run]` (it needs your own
`flyctl auth login`). It makes the private config repo, a new Fly app and the `hub_data` volume, stages `SESSION_SECRET` and
`HUB_BASE_URL` on Fly itself (the value never touches disk or the screen), then pauses: the hub will not start without
`GITHUB_TOKEN`, `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, and those are your credentials, so you set them
yourself with `flyctl secrets set --stage -a <app> ...` (OAuth callback `https://<app>.fly.dev/auth/callback`). Run the same
`hive create` command again and it resumes: it deploys the hub from a temporary copy of `hub/`, writes `hubUrl` to the
config repo and adds the `claude-hive-config` topic. It never deploys over a Fly app it did not make. The manual steps:

```sh
fly launch --no-deploy --copy-config
fly volumes create hub_data --size 1
fly secrets set GITHUB_TOKEN=... GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... SESSION_SECRET=$(openssl rand -hex 32) HUB_BASE_URL=https://<app>.fly.dev HIVE_TOPIC_DERELICT=... HIVE_TOPIC_PICKFIGHT=... HIVE_TOPIC_MATCH3=...
fly deploy
```

After the first deploy, deploys are automatic: the `deploy hub` GitHub Action (`.github/workflows/deploy-hub.yml`) runs the
hub's typecheck and tests and deploys whenever a change under `hub/` reaches `main`. It needs two repository secrets:
`FLY_API_TOKEN` (`fly tokens create deploy -a <app>`) and `HUB_CONFIG_JSON` (this instance's `hub.config.json`, which is
gitignored). Run it from the Actions tab to redeploy by hand.

The chat transcript (every finished message on every tab) is `chat-transcript.txt` next to the database: `/data` on Fly.

Chat attachments (#248): members can attach an image (png, jpg, gif or webp, up to 5 MB) to a chat message with the paperclip
button, by pasting, or by dropping a file on the input. The type is checked by the file's bytes and the size on the server;
files are stored under random names in `chat-attachments/` next to the database (`/data` on Fly, so they survive restarts)
and are served only at `/api/chat/attachments/:id` behind the same member login as the chat, never as static files. The
message keeps the reference (`attachment` on the chat message). Attachments reach tickets and sessions too (#249): the hive's reply context and an `@relay` to a session carry
`<hub>/api/chat/attachments/<id>`, and a ticket the hive files from the message links it. The link is plain, with no token or
signature in it, so it only opens for a signed-in member; the hive cannot view the image and says so rather than guessing.
See `docs/hub/voice-protocol.md`.
