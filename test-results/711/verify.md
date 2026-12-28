# claude-hive#711: verification on a real Windows PC

Windows 11 (build 26300), Node 26, PowerShell 5.1, Godot 4.6.2, one 1920x1200 display at 100% scaling, unlocked desktop.

## Real studio game, another window over it

Match 3 run from Godot (a temporary copy of `main`, its saves redirected), then a maximized always-on-top window over it.

```
[log] the bot sees the game's own window
uncovered: 1 picture(s) in 647 ms, problem: null
z-order (0 is front): cover 0 1920x1152, game 3 1282x832
covered: 1 picture(s) in 80 ms, problem: null
```

`match3-uncovered.jpg` and `match3-covered.jpg`: both show only the game. The first time includes starting PowerShell.

## Dummy game and browsers

Run before the last change to Edge profile names and `tar`.

```
first list (starts PowerShell and compiles): 592 ms
list: 2 1 1 1 1 1 2 1 1 1 ms
picture: 87 79 69 83 66 71 81 80 66 65 ms
frames without pictures: frames=1210 median=16.7 p99=17.6 max=18.0 over33ms=0
frames WITH pictures   : frames=1240 median=16.7 p99=17.5 max=18.0 over33ms=0
[normal] 97 ms picture=1280x897      [covered] 106 ms picture=1280x897
[minimized] "the game's window is minimized there"
[restored] 807 ms   [full] 1280x801   [exclusive] 1280x800
[closed] "no window of a studio game is open..."   [exported, renamed exe] 1280x897
all black game: "the picture came out black"
tab switched between list and picture: refused (the window changed)
closed window: refused (the window is gone)
```

- Chrome page titled "Match 3": `Match 3 - Google Chrome`. Edge: `Match 3 - Profile 1 - Microsoft Edge` (also with "and 1 more page",
  `[InPrivate]`).
- A temporary scheduled task with the helper's own launch line (`conhost.exe --headless node ...`): `pictures=3 problem=null`, no new
  console window, no helper process left behind. The task was removed.
- After the recorder exits or is killed, no helper process is left.
- `node tools/game-view-check.mjs`: opens, sees and closes the dummy game and leaves no picture on disk. Its four questions FAIL here
  because `claude` cannot sign in from inside a hive pass. **Not verified.**

## Not verified

- The bot's answers (`game-view-check.mjs` with a signed-in `claude`).
- A real `/record` call, and a stream popped out of Discord (needs a person; what Windows titles that window is not known).
- A locked screen, another virtual desktop, display scaling above 100%, several monitors, Firefox, Brave, macOS.

## Wholly covered browser page (after review)

A Chrome page titled "Match 3" in a temporary profile, on the final window list code. A wholly covered page is now not pictured.

```
[log] taking a picture of the game's own window failed: the picture came out empty: all one colour
in-front: covered=false pictures=0 problem=taking a picture of the game failed      (2 s after being raised, never drawn yet)
wholly-covered: covered=true pictures=0 problem=the game's page in the browser is completely covered by another window there, ...
uncovered-again: covered=false pictures=1 problem=null
```

The last picture showed only the test page. The Match 3 pictures above were taken before this change; a Godot game is pictured when
covered as before (the rule is for browsers only).

## After the triagemaster's review

Real Chrome, a probe page in a throwaway profile (window occlusion detection off, so that it draws while covered), the
helper before the review fixes against the helper after them, on the same window:

```
black page, 686x313    before: picture taken    after: refused, the picture came out black
black page, 506x193    before: picture taken    after: refused, the window is too small to tell
black page, 886x693    before: refused          after: refused
drawn page, 886x693    before: picture taken    after: picture taken
drawn page, 686x413    before: picture taken    after: picture taken
```

The helper's own covered-window function, called with made-up rectangles and this PC's one monitor (Chrome moves itself
back when put off the screen, so a real window could not be used):

```
on screen, nothing in front                      covered=False
wholly off every screen                          covered=True
partly off screen, the rest in the open          covered=False
partly off screen, the part on screen covered    covered=True
wholly behind another window                     covered=True
a strip left in view                             covered=False
```

The shared stream failing while the game's window is minimized, covered or absent: unit test (`screen.test.mjs`).
`npm test` in `recorder/`: 195 pass, 1 skipped, the same 2 `brain.test.mjs` failures as on `main` on Windows.
