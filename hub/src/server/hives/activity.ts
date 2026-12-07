import { randomBytes } from "node:crypto";
import type { ChannelMessage } from "../../shared/types.js";
import type { HubDb } from "../db.js";
import { STUDIO } from "../store.js";

/** the HiveProtocol `activity` dep: a hive event (a TM change and why) lands in the studio activity feed as a system INFO message */
export function studioActivity(db: HubDb, now: () => number = Date.now): (hive: string, line: string) => void {
  return (_hive, line) => {
    const m: ChannelMessage = { id: `hub-${now()}-${randomBytes(3).toString("hex")}`, time: Math.floor(now() / 1000), from: "hub", type: "INFO", text: line };
    db.addMessage(STUDIO, m);
  };
}
