# Sample to hub on macOS, end to end (issue #640: V2 without the call, V6)

Apple M1, macOS 26.6.2, Godot 4.6.2, exported release sample at `ec5ac1d`, `record=<code> secs=90`, against
`hub/test/local-call-hub.ts` (the real call routes on 127.0.0.1). Code in `hub.log` belongs to that throwaway hub.

**Upload:** two segments stored (60.0 s and 30.0 s), both answered 200 (`sample.log`, `hub.log`).

**Alignment with the call's clock.** The hub placed the segments 9.429 s and 69.427 s into a call that began at
06:44:00.050 local. The sample draws the wall clock, so each frame says when it was really taken:

| Frame | Where the hub puts it | Clock in the picture | Difference |
| --- | --- | --- | --- |
| segment 0 at 32 s | 06:44:41.48 | 06:44:41.4 | 0.08 s |
| segment 1 at 20 s | 06:45:29.48 | 06:45:29.4 | 0.08 s |

The clock shows tenths, cut not rounded. Game and hub ran on one computer, so this leaves out a difference between two
computers' clocks, which the hub corrects with `sentAt` (covered by `hub/test/call-screen.test.ts`).

**Only the game, no sound (V6).** `ffprobe` shows one stream in each file: H.264 video, 854x480. From about 06:44:36 to
06:44:51 a second program's borderless, always-on-top magenta window, larger than the sample's, was open over it;
`frame-seg0-32s.png` falls inside that time and shows only the game. The display was asleep, so no screenshot of the
two windows could be taken.

Still a person's (V2): a real call, and playing the video from the notes link in Chrome, Safari and Firefox.
