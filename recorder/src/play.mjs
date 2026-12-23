// The only file that plays audio in the call (#635, docs/plans/635-call-bot-answers.md; the guard test
// template/tools/agents/tests/discord-post-guard.sh checks that): PCM to Opus with opusscript, then one audio player.
// Recording comes first: whatever goes wrong here is a rejected play(), never an exception nobody catches.
import { createRequire } from "node:module";
import { Readable } from "node:stream";

const require = createRequire(import.meta.url);
/** 20 ms of 48 kHz audio, in samples per channel */
const FRAME = 960;
const FRAME_BYTES = FRAME * 2 * 2;
/** the other work of the process (packets coming in) gets a turn after this many frames */
const YIELD_EVERY = 25;

// opusscript only ever encodes here (#483: as a decoder it corrupted its own memory), one stream at a time
let queue = Promise.resolve();

function createEncoder() {
  const OpusScript = require("opusscript");
  return new OpusScript(48_000, 2, OpusScript.Application.AUDIO);
}

async function encodeNow(pcm, create) {
  const encoder = create();
  try {
    const packets = [];
    for (let at = 0; at < pcm.length; at += FRAME_BYTES) {
      let frame = pcm.subarray(at, at + FRAME_BYTES);
      if (frame.length < FRAME_BYTES) frame = Buffer.concat([frame], FRAME_BYTES); // the last one, padded with silence
      packets.push(encoder.encode(frame, FRAME));
      if (packets.length % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    }
    return packets;
  } finally {
    try {
      encoder.delete();
    } catch {
      /* a broken encoder: its memory goes with it */
    }
  }
}

/** 48 kHz stereo s16le -> 20 ms Opus packets; rejects when the encoder cannot be loaded or fails */
export function encodeOpus(pcm, { create = createEncoder } = {}) {
  const run = queue.then(() => encodeNow(pcm, create));
  queue = run.catch(() => {});
  return run;
}

/**
 * @returns {{play: (pcm: Buffer) => Promise<void>, stop: () => void}} play resolves when the sound is over or stopped, and
 * rejects when it cannot be played; stop goes quiet at once
 */
export function makePlayer({ connection, encode = encodeOpus, voice = require("@discordjs/voice") }) {
  // "play": a connection that is between states must not leave a sound, and the answerer, waiting for ever
  const player = voice.createAudioPlayer({ behaviors: { noSubscriber: voice.NoSubscriberBehavior.Play } });
  let current = null; // {resolve, reject} of the sound being played
  let turn = 0; // moves on at every stop

  const settle = (error) => {
    const mine = current;
    current = null;
    if (error) mine?.reject(error);
    else mine?.resolve();
  };
  const fail = (error) => {
    settle(error);
    // later, not now: this can be called from inside the player's own step
    setImmediate(() => {
      try {
        player.stop(true);
      } catch {
        /* a broken player: nothing more to stop */
      }
    });
  };
  player.on("error", fail);
  player.on("stateChange", (_before, after) => {
    if (after.status === voice.AudioPlayerStatus.Idle) settle();
  });
  // a send error is an event on the connection; without a listener it would end the recording
  connection.on("error", fail);
  // the voice library calls these from its own timer with nothing to catch a throw (an encryption or socket failure)
  for (const name of ["prepareAudioPacket", "dispatchAudio", "setSpeaking"]) {
    const original = connection[name];
    connection[name] = (...args) => {
      try {
        return original.apply(connection, args);
      } catch (e) {
        fail(e);
      }
    };
  }
  connection.subscribe(player);

  return {
    async play(pcm) {
      const mine = turn;
      const packets = await encode(pcm);
      if (mine !== turn) return; // stopped while it was being encoded
      if (!packets.length) throw new Error("there is no sound to play");
      await new Promise((resolve, reject) => {
        current = { resolve, reject };
        const resource = voice.createAudioResource(Readable.from(packets), { inputType: voice.StreamType.Opus });
        resource.playStream.on("error", fail);
        player.play(resource);
      }).finally(() => (current = null));
    },
    stop() {
      turn++;
      player.stop(true);
      settle();
    },
  };
}
