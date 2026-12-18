# Settled view screenshots (#565, V11)

`desktop.png` (1280 px wide) and `phone.png` (390 px wide) show the Settled section of the hive-wide (Overview) page on
**synthetic data only**: `hub/test/fixtures/settled-demo.json` (`acme/game` and `hive` scopes), with a dev sign-in and a
fake `GITHUB_TOKEN`, so nothing real is read or written. Both show the search box, the project filter, "Show replaced
answers" (on, so a replaced and a retracted entry are listed), "Unconfirmed only", and per entry Confirm, Confirm this
import, Change and Retract; an inline Change form (acme/game:D4) and an inline Retract form (hive:D1) are open with text typed.

## Recipe

`npm run dev` serves the web app through Vite on :5173 and works with the same environment as below (checked: the page renders
the Settled section). Until the review fix of #565 it did not: the proxy key `/api` is a prefix, so the module `/api.ts` went to
the hub, which answered with index.html. `hub/vite.config.ts` now proxies `^/api/`. These screenshots were taken from the built
web app, which the hub serves itself on :8787 (same page, no Vite):

```sh
cat > /tmp/s565/hub.config.json <<'JSON'
{ "hiveName": "the hive", "studioName": "Demo Studio",
  "projects": [ { "id": "claude-hive", "name": "Claude Hive", "repo": "sql-monkey-studios/claude-hive", "topicEnv": "HIVE_TOPIC_CLAUDE_HIVE" } ] }
JSON
cd hub
npm run build            # vite build + tsc; the hub serves dist/web
HUB_CONFIG=/tmp/s565/hub.config.json HUB_DB=/tmp/s565/hub.db HUB_DEV_USER=demo-member \
  HUB_SETTLED_FIXTURE=test/fixtures/settled-demo.json GITHUB_TOKEN=dev-fake-token HIVE_TOPIC_CLAUDE_HIVE=x \
  npx tsx src/server/index.ts
# open http://localhost:8787/#overview
```

Capture: headless Chrome driven over the DevTools protocol (`Emulation.setDeviceMetricsOverride` to 1280 and 390 px,
`Page.captureScreenshot` clipped to the `.settled` panel). Screenshot-only setup: the first-visit tour offer, the chat dock
and the sticky header are hidden, and the page's `fetch` of `/api/settled` has `readOnly` set to `false` in the browser, because
the dev fixture answers `readOnly: true` (the view then hides every correction, which a render test covers) and the
screenshots must show the buttons. Nothing was pressed: the fixture server would answer 409.
