import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDecoders } from "../src/opus.mjs";
import { gatherSpeech, openUtterances } from "../src/utterances.mjs";

test("a stop ends what is still being said and waits for its audio, even while a decoder is loading", async () => {
  const create = async () => (await new Promise((r) => setTimeout(r, 20)), { decode: (p) => p, free() {} });
  const decoders = makeDecoders({ create });
  const speaking = openUtterances();
  const heard = [];
  const speech = decoders.open("1", (pcm) => heard.push(pcm.toString()));
  const finished = speaking.add(() => speech.close(finished));
  speech.push(Buffer.from("last words"));
  await speaking.end();
  assert.deepEqual(heard, ["last words"]);
});

test("an utterance that already finished is not ended again", async () => {
  const speaking = openUtterances();
  const ended = [];
  const first = speaking.add(() => ended.push("first"));
  const second = speaking.add(() => (ended.push("second"), second()));
  first();
  await speaking.end();
  assert.deepEqual(ended, ["second"]);
});

test("the wait is bounded: an utterance that never finishes does not keep the call from being sent", async () => {
  let fire;
  const timers = { setTimeout: (f, ms) => ((fire = { f, ms }), 1), clearTimeout() {} };
  const speaking = openUtterances({ waitMs: 5_000, timers });
  speaking.add(() => {
    throw new Error("a stream that cannot be closed"); // nor does this stop the stop
  });
  let over = false;
  const ending = speaking.end().then(() => (over = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(over, false);
  assert.equal(fire.ms, 5_000);
  fire.f();
  await ending;
  assert.equal(over, true);
});

test("an utterance ends when its last packet arrived, on the wall clock, however little sound a pause left in it", () => {
  let now = 1_000;
  const out = [];
  const speech = gatherSpeech({ now: () => now, maxBytes: 8, onStretch: (u) => out.push([u.pcm.toString(), u.startAt, u.endAt]) });
  speech.packet();
  speech.add(Buffer.from("ab"));
  now = 9_000; // a pause, then the last packet
  speech.packet();
  now = 9_800; // the silence that ends the utterance, and a slow decoder
  speech.add(Buffer.from("cd"));
  speech.flush();
  speech.flush(); // nothing left
  assert.deepEqual(out, [["abcd", 1_000, 9_000]]);
});

test("a very long utterance is handed on at the size limit, and the next stretch starts from there", () => {
  let now = 0;
  const out = [];
  const speech = gatherSpeech({ now: () => now, maxBytes: 4, onStretch: (u) => out.push([u.pcm.toString(), u.startAt, u.endAt]) });
  now = 100;
  speech.packet();
  speech.add(Buffer.from("abcd"));
  now = 200;
  speech.packet();
  speech.add(Buffer.from("ef"));
  speech.flush();
  assert.deepEqual(out, [["abcd", 0, 100], ["ef", 100, 200]]);
});
