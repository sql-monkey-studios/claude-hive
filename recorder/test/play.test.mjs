// Playing in the call (#635): the real voice library and the real Opus packages; only the Discord connection is faked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpusDecoder } from "../src/opus.mjs";
import { encodeOpus, makePlayer } from "../src/play.mjs";

const SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);
/** 48 kHz stereo: a 440 Hz tone */
function tone(ms) {
  const out = Buffer.alloc(48 * ms * 4);
  for (let i = 0; i < 48 * ms; i++) {
    const v = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
    out.writeInt16LE(v, i * 4);
    out.writeInt16LE(v, i * 4 + 2);
  }
  return out;
}

/** a ready voice connection that keeps the packets it is asked to send; `fails` breaks one of its methods */
function fakeConnection({ fails } = {}) {
  const sent = [];
  const listeners = {};
  let prepared = null;
  const boom = (name) => {
    if (fails === name) throw new Error(`${name} broke`);
  };
  const connection = {
    state: { status: "ready" },
    sent,
    listeners,
    subscribe: (player) => player.subscribe(connection),
    on: (event, f) => void (listeners[event] = f),
    setSpeaking: () => boom("setSpeaking"),
    prepareAudioPacket: (p) => {
      boom("prepareAudioPacket");
      prepared = p;
    },
    dispatchAudio: () => {
      boom("dispatchAudio");
      if (prepared && !prepared.equals(SILENCE)) sent.push(prepared);
      prepared = null;
    },
  };
  return connection;
}

test("speech is encoded into 20 ms Opus packets that decode back to the same sound", async () => {
  const packets = await encodeOpus(tone(210)); // the last frame is padded
  assert.equal(packets.length, 11);
  const decoder = await createOpusDecoder();
  const pcm = Buffer.concat(packets.map((p) => decoder.decode(p)));
  decoder.free();
  assert.equal(pcm.length, 11 * 960 * 4);
  let peak = 0;
  for (let i = 960 * 4; i < 9 * 960 * 4; i += 4) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  assert.ok(peak > 4000 && peak < 12000, `peak ${peak}`);
});

test("play sends the packets over the connection and resolves when the sound is over", { timeout: 5_000 }, async () => {
  const connection = fakeConnection();
  const player = makePlayer({ connection });
  await player.play(tone(100));
  assert.equal(connection.sent.length, 5);
  await player.play(tone(60)); // and again
  assert.equal(connection.sent.length, 8);
});

test("stop goes quiet at once, also while the sound is still being encoded", { timeout: 5_000 }, async () => {
  const connection = fakeConnection();
  const player = makePlayer({ connection });
  const started = Date.now();
  const playing = player.play(tone(3_000));
  setTimeout(() => player.stop(), 150);
  await playing;
  assert.ok(Date.now() - started < 1_500);
  assert.ok(connection.sent.length < 60);

  const before = connection.sent.length;
  const second = player.play(tone(3_000));
  player.stop();
  await second;
  assert.equal(connection.sent.length, before);
});

test("an encoder that throws is a rejected play, not an exception", async () => {
  const encode = () => encodeOpus(tone(100), { create: () => ({ encode: () => { throw new Error("memory access out of bounds"); }, delete: () => { throw new Error("broken"); } }) });
  const player = makePlayer({ connection: fakeConnection(), encode });
  await assert.rejects(player.play(tone(100)), /memory access/);
});

for (const fails of ["prepareAudioPacket", "dispatchAudio", "setSpeaking"]) {
  test(`a connection whose ${fails} throws rejects the play and never reaches uncaughtException`, { timeout: 5_000 }, async () => {
    const player = makePlayer({ connection: fakeConnection({ fails }) });
    await assert.rejects(player.play(tone(100)), new RegExp(`${fails} broke`));
  });
}

test("an error event of the connection rejects the play", { timeout: 5_000 }, async () => {
  const connection = fakeConnection();
  const player = makePlayer({ connection });
  const playing = player.play(tone(2_000));
  setTimeout(() => connection.listeners.error(new Error("socket closed")), 80);
  await assert.rejects(playing, /socket closed/);
});
