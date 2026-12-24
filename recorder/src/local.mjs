// Puts the pieces of answering on this computer together (#635): which repos, their tickets, the live game state and the
// process that answers. The hub is the fallback, never silently: the log says when an answer came without the games' code.
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TooSlow, makeBrain } from "./brain.mjs";
import { gameNames, makeScreen } from "./screen.mjs";
import { committedCopies, copyCode, hiveCheckouts, makeProjectFacts, publicRepos } from "./knowledge.mjs";

const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/** `brain`'s answer; when it failed, but not by being slow, the hub's, which knows ticket titles only */
export function withFallback({ brain, hub, callId, log = () => {} }) {
  return async (q, from) => {
    try {
      return await brain.ask(q, from);
    } catch (e) {
      if (e instanceof TooSlow || from?.signal?.aborted) throw e;
      log(`could not answer on this computer, so the hub was asked, WITHOUT the games' code or live state: ${messageOf(e)}`);
      return hub.ask({ id: callId, ...q }).catch((h) => {
        // a 404 turns answers off for the call, which is right only when the hub is all there is
        throw h?.status === 404 ? new Error("this hub cannot answer questions") : h;
      });
    }
  };
}

/** the live state of the call's games; null, and one log line, when the hub cannot give it */
export function gameReader({ hub, callId, log = () => {} }) {
  let said = false;
  return async () => {
    try {
      return await hub.gameNow(callId);
    } catch (e) {
      if (!said) log(e?.status === 404 ? "this hub cannot give the live game state (404), so the bot answers without it" : `could not read the live game state: ${messageOf(e)}`);
      said = true;
      return null;
    }
  };
}

/** for a question from the `viewer`, pictures of the game on their screen (screen.mjs); null for anyone else's */
const viewOf = (screen, viewer) => async (from) => (screen && from?.userId === viewer ? screen.look(from.startAt) : null);

/** the call is going on while this starts: past this the hub answers */
const OPEN_MS = 12_000;

/** {ask, onSpeech, close}, or null when this computer cannot answer; never throws, and never takes longer than `timeoutMs` */
export async function openLocalAnswers({ timeoutMs = OPEN_MS, ...o }) {
  const opening = open(o);
  let timer;
  const late = new Promise((r) => (timer = setTimeout(() => r("late"), timeoutMs)));
  const local = await Promise.race([opening, late]);
  clearTimeout(timer);
  if (local !== "late") return local;
  o.log?.(`reading the projects took over ${timeoutMs / 1000} s, so the hub answers questions on this call, WITHOUT the games' code or live state`);
  void opening.then((l) => l?.close());
  return null;
}

async function open({ hub, callId, extra = [], viewer = null, platform = process.platform, log = () => {} }) {
  let dir = null;
  try {
    const found = await publicRepos({ dirs: [...extra, ...(await hiveCheckouts())], log });
    if (!found.length) {
      log("no checkout of a public repo on this computer, so the hub answers questions, WITHOUT the games' code or live state");
      return null;
    }
    dir = await mkdtemp(join(tmpdir(), "hive-answers-"));
    const repos = await committedCopies({ repos: found, dir, log });
    if (!repos.length) throw new Error("no repo could be copied");
    const facts = makeProjectFacts({ repos, dir, recopy: copyCode, log });
    facts.start(); // not waited for: it must not hold up the recording
    let screen = null;
    if (viewer && platform !== "darwin") log('"screen" works on macOS only for now, so the bot answers WITHOUT seeing the game');
    else if (viewer) screen = makeScreen({ games: await gameNames(repos), log });
    const brain = makeBrain({ repos, dir, facts, game: gameReader({ hub, callId, log }), view: viewOf(screen, viewer), log });
    brain.warm();
    log(`the bot can read the code of ${repos.map((r) => r.name).join(", ")}${screen ? ", and sees the game window on your screen when you ask" : ""}`);
    return {
      ask: withFallback({ brain, hub, callId, log }),
      onSpeech: screen && ((userId) => void (userId === viewer && screen.glance())),
      close() {
        screen?.close();
        facts.stop();
        brain.close();
        try {
          rmSync(dir, { recursive: true, force: true }); // at once: the process may be about to exit
        } catch {
          /* the system clears its temp folder */
        }
      },
    };
  } catch (e) {
    log(`could not get ready to answer on this computer, so the hub answers questions, WITHOUT the games' code or live state: ${messageOf(e)}`);
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
}
