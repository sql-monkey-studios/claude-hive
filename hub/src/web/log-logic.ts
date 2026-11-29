import type { AccountState, ChannelMessage } from "../shared/types";

/** the Hive log's routine lines wear the sender's crew name (issue #182); everything else keeps the handle */
export const ROUTINE_TYPES: ReadonlySet<string> = new Set(["HELLO", "USAGE", "INFO", "CLAIM", "RELEASE", "TICK"]);

/** who a Hive log line is from, display only: FIRE, ASK, ANSWER, TM and anything unknown always show the handle */
export function logName(m: Pick<ChannelMessage, "type" | "from">, accounts: Pick<AccountState, "handle" | "persona">[]): string {
  if (!ROUTINE_TYPES.has(m.type)) return m.from;
  return accounts.find((a) => a.handle === m.from)?.persona || m.from;
}
