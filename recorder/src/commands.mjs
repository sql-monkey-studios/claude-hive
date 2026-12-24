// What people type or press on Discord to start and stop a recording (#701). No Discord in here: discord.mjs hands every command over
// as {name, id, userId, channelId, answer}: channelId is the voice channel they are in, answer is notices.mjs privateAnswer.
//
// Every process logged in with the bot's token gets every command: the recorder of the call and the helper of each member. Discord
// takes one answer per command, so whoever answers first has it.

export const RECORD = "record";
export const STOP = "stop";
export const COMMANDS = [
  { name: RECORD, description: "Record the voice call you are in, on your own computer (its call recorder helper must be running)" },
  { name: STOP, description: "Stop recording the voice call you are in and send the notes" },
];

/** the Stop button of one recording: an old notice's button must not end a later call */
export const stopButtonId = (callId) => `stop-recording:${callId}`;
export const isStop = (name) => name === STOP || name.startsWith("stop-recording:");

/**
 * the recorder's side: `/stop` and its own button, from anyone in the channel it records
 * @param o.over    () => whether it has left the channel: a /stop after that is not for this recording
 * @param o.stop    () => void, any number of times
 */
export function makeStopper({ callId, channel, over, stop, log = () => {} }) {
  return ({ name, channelId, answer }) => {
    if ((name !== STOP && name !== stopButtonId(callId)) || over()) return;
    if (channelId !== channel.id) return void answer.say(`Only people in #${channel.name} can stop this recording.`);
    log("told on Discord to stop");
    void answer.say("Stopping. If anything was recorded, the link to the call notes is posted in the channel when they are ready.");
    stop();
  };
}
