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
