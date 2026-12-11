import { describe, expect, it } from "vitest";
import type { CheckResult } from "../src/checks/types.js";
import { out } from "../src/io/fake.js";
import { processFires, readFires, RAISE_AFTER_MS } from "../src/notify.js";
import { err, ok } from "../src/result.js";
import { P, world } from "./helpers.js";

const fail = (id: string, scope = "machine", detail = "broken"): CheckResult => ({ id, scope, status: "FAIL", detail });
const log = (io: ReturnType<typeof world>) => io.files.get(`${P.logs}/fires.log`) ?? "";

describe("FIREs", () => {
  it("a crash loop is raised at once and delivered to the hub, once per episode", async () => {
    const io = world();
    const sent: string[] = [];
    const d = { hub: async (f: { key: string }) => (sent.push(f.key), ok(undefined)), ntfyTopic: () => null };
    expect(await processFires(io, P, [fail("M06")], true, d)).toEqual([]);
    await processFires(io, P, [fail("M06")], true, d);
    expect(sent).toEqual(["M06|machine"]);
    expect(log(io)).toMatch(/FIRE M06\|machine.*\n.*DELIVERED M06\|machine via hub/);
  });

  it("clears when the problem goes, and a new episode raises again", async () => {
    const io = world();
    const sent: string[] = [];
    const d = { hub: async (f: { key: string }) => (sent.push(f.key), ok(undefined)), ntfyTopic: () => null };
    await processFires(io, P, [fail("M06")], true, d);
    await processFires(io, P, [], true, d);
    expect(log(io)).toContain("CLEARED M06|machine");
    await processFires(io, P, [fail("M06")], true, d);
    expect(sent).toEqual(["M06|machine", "M06|machine"]);
  });

  it("a FIRE delivered to the hub is cleared on the hub when the problem goes, retried until the hub takes it", async () => {
    const io = world();
    const cleared: string[] = [];
    let hubUp = true;
    const d = {
      hub: async () => ok(undefined),
      hubClear: async (f: { key: string }) => (hubUp ? (cleared.push(f.key), ok(undefined)) : err("ECONNREFUSED")),
      ntfyTopic: () => null,
    };
    await processFires(io, P, [fail("D01")], true, d);
    hubUp = false;
    await processFires(io, P, [], true, d);
    expect(cleared).toEqual([]);
    expect(log(io)).toContain("CLEARED D01|machine");
    hubUp = true;
    await processFires(io, P, [], true, d);
    await processFires(io, P, [], true, d);
    expect(cleared).toEqual(["D01|machine"]);
  });

  it("a FIRE that went to ntfy, or was never raised, sends the hub no clear", async () => {
    const io = world();
    const cleared: string[] = [];
    io.on("HTTP POST https://ntfy.sh/t", out("{}"));
    const d = { hubClear: async (f: { key: string }) => (cleared.push(f.key), ok(undefined)), ntfyTopic: () => "t" };
    await processFires(io, P, [fail("D01")], false, d);
    await processFires(io, P, [fail("P01", "project:a/h:a/g")], false, d);
    await processFires(io, P, [], true, d);
    expect(cleared).toEqual([]);
  });

  it("ordinary FAILs are left to the hub while it is reachable", async () => {
    const io = world();
    await processFires(io, P, [fail("P01", "project:a/h:a/g")], true, { ntfyTopic: () => null });
    expect(readFires(io, P).open).toEqual({});
  });

  it("with the hub unreachable, a FAIL lasting 5 minutes goes to ntfy, and so does the outage itself", async () => {
    const io = world();
    io.on("HTTP POST https://ntfy.sh/topic-x", out("{}"));
    const d = { hub: async () => err("ECONNREFUSED"), ntfyTopic: () => "topic-x" };
    await processFires(io, P, [fail("P01", "project:a/h:a/g")], false, d);
    expect(io.calls.filter((c) => c.startsWith("HTTP"))).toEqual([]);
    io.setNow(io.now() + RAISE_AFTER_MS);
    const left = await processFires(io, P, [fail("P01", "project:a/h:a/g")], false, d);
    expect(left).toEqual([]);
    expect(io.calls.filter((c) => c.startsWith("HTTP POST https://ntfy.sh/topic-x")).length).toBe(2);
    expect(Object.values(readFires(io, P).open).map((f) => f.deliveredVia)).toEqual(["ntfy", "ntfy"]);
  });

  it("with no way to deliver, the FIRE stays undelivered, is retried, and is in fires.log", async () => {
    const io = world();
    io.on("HTTP POST", out("", 429));
    const d = { ntfyTopic: () => "t" };
    const left = await processFires(io, P, [fail("D01")], false, d);
    expect(left.map((f) => f.key)).toEqual(["D01|machine"]);
    expect(left[0]!.lastError).toMatch(/no hub connection yet; ntfy: HTTP 429/);
    expect(log(io)).toContain("FIRE D01|machine");
    io.on("HTTP POST", out("{}"));
    expect(await processFires(io, P, [fail("D01")], false, d)).toEqual([]);
  });
});
