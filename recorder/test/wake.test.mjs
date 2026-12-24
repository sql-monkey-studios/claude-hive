import { test } from "node:test";
import assert from "node:assert/strict";
import { findStop, findWake, isStop, stripWake } from "../src/wake.mjs";

test("the phrase wakes it, and the question is what follows in the same utterance", () => {
  assert.deepEqual(findWake("Listen up, Claude, how many lamps are in the hall?"), { question: "how many lamps are in the hall?" });
  assert.deepEqual(findWake("listen up claude what colour is the door"), { question: "what colour is the door" });
  assert.deepEqual(findWake("LISTEN UP... CLAUDE! Is the bridge done?"), { question: "Is the bridge done?" });
  assert.deepEqual(findWake("Listen up, Claude, #12 is what?"), { question: "#12 is what?" });
});

test("close mishearings of the name count", () => {
  for (const name of ["cloud", "clod", "claud", "clawed", "Cloud"]) {
    assert.deepEqual(findWake(`Listen up ${name}, who has the map?`), { question: "who has the map?" }, name);
  }
});

test("a mishearing, or a full stop before the name, wakes it when the name is followed by a pause", () => {
  assert.deepEqual(findWake("Listen up. Claude, where are we?"), { question: "where are we?" });
  assert.deepEqual(findWake("Listen up cloud - where are we?"), { question: "where are we?" });
  assert.deepEqual(findWake("Listen up cloud. Where are we?"), { question: "Where are we?" });
});

test("the phrase alone wakes it with no question yet", () => {
  assert.deepEqual(findWake("Listen up, Claude."), { question: "" });
  assert.deepEqual(findWake("Okay, listen up cloud..."), { question: "" });
});

test("it counts at the start of a sentence in the utterance, and after okay, so or hey", () => {
  assert.deepEqual(findWake("I am lost. Listen up, Claude, where are we?"), { question: "where are we?" });
  assert.deepEqual(findWake("Really? So listen up Claude, is that right?"), { question: "is that right?" });
  for (const lead of ["Okay,", "OK", "So,", "Hey,"]) {
    assert.deepEqual(findWake(`${lead} listen up Claude, what now?`), { question: "what now?" }, lead);
  }
});

test("Claude alone, hey Claude, listen up alone and the phrase in mid-sentence do not wake it", () => {
  for (const text of [
    "Claude, what is left to do?",
    "Hey Claude, are you there?",
    "Listen up.",
    "Listen up everyone, the build is red.",
    "Listen up, the cloud is down.",
    "When you want it, say listen up Claude and then ask.",
    "If you say, listen up, Claude, it answers.",
    "Um well listen up Claude what now",
    "Listen up, Claude's branch is green.",
    "Listen up, cloudy days ahead.",
    "Listen up, cloud saves are broken.",
    "Listen up. Cloud saves are broken on the beta.",
    "Okay, listen up. Claude is down again today.",
    "Listen up, cloud-based saves are back.",
    "",
  ]) {
    assert.equal(findWake(text), null, text);
  }
});

test("the phrase is taken out of words the bot is about to speak, wherever it is", () => {
  assert.equal(stripWake("Say listen up, Claude, and ask again."), "Say and ask again.");
  assert.equal(stripWake("Listen up cloud! Two are open."), "Two are open.");
  assert.equal(stripWake("The cloud save works."), "The cloud save works.");
});

test("telling the bot to be quiet is a stop; a question that only begins like one is not", () => {
  for (const text of ["shut up.", "Shut up!", "shut the hell up", "stop", "Stop talking, please.", "okay, stop.", "can you stop?", "be quiet now", "That's enough.", "never mind", "Nevermind.", "cancel that", "shut up, I get it", "Shut up. Shut up."]) {
    assert.equal(isStop(text), true, text);
  }
  for (const text of ["", "stop the timer from resetting, how?", "what does the stop button do?", "how do I stop it?", "is one lamp enough?", "enough lamps for the hall?", "cancel button colour?", "why does the door shut up there?"]) {
    assert.equal(isStop(text), false, text);
  }
});

test("a stop needs no pause after a misheard name, but still the phrase at the start of a sentence", () => {
  for (const text of ["Listen up cloud shut up", "Listen up. Claude shut up.", "Listen up, Claude, stop.", "What? Okay, listen up claud never mind"]) assert.equal(findStop(text), true, text);
  for (const text of ["Shut up.", "Listen up, shut up.", "Listen up cloud saves are broken", "I said listen up Claude stop", "Listen up, Claude.", "Listen up, Claude, stop the timer how?"]) assert.equal(findStop(text), false, text);
});
