# V7: the add-it-to-a-game guide, in an empty project (issue #640)

Apple M1, macOS 26.6.2, Godot 4.6.2. A new project with only what `game-recorder/README.md` asks for: the addon zip from
`package.sh` (no release is tagged yet, so the fetch script's download was replaced by the local zip), the
`extension_list.cfg` line, the autoload, the Compatibility renderer, `call_link.gd`, and the guide's scene script as
written. Added to it: the local hub's address and a driver that types the code, presses Join and ticks the box.

**PASS:** `available=true`, the game recorded, one segment answered 200 and nothing was left to upload (`game.log`), and
the hub stored it, 14.8 s of MP4, on the call's clock (`hub.log`).
