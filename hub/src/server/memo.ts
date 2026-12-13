/**
 * A value computed at most once per `ms`. The voice host re-picks every tab's speaker on each machine report (every few
 * seconds per machine), and each pick read the whole studio state and the usage table: with four machines online that kept
 * the hub's one shared CPU busy, its health check timed out and Fly stopped routing to it. Who is triagemaster and each
 * account's usage change on the scale of minutes, so a few seconds old is fine for picking a speaker.
 */
export function ttlMemo<T>(fn: () => T, ms: number, now: () => number = Date.now): () => T {
  let at = -Infinity;
  let value: T;
  return () => {
    const t = now();
    if (t - at >= ms) {
      value = fn();
      at = t;
    }
    return value;
  };
}
