// Every fallible call returns a Result. Nothing in the core may drop an error: a caller either handles `ok: false`
// or passes it up, and the daemon turns whatever reaches it into a FAIL (spec section 1.1).
export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(error: string): Result<T> => ({ ok: false, error });

/** the value, or throw with the error; only for places where a failure must abort the whole tick */
export function unwrap<T>(r: Result<T>, what: string): T {
  if (r.ok) return r.value;
  throw new Error(`${what}: ${r.error}`);
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
