# Windows 10.0.26300, agage-JG's laptop (issue #640, 2026-12-23)

Godot 4.6.2, the builds of workflow run 51323885987. Game and hub (`hub/test/local-call-hub.ts`) on the one computer.

- **Record and upload (V2 without the call): worked.** Two segments, 60.0 s and 30.0 s, both answered 200
  (`sample.log`, `hub.log`), on a GeForce GTX 1650 Ti. H.264, 854x480; it decodes from start to end with ffmpeg.
- **Alignment with the call's clock.** The hub places the frame at 20 s of the second segment at 12:30:44.94 UTC; the
  clock in that frame reads 07:30:44.9, which is 12:30:44.9 UTC (`frame-seg1-20s.png`).
- **V3, frame time at 60 fps (GeForce): BLOCKED by the plan's rule** (`v3.txt`). The p99 with recording off was 24.5 to
  25.1 ms, over the 20 ms the rule allows, so the baseline does not count as steady. What it measured: mean 16.67 ms off
  and on, p99 24.93 ms off and 25.01 ms on, no frame over 33 ms either way in 18005 frames each, 10 uploads.
- **Integrated graphics (Intel UHD): all four limit rows of the bench PASS** (`results-integrated.txt`).

Not done: a real call, and playing the video from the notes link in Chrome, Safari and Firefox.
