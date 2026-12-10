# Rabot app — notes

App for the Rabot self-balancing robot (firmware: Documents/Arduino/selfBalancingRobot).
Same controls as balanceBridge/drive.py + live telemetry. Started 2026-12-07.

## Layout
- `web/` — the whole UI (index.html, style.css, app.js). Shared by both apps.
- PC: Electron (`main.js`, `preload.js`). Web Serial opens the robot's Bluetooth COM
  port; `select-serial-port` hands the port list to the page's picker (remembers the
  COM name in localStorage). Hardware acceleration OFF (GPU process crashed -> blank window).
- Android: `android/` — Java `MainActivity` = WebView on `file:///android_asset/index.html`
  (assets = ../../web) + `window.AndroidBT` (paired(), connect(addr), send(text), close())
  over classic RFCOMM SPP (UUID 1101). Results back via `rabotNative.data/status`.

## Run / build
- PC dev: `node_modules/electron/dist/electron.exe .`  (npm start)
- PC installer: `npm run dist:win` -> release/Rabot-Setup.exe
- Android: `cd android && ./gradlew assembleDebug --offline` -> copy to release/Rabot.apk
  (signed with ~/.android/debug.keystore, same as YapApp local builds)
- Screenshot check: `RABOT_SHOT=out.png electron .` saves the page after 2 s.

## Protocol (robot firmware, unchanged)
- Keys: f/v/g/h hold-to-drive (repeat every 120 ms; robot stops 350 ms after the last),
  space stop, r arm, x motors off, c crouch, s stand, w wander toggle, t telemetry TOGGLE.
- Telemetry lines: `tilt .. gyro .. vel .. pos .. lean .. out .. front <mm> up <mm> bat <V> x <cm> y <cm> hd <deg>`
  (5 Hz over BT), `[idle] tilt .. front .. up .. bat ..` when stopped. num() matches whole words only (x / y / up).
- Since 2026-12-08: `u` toggles auto-duck (robot answers "auto-duck on/off", starts ON after reset);
  line commands end with a newline: `!go 40`, `!go -40`, `!turn 90` (+ = LEFT), `!square 40`, `!poly 3 40`,
  `!zero`, `!odo`, `!stop`, `!boot`. Robot prints "go ..", "turn ..", "moves done: ..", "moves stopped: ..". Telemetry starts OFF after a reset: the app
  sends `t` if nothing arrives for 2.5 s (max every 5 s).
- Only one program can hold the COM port: close the app before running bridge.py, and vice versa.

## Status 2026-12-07 (end of day)
- Both apps WORK with the robot: PC (COM7) and Android (Xiaomi phone, installed via adb; MIUI needs "Install via USB" on).
- Layout v2: everything on one screen (state pill in header, 4-stat row, chart, one-line log on phones, STOP in the centre of the arrow pad, landscape = side by side). Arrow keys 76 px (user: keep them big).
- Not on GitHub yet (asked, no answer). No PC installer built yet (`npm run dist:win` when wanted).

## 2026-12-08 — app update for the new firmware
- Front card shows the up laser; chart card has Tilt / Path tabs + live "x y cm · heading". Path = track since Zero
  (start = green dot, forward = up, left turns go left, grid 50 cm, robot arrow). Move buttons switch to Path.
- New buttons: Duck (u), distance field (5..300 cm), Go / Back / Zero / turn left 90 / turn right 90 / Square / Triangle.
- PC keyboard: `u` too; typing in the distance field doesn't drive (Enter leaves the field).
- Robot's BT port is now COM6 (re-paired 2026-12-08); the PC app remembers the COM name, pick COM6 if asked.
- Built: PC runs from source (npm start); Android APK -> release/Rabot.apk, INSTALLED on the phone 2026-12-08 (adb is at ~/AppData/Local/Android/Sdk/platform-tools/adb.exe, not on PATH).

## 2026-12-08 — Draw tab: draw a path, Rabot drives it (user's idea)
- Draw tab: fixed 3 m view (50 cm grid) centred on the robot when you start; draw with finger/mouse.
  Line -> Ramer-Douglas-Peucker (4 cm) -> legs >= 10 cm, max 40 points; the end point is always kept.
- "Drive it": ONE leg at a time from the robot's REAL pose: bearing to the next point minus heading ->
  `!turn a` (skipped if < 4 deg) + `!go d`, then waits for "moves done: odo x .. y .. heading .." (that line
  gives the exact pose) -> next leg. So turn/distance errors don't add up. "Stop" sends `!stop`.
  Ends on "moves stopped" (e.g. can't turn), fall or motors off. Turns are + = LEFT like the firmware.
- Fixed: "moves stopped" used to be read as "robot stopped" (regex now ^(fallen|stopped)).
- Dev test without the robot: `RABOT_TEST=dev/drawtest.js RABOT_SHOT=out.png electron .` (simulated robot
  answers each leg; prints the commands sent). 2026-12-08: L + left curve -> go 92, turn 35, go 25, turn 36, go 25. OK.
- APK rebuilt + installed on the phone. REAL ROBOT TEST 2026-12-08: drove a drawn "L" correctly (user).
- 2026-12-08: drawn line starting within 30 cm of Rabot starts AT Rabot (it used to turn to a point beside it,
  creep there and turn again = "looking around"); legs < 8 cm skipped.
- 2026-12-08: GOING AROUND OBSTACLES on a drawn path (app only, no firmware change). During a go, front laser
  < 35 cm (and closer than the point it's driving to) for 3 telemetry lines -> `!stop`, then look 45 deg to the
  side that worked last time, else -45, 90, -90; first direction with >= 60 cm free -> go 35 (side step) ->
  turn back parallel -> go 40 past it (if still blocked: another detour) -> re-aim at the same point.
  Max 6 detours per point, then "blocked, couldn't get around". Needs telemetry (front) on.
  Sim test: dev/avoidtest.js (30x30 cm box on a 150 cm line) -> goes round on the left, clears it by ~10 cm.
  Lasers can't see LOW things (< ~15 cm): those still get hit. REAL TEST 2026-12-08: went around a chair OK (user).

## 2026-12-09 — Draw is its own full-screen window (user: more usable, zoom)
- "Draw" tab button opens #drawWin (full screen, own canvas #drawCv); ✕ or Esc closes it. Main chart keeps Tilt/Path.
- Zoom: mouse wheel / 2-finger pinch / − + buttons (40 cm .. 30 m across, around the cursor/fingers).
  Pan: right- or middle-drag / 2 fingers. ⌖ = centre on Rabot. Grid adapts (10 cm .. 5 m).
- A 2nd finger landing while drawing cancels that stroke (restores the old line) and becomes a pinch.
- APK built + INSTALLED on the phone 2026-12-09 (pinch zoom not yet tried by user).
- setView("draw") still works (opens the window), so dev/drawtest.js and avoidtest.js are unchanged.

## 2026-12-09 — Saved paths
- Draw window: "★ Paths (n)" opens a panel: name + "Save this line", list with Load / 🗑 (tap twice: "Delete?").
- localStorage `rabotPaths` = [{name, at, len, pts}] (per device: PC and phone have their own lists).
- pts are RELATIVE to Rabot's pose when saved ([forward cm, left cm]); Load maps them onto Rabot's CURRENT
  pose (no pose = origin, heading 0) and zooms to fit. So a saved shape is always driven "from here".
- Sim test 2026-12-09: L saved at (0,0,0°), loaded at (100,50,90°) -> ends at (50,150). OK. APK installed.

## 2026-12-09 — "ended 1 m from start" on a there-and-back path
- Real tests (bridge, COM6): standing still 30 s = gyro drift ~0; `!go 60 / !turn 180 / !go 60` x2: odometry said 8-16 cm
  off, user measured 5-10 cm -> ODOMETRY IS FINE (turns stay < ~100 deg/s, no gyro clipping).
- Likely cause: a stuck turn -> firmware "moves stopped: can't turn" -> app ENDED the whole path there.
  Fix: "can't turn" in a leg -> re-plan the same leg from the real pose (max 3 tries); last point checked:
  > 10 cm off -> up to 2 correction legs. Sim test OK. APK installed 2026-12-09.
- 2026-12-09 "Drive it does nothing" on the phone: user drew a ~20 cm triangle zoomed in to 0.4 m -> 1 point at Rabot
  -> "done" at once, and the message was in the log hidden under the Draw window. Now: log lines show in the Draw
  window's text for 4 s; a drawing under 15 cm of driving says "too small to drive" and Drive it is disabled.
- 2026-12-09 after the firmware turn-push fix (see selfBalancingRobot NOTES): drawn paths from the phone end "pretty good" (user).

## 2026-12-09 — MAP (step 1 of "SLAM"): occupancy grid from the front laser
- Shown UNDER the Path view and the Draw window (user's choice, no separate tab). Path view auto-fit includes the walls.
- Every full telemetry line (5 Hz): ray from pose (+4 cm laser offset) along heading; cells (5 cm) on the way = free,
  hit cell = wall (log-odds L_HIT 1.4 so one hit shows; free 0.35). front -1 = nothing within 1.2 m -> weak free to 80 cm.
  Skipped: |tilt| > 6 (laser may see the floor), front < 60 mm. Walls drawn white, seen-free faint green.
- Draw window buttons: "⟳ Scan" = `!turn 360` (slow spin, laser sweeps round), "✕ Map" (tap twice) clears.
- Drawn route crossing a wall cell -> "⚠ crosses a wall on the map" (still drivable; detours handle it).
- Map is in odometry coordinates: "odo zeroed" (Zero button) CLEARS it. Saved in localStorage `rabotMap` every 3 s.
  A Rabot reboot also resets odometry to 0 without telling: then the old map is misaligned (Clear it).
- Sim test: 2 x 1.5 m room + 30 cm box, scans at 2 spots -> walls + box in the right places, warning OK.
- Dev: capturePage fails when the laptop screen is off -> export the canvas: test returns dcv.toDataURL(), decode it.
- APK installed 2026-12-09.
- NEXT (step 2): match laser hits against known walls to correct drift (real SLAM).
- 2026-12-09 SAVED MAPS: "★ Saved" panel (was ★ Paths) has Saved paths + Saved maps. Map = grid string as-is
  (odometry coords from the Zero spot), localStorage `rabotMaps`. Load replaces the current map and fits it on screen.
  Reuse = same start spot + direction, Zero, then Load (Zero clears the map, so load AFTER zeroing). Sim test OK.

## 2026-12-09 — step 2: map keeps Rabot's position right ("localisation")
- pose = CORRECTED pose (corr {dx,dy,dth} on top of odometry, localStorage `rabotCorr`); rawPose = robot's own.
  Everything (follow, Path, Draw, map) uses pose. Zero / Clear map / Load map reset corr to 0.
- Laser rays are HELD (mapRay) until 20 hits or 8 s, then localise(): try shifts +-20 cm (2.5 steps) x +-8 deg (2 steps),
  refine 1 cm / 0.5 deg; score = hits on a "near wall" field (wall 1, next 0.6, 2 away 0.25) minus a small penalty
  for big changes. Accept if score >= 0.45 n AND better than no change by >= 0.2 n. Then the held rays go into the map
  at the corrected pose (so a scan is never matched against itself). Needs >= 30 wall cells, else rays map directly.
- Sim (room + box, odometry drifted 12 cm / -8 / +5 deg): position back to 1-4 cm; heading only partly (0-5 deg left);
  no-drift control: no false corrections (with the 0.2 n rule; 0.12 n gave a 4 cm false fix). Log: "map: position fixed by ..".
- Limits: only small drift (+-20 cm, +-8 deg per match); carried somewhere else = not found (needs global relocalisation).
- Firmware (2026-12-09, needs flashing): heading no longer resets after a fall + stand up (x, y were already kept).

## 2026-12-09 — "📍 Find me" (global relocalisation)
- Real wander test (user screenshot): lost by ~4-5 m after 2 FALLS (not picked up). Falls wreck the gyro heading
  (it only measures yaw while upright) -> everything after is rotated around the fall spot.
- Find me (Draw window): `!turn 360`, ALL rays held (findMe.rays, not mapped), on "moves done" (or can't turn):
  every seen-FREE cell (10 cm) x 0..356 deg (4) scored on a Float32Array wall field; best must be >= 50% of hits,
  >= 1.12x the best pose > 60 cm / 30 deg away (look-alike check), and better than the current pose; then corr set
  so the end pose = found pose, then the local localise() fine-tunes. Then the rays go into the map.
- After a fall (+ armed again) the app logs "it fell, so it may be lost: press 📍 Find me".
- Sim: odometry 1.8 m / 95 deg off -> found within ~4 cm / 0-4 deg, 3/3 runs, ~20 ms (5 x 3 m room, 250 spots).
- APK installed 2026-12-09.
- 2026-12-09 REAL Find me test FAILED (user moved Rabot 2 m, "map completely unsynced"). Bug: a FAILED Find me still
  flushed its scan into the map at the wrong pose. Fix: LOST state = map paused (mapRay drops rays). Set by a fall,
  a failed Find me, or wheels > 15 rad/s for 2 lines (lifted/carried while armed). Cleared by a good Find me,
  Zero, Clear map, Load map. Draw text "⚠ lost — map paused, press 📍 Find me" (Find me button turns green).
  Find me messages now show scores: best %, next-best %, here %, hits. Sim: fail case leaves map untouched. APK installed 2026-12-09.

## 2026-12-10 — blocked by something LOW (laser can't see it)
- Firmware now says "go: blocked after X of Y cm" + "moves stopped: blocked" when the wheels stall during a go
  (before: fake "moves done" + kept pushing). Odometry itself was fine in the book tests.
- App: markBlocked() puts wall cells (L_MAX) 9 cm ahead, +-8 cm wide, in lowBlocks (free rays can't erase them;
  cleared with the map). Following a drawn path: blocked -> mode "backoff" (go -12) -> startDetour.
- APK installed 2026-12-10; real test through a book = NEXT.
- User idea (2026-12-10): "Come here" = tap your spot on the map, Rabot drives there (phone GPS/Wi-Fi location far too
  coarse indoors; BT RSSI hot/cold explained, not built). Rename Find me -> "Where am I?" when building it.

## 2026-12-10 — 🏃 Come here (+ Find me renamed "📍 Where am I?")
- Come here -> tap where YOU are on the Draw map -> lookAround (turn 360, globalLocalise with near = +-100 cm / +-25 deg
  around the current pose; whole map if lost; failed match = keep wheel pose, drop the rays) -> planRoute (A* on the 5 cm
  grid, walls grown 15 cm, unknown = free, then shortcut to corners) -> drive it with the follow code; legs are cut so it
  looks around every LOOK_EVERY 150 cm (follow.since / follow.partial). Stops COME_STOP 30 cm before you.
- Sim: dev/cometest.js (wall between Rabot and you, open at one end): goes around the end, stops 30 cm short.
- Map < 30 walls -> look-around skipped (nothing to match).
- APK installed 2026-12-10; real test = NEXT.
- Sync from ANY start spot (2026-12-10): connect (with a map), Load map and a robot reboot ("Rabot balance" banner) set
  lost = "not synced"; Come here then searches the WHOLE map on its first spin (no same-spot + Zero needed any more);
  if that fails it stops ("not synced ✗") instead of driving on a wrong pose. Don't press Zero to reuse a map (Zero clears it).
  APK built; NOT installed yet (phone unplugged).
