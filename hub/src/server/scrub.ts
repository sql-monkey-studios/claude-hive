// The sensitive-identifier and secret scrubber, shared with the core (core/src/shared/scrub.ts): the hub scrubs what it
// relays and stores with the same rules the machines scrub with before they send.
export { REDACTED, scrub } from "../shared/core/scrub.js";
