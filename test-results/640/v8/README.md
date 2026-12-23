# V8: uploads do not cause lag (issue #640)

Apple M1, macOS 26.6.2, the sample run from source, against `hub/test/local-call-hub.ts` on 127.0.0.1. `lag.py` is the
link: a proxy whose upstream bytes drain at 3 Mbit/s, with a small request through it every 100 ms. **This is a
simulated link, not a real one.** Lines of `lag.txt`:

| Case | Pings | Median | p99 | Worst |
| --- | --- | --- | --- | --- |
| no upload | 1176 | 2.9 ms | 4.6 ms | 7.3 ms |
| with upload (two segments) | 1181 | 1.6 ms | 15.3 ms | 15.8 ms |
| held, past the cap (first run) | 2652 | 1.5 ms | 14.9 ms | 16.2 ms |
| held, past the cap (rerun) | 3936 | 2.0 ms | 15.3 ms | 26.9 ms |

**PASS:** against no upload, the median did not rise (limit 10 ms) and the p99 rose by 10.7 ms (limit 30 ms).

The held case ran a copy of the sample that turns the hold switch on itself. In the first run the script closed the
link while the segment sent past the cap was still going up (125 kB/s for 3.7 MB), so the sample's last uploads failed;
those latency figures are kept, and its logs are not. In the rerun all five segments were stored (`hub-held.log`,
`sample-held.log`).
