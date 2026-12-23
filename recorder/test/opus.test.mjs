import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDecoders, toStereo16 } from "../src/opus.mjs";
import { makeNotices, RECORDING_NICK } from "../src/notices.mjs";

/** a decoder whose "audio" is the packet's own bytes; "bad" is unreadable, "abort" breaks the decoder for good */
function fakes({ delay = 0 } = {}) {
  const made = [];
  const create = async () => {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const d = {
      broken: false,
      freed: false,
      decode(p) {
        const s = p.toString();
        if (s === "abort") d.broken = true;
        if (d.broken) throw new WebAssembly.RuntimeError("Aborted()");
        if (s === "bad") throw new Error("unreadable packet");
        return p;
      },
      free: () => (d.freed = true),
    };
    made.push(d);
    return d;
  };
  return { made, create };
}
const say = (decoders, user, packets) =>
  new Promise((resolve) => {
    const heard = [];
    const u = decoders.open(user, (pcm) => heard.push(pcm.toString()));
    for (const p of packets) u.push(Buffer.from(p));
    u.close(() => resolve(heard));
  });

test("a packet that cannot be read is skipped and logged once", async () => {
  const f = fakes();
  const logs = [];
  const d = makeDecoders({ create: f.create, log: (l) => logs.push(l) });
  await d.warm(["1"]);
  assert.deepEqual(await say(d, "1", ["a", "bad", "b", "bad", "c"]), ["a", "b", "c"]);
  assert.equal(logs.length, 1);
  assert.equal(f.made.length, 1);
});

test("a decoder that breaks is replaced, and nobody else's is touched", async () => {
  const f = fakes();
  const d = makeDecoders({ create: f.create });
  await d.warm(["1", "2"]);
  assert.deepEqual(await say(d, "1", ["a", "abort", "b"]), ["a", "b"]);
  assert.deepEqual(await say(d, "2", ["x"]), ["x"]);
  assert.equal(f.made.length, 3);
  assert.deepEqual(f.made.map((m) => m.freed), [true, false, false]);
});

test("someone who joined late loses nothing while their decoder loads, over two quick utterances", async () => {
  const d = makeDecoders({ create: fakes({ delay: 20 }).create });
  const both = await Promise.all([say(d, "9", ["a", "b"]), say(d, "9", ["c"])]);
  assert.deepEqual(both, [["a", "b"], ["c"]]);
});

test("a decoder that will not load ends the utterance quietly and is tried again on the next", async () => {
  const f = fakes();
  let calls = 0;
  const d = makeDecoders({ create: () => (calls++ ? f.create() : Promise.reject(new Error("no wasm"))) });
  assert.deepEqual(await say(d, "1", ["a"]), []);
  assert.deepEqual(await say(d, "1", ["b"]), ["b"]);
});

test("float audio becomes 16-bit stereo, clipped, with mono copied to both sides", () => {
  const b = toStereo16([Float32Array.from([0, 1.5, -1])], 3);
  assert.deepEqual([0, 2, 4, 6, 8, 10].map((i) => b.readInt16LE(i)), [0, 0, 32767, 32767, -32767, -32767]);
});

test("the nickname a crashed recorder left on is cleared, not restored", async () => {
  const nicks = [];
  const me = { nickname: RECORDING_NICK, setNickname: async (n) => void nicks.push(n) };
  const channel = { name: "dev", send: async () => ({ id: "1", react: async () => {} }) };
  const n = makeNotices({ channel, me, log: () => {} });
  await n.start("Austin", null);
  await n.stop("command", { url: "https://x/1" });
  assert.deepEqual(nicks, [RECORDING_NICK, null]);
});

// the real decoder, when the packages are installed (CI's recorder job installs none): opusscript died on this
const installed = await import("opus-decoder").then(() => true, () => false);
test("six people talking at once decode cleanly with the real decoder", { skip: !installed && "opus-decoder is not installed" }, async () => {
  const logs = [];
  const d = makeDecoders({ log: (l) => logs.push(l) });
  const users = ["1", "2", "3", "4", "5", "6"];
  await d.warm(users);
  const silence = Buffer.from([0xf8, 0xff, 0xfe]); // Discord's own silence frame: 20 ms, 48 kHz
  const bytes = users.map(() => 0);
  const open = users.map((u, i) => d.open(u, (pcm) => (bytes[i] += pcm.length)));
  for (let k = 0; k < 500; k++) for (const u of open) u.push(silence);
  for (const u of open) u.close(() => {});
  assert.deepEqual(bytes, users.map(() => 500 * 960 * 4));
  assert.deepEqual(logs, []);
  d.free();
});
