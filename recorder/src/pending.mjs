// A call the hub could not take (offline, GitHub down) is saved on this machine and sent again at the next start. It holds the
// transcript text only (no audio), so it carries nothing the hub would not have been given.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function savePending(dir, payload) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${payload.id}.json`);
  await writeFile(file, JSON.stringify(payload), { mode: 0o600 });
  return file;
}

/** [{file, payload}] for every saved call that still parses */
export async function listPending(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names.filter((x) => x.endsWith(".json")).sort()) {
    try {
      out.push({ file: join(dir, n), payload: JSON.parse(await readFile(join(dir, n), "utf8")) });
    } catch {
      /* a half-written file: skipped, left alone */
    }
  }
  return out;
}

export const dropPending = (file) => rm(file, { force: true });

/**
 * send every saved call; the hub answers the same issue for a repeated id, so a call that was in fact received is safe to send
 * again. A call the hub rejects as invalid (4xx other than 409/429) is dropped, not kept forever. Returns the urls filed.
 */
export async function resendPending(dir, hub, retryable, log = () => {}) {
  const urls = [];
  for (const { file, payload } of await listPending(dir)) {
    try {
      const r = await hub.postCall(payload);
      urls.push(r.url);
      await dropPending(file);
      log(`sent the saved call ${payload.id}: ${r.url}`);
    } catch (e) {
      if (retryable(e)) log(`the saved call ${payload.id} is still waiting: ${e.message}`);
      else {
        log(`the hub refused the saved call ${payload.id} (${e.message}); dropping it`);
        await dropPending(file);
      }
    }
  }
  return urls;
}
