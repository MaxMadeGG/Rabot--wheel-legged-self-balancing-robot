# Rabot (was Chickbot) — notes

## Status (2026-11-25)

The M1 stutter / weak-torque fault is **fixed** and the fix is in
`selfBalancingRobot.ino`, flashed to the robot. Tested with wheels in the
air only. Balancing has **not** been tested since: the robot is not yet
mounted in the body.

| at ±3 V, wheels free | M1 before | M1 now      | M2          |
|----------------------|-----------|-------------|-------------|
| speed                | 1 rad/s   | ±71.5 rad/s | ±74.8 rad/s |
| speed ripple         | —         | 12 %        | 2 %         |

**Next:** build the body and test balancing. A healthy boot log shows:

```
M1 encoder CONF ok
M2 encoder CONF ok
calibration loaded
```

## What was wrong

### 1. M1's encoder updated only every ~100 ms (the stutter)

M1's AS5600 has garbage burned into its one-time-programmable (OTP)
config: ZMCO = 3, meaning it has been burned 3 times. The CONF register
read 0xF6EF:

- power mode LPM3, which polls only every 100 ms
- hysteresis 3
- slow filter
- watchdog on

M2's chip is clean, with CONF = 0x0000 and ZMCO = 0. The likely cause is the
old SDA/SCL short in the encoder cable, which put random writes on the bus.

Closed-loop FOC on an angle up to 100 ms old cannot work above a crawl:
the motor heats up instead of turning. Open-loop tests don't use the
encoder, which is why they showed both motors as equal. Turning the wheel by
hand is too slow for the delay to matter, which is why the encoder looked
fine that way.

**Fix:** `resetEncoderConf()` writes CONF = 0 (normal mode) to both encoders
at every boot and reads it back. The register is writable in RAM, but
the burned values return on every power-up, so the write has to happen each
boot.

### 2. M1's encoder has a repeatable angle error (the leftover roughness)

The error is about ±35 electrical degrees (±5° mechanical) and repeats twice
per mechanical revolution. Two measurement runs matched within 1°. M1's AGC
reads 128 (maxed) with the magnet-too-weak flag set. Both magnets are
mounted the same way at 1 mm, so the damaged chip is the likely cause rather
than the magnet.

**Fix:** a harmonic correction, `ENC_HARM` / `encCorr()`, is subtracted from
the electrical angle in `setTorqueAt()` and in `calibrate()`. With it, M1's
residual error drops from 79° to 7° peak-to-peak.

**If you replace or move either encoder or magnet,** set that motor's row
in `ENC_HARM` to zeros, then re-measure (see below). A new AS5600 board for
M1 would most likely fix both problems in hardware.

### Things in the old debug README that were wrong

- **"Both offsets should agree because the motors are identical."** They
  don't have to. Each offset depends on how that motor's magnet happens to
  sit on its shaft.
- **"The bad sweep overwrote the good offset and made M1 slow."** The 24 Nov
  recalibration moved M1's offset by only 6 electrical degrees. That was
  never the cause.

## Calibration (NVS namespace `chickbot`)

| Key    | Value  |
|--------|--------|
| `off0` | 0.3358 |
| `dir0` | -1     |
| `off1` | 5.7067 |
| `dir1` | -1     |

Saved 2026-11-25. These offsets are measured *with* the `ENC_HARM`
correction applied. If you zero the correction, re-check the offsets.

## Tools: `Documents/Arduino/foc_diag`

`foc_diag.ino` is a serial-driven test sketch: it only writes to flash when
sent `save`. `foc_tool.py` drives it from the PC (`pip install pyserial`).
Every run is appended to `foc_runs.log`.

Commands, with wheels off the ground:

```
python foc_tool.py spin          both motors at ±3 V with stored calibration
python foc_tool.py map 0         encoder error vs position for M1 (1 = M2) -> CSV
python foc_tool.py sweep 0       offset sweep (always run on the good motor first)
python foc_tool.py drift 0       magnet-slip test
python smooth_test.py [--corr]   speed + ripple, 1 to 5 V, both motors
```

Raw sketch commands at 115200 baud:

- `regs`: dumps both AS5600 configs.
- `wconf <m> 0`: clears CONF on motor m.
- `scan <V> <revs>`: raw open-loop encoder trace.

To redo `ENC_HARM` after replacing an encoder:

1. Run `map` on that motor.
2. Fit harmonics 1 to 3 of `mean_err` against mechanical angle, using bin
   centres at +2.5°.
3. The 6 numbers are, in order, c1 s1 c2 s2 c3 s3, in electrical degrees.
4. The new offset for that motor is the `implied_off` value that `map`
   prints.

## Uploading

Auto-reset into download mode often fails ("Wrong boot mode 0x16"). To
upload by hand:

1. Hold BOOT.
2. While holding it, tap EN.
3. Release BOOT.

Fixes to try: a 10 µF capacitor between EN and GND. If that doesn't help,
unplug the servo on GPIO 12 while uploading; GPIO 12 is a strapping pin.

Close the Arduino IDE completely before uploading with other tools. Its
background serial-monitor process keeps COM3 locked.

The pre-fix sketch is saved as
`selfBalancingRobot_before_encoder_fix_2026-11-25.ino.bak`.

## 2026-12-05 — SV1 servo connector fault (open)
- Board now on COM5.
- Servo on SV1 (GPIO 33) didn't move. Swapping servos: any servo on SV1 is dead, both work on SV2 -> the SV1 connector/board side is faulty, not the servo or the code.
- ESP32 pad output verified correct on both GPIO 33 and 12 (50 Hz PWM read back). Note: digitalRead(33) returns 0 unless gpio_input_enable(33) is called; that's normal.
- Remaining suspects: GPIO33 -> SV1 header track/solder joint, or SV1 header 5V/GND.
- Check: flash a 1 Hz toggle on GPIO 33, meter SV1 signal pin vs GND (should flip 3.3/0 V), 5V pin (~5 V).
- Workaround if the track is broken: jumper free GPIO 32 (or 13/4) to the SV1 signal pin and set `SV1 = 32`.
- The board currently has the toggle test sketch on it: reflash this sketch when done.

## 2026-12-06 — servo fixed
- The servo problem was a wrong pin: the servo that was on GPIO 12 is now on GPIO 13. Sketch changed to `SV1 = 33, SV2 = 13`. Bonus: GPIO 12 is a strapping pin, so moving off it should also help uploads.
- The sketch had been overwritten by mistake; it was restored from the IDE's Nov 29 build cache (the same firmware as the Dec 5 build). The overwritten version is saved as `pasted_by_mistake_2026-12-06.ino.bak`.
- Later 2026-12-06: one motor (M1) stuttered again because the board was running the mistakenly pasted "FOC spin test" sketch, which does NOT reset the AS5600 CONF. Reflashed the balance sketch (SV2 = 13) over COM4: boot log shows both "CONF ok" + "calibration loaded", auto-arm on.
- NEXT: test balancing. Saved balance point reads 100.0 deg while tilt lying down was -110.9: looks wrong. If it won't stand, hold it upright and send `b` to save the balance point.
- Board is on COM4 now. Close the Arduino IDE fully before uploading/reading with other tools.

## 2026-12-06 evening — stutter/weak motors = bad offsets (fixed)
- Spin test now lives in `../focSpinTest/` (the pasted sketch + encoder CONF reset at boot + offset tools: `[`/`]` ±0.1 rad, `{`/`}` ±0.02, `w` save offset of active motor to prefs).
- Both stored electrical offsets were wrong: at 2 V M1 did +45 / -78 rad/s fwd/rev, M2 -21 / +89 (a good offset gives equal speed both ways).
- `focSpinTest/sweep.py COM3 <0|1>` sweeps the offset ±1.2 rad and prints fwd/rev speed. Best: M1 -0.48 rad, M2 +1.04 rad.
- Saved: off0 = 6.1390, off1 = 0.4635 (were 0.3358 / ~5.70). Now M1 +65/-64, M2 -62/+62 rad/s at 2 V.
- Opening COM3 does NOT reset the board (scripts must select the motor themselves).
- Board currently runs the spin test (coasting). Reflash this balance sketch to balance; it loads the new offsets.
- Verified with ENC_HARM correction added to focSpinTest: saved offsets give M1 +52.6/-49.5, M2 -52.8/+53.0 rad/s at 2 V (lower battery) -> offsets kept.
- IMU axes checked on the new board: tilt tracks smoothly, gyro and accel agree. Upright ~ -2, forward (laser side) = NEGATIVE tilt, back = positive. Axis constants left as they are.
- Balance point re-saved with `b` while held at the self-balancing angle: -0.9 deg (was a bogus 100.0).
- Board runs the balance sketch; auto-arm was turned off with `x` (a reset turns it back on).

## 2026-12-06 evening — M2 pushed the wrong way (fixed)
- User saw the wheels turn opposite ways while balancing. Spin test: +2 V turned M1 angle + but M2 angle - -> M2 offset was off by pi (commutation still smooth and symmetric, so speed sweeps can't see it). A speed-symmetry sweep finds offset OR offset+pi: always also check that +V gives +rate on BOTH motors.
- Fix: off1 += pi -> off1 = 3.6035 (off0 = 6.1390). Both motors now +V -> +rate, ~63 rad/s at 2 V.
- Effect before fix: only M1 fought falls and the computed wheel speed cancelled to ~0.
- Live tuning setup: balanceBridge/bridge.py (holds COM3, logs runs.log, sends keys appended to cmd.txt), camrec.py (webcam clip per run in clips/). Telemetry now 20 Hz with gyro rate.
- Runs before this fix (one motor reversed) are not meaningful for tuning; 8 V helped then only because of that.

## 2026-12-06 — first real balancing + live tuning
- Wheels were driving the wrong way after the M2 fix -> MOTOR_SIGN flipped to { +1, -1 }.
- Bug fixed: at arm, encoder angles reset but prevAngle didn't -> fake wheel speed spike (vel -2190) -> violent start. `freshStart` flag skips the first tick's speed.
- Balance point: true balance is +1.1 deg (robot rolls at constant speed while tilted +1.2..+1.9 when set at -2.4). It LOOKS 5-10 deg tilted back: centre of mass is forward of the axle. User chose to keep it (fix = move battery back / leg servo angle).
- Live A/B tuning (20-30 s windows, balanceBridge/ab.py): kd 0.02 -> 0.05 (gyro wobble 3.07 -> ~1.7 deg/s; 0.06 no better), kv 0.30 -> 0.40 (pos swing 0.42 -> 0.19; 0.45 no better). Written into the sketch as defaults.
- Run from 18:32:25 balanced 10+ minutes (beats the 356 s perfboard benchmark), USB cable attached (slack).
- kp 1.0 -> 1.2 live: pos swing 0.23 -> 0.10 (1.1) -> 0.01 (1.2), wheels nearly still. User: "really nice".
- FINAL TUNED: kp 1.2, kd 0.05, kv 0.40, kpos 0.05, maxV 6.0, balance +1.1 (saved in NVS). Defaults written into the sketch.
- Eyes added (GPIO 15 L, GPIO 2 R, plain digitalWrite, NO LEDC): balancing = on + natural blink every 3-6 s; waiting = same; arming countdown = fast flicker; just fell = dizzy L/R alternate; stopped (x) = short flash every 2 s. updateEyes() at top of loop(), non-blocking.
- Eyes v2: brightness via sigmaDeltaAttach/Write (312.5 kHz, separate from LEDC). Awake = random glance (one eye dims to 60/255 for 1-2.5 s every 3-8 s, 150 ms fade) + blink. EYE_DIM sets how dim.
- Arming window START_WINDOW 5 -> 2 deg. Eyes guide the hand: dim = within 12 deg but not in window, flicker = in window + still (arming).

## 2026-12-07 — crouched balancing works
- Crouch is now a balancing pose: each pose has its own balance point (NVS `bal2` standing, `balC` crouched); `b`/`5`/`6` edit the current pose's. `c`/`s` cut the motors before moving the legs (servoRamp blocks ~1 s).
- Crouch made shallower (user: "a tiny less down", buzzed before): SV1 2300->2100, SV2 701->900.
- Pose saved to NVS `crch`: a reset boots in the same pose (legs no longer snap to standing).
- Brownout reset -> auto-arm OFF (it used to re-arm in the user's hands and brown out again in a loop). Battery V printed at boot (8.29 V today).
- Brownouts seen 16:07 while crouched + held, with battery at 8.3 V -> NOT a flat battery; cause unknown (servo stall current? shared ground?). USB (COM3) also dropped twice around then. Not seen again after the shallower crouch.
- Crouched balance: first try with the standing gains (kp 1.2 kd 0.05 kv 0.40) = rock steady (tilt sd 0.13 deg, wheel pos sd 0.005 rad). Hand-found balance 1.9 was ~1 deg high (ran 3 turns, then sat pinned at lean -1); re-saved live with `b` -> balC = 1.1, same as standing.
- Old sketch: selfBalancingRobot_before_crouch_2026-12-07.ino.bak
- Crouched balance point fine-tuned to 0.9 with the new `,` `.` keys (±0.1 deg).

## 2026-12-07 — stand up / crouch WHILE balancing (works)
- `s` / `c` now run without stopping the motors: updateLegs() (non-blocking, top of loop) moves the legs in TURNS, 20 us per step, one leg every 120 ms (user's idea), ~3 s total. Balance point is blended between balC and bal2 as the legs move.
- First test: stand-up tilt +0.8..+1.8 deg, motors <= 1.2 V; crouch tilt +0.9..+2.5, <= 1 V, rolled ~4 rad. Same gains as standing.
- After an upload the board once sat in "waiting for download" (DOWNLOAD_BOOT) — toggling RTS (dtr False, rts pulse) from pyserial booted it normally.
- NEXT ideas: hold position better during the move (it rolls a bit), faster move, crouch/stand on a button or automatically.
- Leg-by-leg (50 us / 300 ms) then both-together (10 us / 60 ms, current code): the RIGHT leg won't lift the body when standing up (user had to help); crouching is fine. Cause = the right leg's SPRING is too weak (user confirmed 2026-12-07). Mechanical fix needed (stronger spring / more pre-tension); code is fine.

## 2026-12-07 — driving + turning (works)
- Keys: `f`/`v` drive target ±1.5 rad/s per press (max 9, slewed 4 rad/s²), `g`/`h` turn ±0.3 V per press (max 1.5, slewed 3 V/s), space = stop both. Drive = posTarget moves at driveCmd and kv aims at (wheelVel - driveCmd). Turn = +turnCmd on motor 0, -turnCmd on motor 1 (avg position unchanged).
- `balanceBridge/drive.py`: arrow keys -> f/v/g/h, space, c/s/x/r (needs bridge.py running). First test: forward, turn, back to -3 rad/s, stop — stayed up. Turn direction vs arrows not confirmed yet.

## 2026-12-07 — Bluetooth + name
- Robot renamed **Rabot** (user's choice). Bluetooth Classic SPP name "Rabot" (BluetoothSerial). Output goes to USB + BT (DualOut `Out`), keys accepted from both. Pair in Windows -> it gets a COM port -> bridge.py / drive.py work unchanged on it.
- Flash now 87% (BT stack). Pre-BT sketch: selfBalancingRobot_before_bt_2026-12-07.ino.bak
- Gotcha: `arduino-cli upload` without compiling first uploads the OLD build.
- Paired 2026-12-07: Rabot = **COM7** (outgoing SPP port; COM6 is the incoming one, unused). `python -u bridge.py COM7` drives it with no cable.

## 2026-12-07 — front laser + battery guard
- Front VL53L0X: XSHUT 32 low/high at boot, init, moved to 0x30, continuous 50 ms; updateLasers() polls the ready flag every 25 ms (non-blocking, bus 0 shared with encoder A + MPU). Up laser (XSHUT 4) held OFF for now. Readings fine 50 mm..1.2 m, -1 = nothing.
- Driving toward the laser (FRONT_IS_FWD +1 = Up arrow, confirmed): slows from 600 mm, stops at 250 mm. User test: stopped before the wall.
- Battery: updateBattery() every 100 ms, smoothed ~2 s; < 6.8 V for 3 s -> battLow: crouch, eyes fast blink, no driving; < 6.4 V for 3 s -> motors off. `bat` in telemetry. Read 8.1-8.25 V today.
- A fall at 17:32 during turning: wheels jumped by themselves (vel +7.9 from calm, out 0.3 V) — user also heard motor STUTTER. Battery was 8.25 V, so probably not the pack. Unresolved; watch `bat` + stutter. Suspects: laser traffic on encoder A's bus, BT load, turn voltage.
- 17:41 fall (86 s run) = same signature: calm, then wheel pos jumped 0.77 rad in one sample (vel -14), out saturated wrong way. Read "succeeds" but wrong angle (enc glitches 0). FIX: glitch filter in updateAngle (ENC_JUMP_MAX 0.25 rad/tick, reject up to 3 in a row, counted as enc glitches).
- BT telemetry lagged ~15 s at 20 Hz (keys arrived bunched) -> BT gets every 4th telemetry line (btMute), USB all.
- battLow now recovers (> 7.3 V for 3 s). Boot with battery switch OFF reads ~4.7 V (USB backfeed) — not a dead pack.
- Gotcha again: bash heredoc turns "\n" in Python strings into a real newline -> write patch scripts with the Write tool.

## 2026-12-07 — wander mode (key w)
- `w` toggles: cruise 3 rad/s -> front < 450 mm: stop (< 200 mm: back off 0.7 s) -> turn random way until > 800 mm / nothing seen for 250 ms -> cruise. Turning > 4 s = flip direction. Arrow/space/x end it; fall or battLow end it. Eyes look toward the turn (one bright, one dim). drive.py sends w and space.
- Pre-wander sketch: selfBalancingRobot_before_wander_2026-12-07.ino.bak
- Wander v2: turn while looking 0.5 V (0.9 nearly tipped it); STUCK detection: cruising >1.5 s but wheelVel < 1 rad/s for 0.8 s -> 'wander: stuck', posTarget reset, back off + turn.
- Wander v3: got stuck in a loop on a LEGO plate (laser can't see it -> 'clear' at once -> tiny turn -> same plate). Now escalating escape: repeat bumps within 8 s -> back off 0.9..1.8 s and turn at least 0.6..2.4 s, same direction.
- v3 on the LEGO plate: never logged 'stuck' (wheels probably slipping/rocking on it, speed stayed > 1 rad/s). User: drop the idea for now (2026-12-07). Code left in, harmless.
- LATER (user plan 2026-12-07): odometry/SLAM (straight lines, perfect shapes, mapping) — only once BOTH lasers work and the legs work perfectly (right spring fixed). Needs wheel diameter + wheel spacing (mm).

## PLAN (user, 2026-12-07)
1. TODAY: a real app "Rabot" for Android + PC — same controls as drive.py (hold-to-drive, turn, crouch/stand, arm/stop, wander) + live telemetry (tilt, speed, front laser, battery...). Decision: NATIVE apps, KEEP classic Bluetooth SPP (robot unchanged): Electron .exe on PC (SPP COM port, e.g. COM7) + Android APK (Bluetooth-serial). Same stack as YapApp.
2. Later: odometry -> SLAM (straight lines, perfect shapes, map) using encoders + both lasers.
3. Fix legs: stronger right spring, then re-test crouch/stand while balancing.
4. Lasers: get the up laser (XSHUT 4) working when standing; then use both.
(User's stated order: odometry/SLAM, legs, lasers — but earlier said SLAM only once lasers + legs work, so legs/lasers come first in practice.)

## End of 2026-12-07
- Rabot APP done and working on PC + Android (C:\Users\lucie\rabot-app, see its NOTES.md). Close the app before running bridge.py (one COM7 user at a time).
- Next session candidates (user's plan): fix right leg spring -> re-test crouch/stand; up laser; later odometry/SLAM.

## Wheel sync / heading hold (2026-12-07, WORKS: stays straight on crumbs, user confirmed)
Problem: robot spins in place when one wheel hits a crumb / sand grain (one wheel held back, the other keeps driving).
Fix: twist = (p0 - p1)/2 (signed wheel angles) = heading. When not steering (turnTarget 0 and turnCmd ~0) a PD holds twistTarget:
yawV = 2.0*e - 0.05*twistVel, capped ±2 V, added +yawV to M1 / -yawV to M2 (like turnCmd). While g/h or wander turns, twistTarget follows.
Error > 1.5 rad -> target dragged along (no endless fight if picked up/spun by hand). Key `y` toggles it (default ON) for A/B tests.
Backup: selfBalancingRobot_before_wheelsync_2026-12-07.ino.bak. If it oscillates side to side: lower K_TWIST or raise KD_TWIST.
Bench test key `Y` (only when not balancing, robot on its back): +0.5 rad twist step then back. Result 2026-12-07: sign CORRECT, settles ~100 ms, ~9% overshoot, residual ~0.012-0.025 rad (cogging). Opening COM4 printed a boot banner this time (board may reset on port open after a flash).

## 2026-12-08 — smart wander v4 (FLASHED 2026-12-08 via COM4, boots fine; not yet tested driving)
User report: in wander it sometimes gets lost, stops and stares at the wall.
Likely causes in v3: (1) fixed 0.5 V turn too weak to spin in place on some floors/battery -> sits facing the wall;
(2) needed > 800 mm to count as clear, so in tight spots it swept back and forth between walls forever.
v4: obstacle -> SCAN: spin in place, remember the most open direction (gyro heading); a >= 30 deg open gap (>= 800 mm or nothing seen) = go to its middle at once;
otherwise after 360 deg turn back to the best direction (AIM, within 8 deg) and cruise. Best < 550 mm everywhere = boxed in: back off 1.2 s and scan again, 3x -> wander off.
Spin is speed-controlled: twistVel aims at 1.5 rad/s, volts adapt 0.3..1.1 (start 0.5); stalled at 1.1 V for 1.5 s -> back off, scan the other way.
Heading = yaw gyro (index ACC_UP=1, bias calibrated at boot with pitch); its sign vs the wheels is LEARNED from any real turn (yawLearn).
Bumps (stuck) still back off and force >= 45 deg x stuckCount of spin before trusting the laser.
Backup: selfBalancingRobot_before_smart_wander_2026-12-08.ino.bak. Serial prints: "wall at", "open gap after", "best way", "can't turn", "boxed in".
If spinning tips it: lower SCAN_V_MAX or SCAN_TWIST_RATE.

## 2026-12-08 — right leg spring replaced (user), crouch/stand re-test
- First 'c' after the spring work: legs didn't move (servo cable/power after the mechanical work); user fixed it, then they moved.
- First tries were invalid: robot was leaning on something (front 12 cm, out 1.3-3.4 V, wheels frozen).
- On open floor: cycle 1 crouch + stand up clean (tilt 0..2.2 deg, |out| <= 1.9 V). Cycle 2 stand up clean, then FELL ~2 s later:
  laser suddenly read 88/58 mm (something right in front), wheels swung -4.7 -> +11 rad/s, saturated, fell. Asked user if it was touched.
- Fall was likely the right leg NOT fully straightening on the 2nd stand-up (user: "stood once by itself, then not"). Servo strength isn't limited in code (5 V Mini560 buck); leg is marginal near the top.
- FIX flashed 2026-12-08: at end of stand-up SV2 aims SV2_KICK=40 us past stand (661) for KICK_MS=300, then back to 701. Test: 3 crouch/stand cycles balancing on open floor, NO fall (telemetry was off after reboot, so no numbers). If still short: 6 V servo buck (check servo model) or bigger kick.
- Kick v2 flashed: SV2_STAND 701->681 (+20 us preload), SV2_KICK 80 (-> 601), KICK_MS 500.
- Test 16:36: cycle 1 OK, cycle 2 stand-up OK then FELL ~2 s later — SAME timing as the 16:11 fall (which was BEFORE any kick, so the kick isn't the cause).
  Both falls: calm, then wobble, then front laser suddenly 60-90 mm and rising as it reverses at -12..-22 rad/s -> laser is seeing the FLOOR = body drooping/rolling.
  Reading: the right leg straightens, then GIVES WAY under load ~2 s later (servo can't HOLD, worse when warm). Mechanical/power limit, not code. Options: 6 V servo buck (need servo model), stronger servo, stiffer spring.
- VIDEO 16:45 (clips/legs_test.mkv, side view = RIGHT leg): right leg straightens FULLY and does NOT fold; ~0.3 s after fully up Rabot shoots sideways and falls. So the "weak right leg" theory is wrong (temps equal, legs feel the same by hand).
  New suspect: the USB cable, plugged high on the body side and hanging taut (lever arm changes with the pose; also explains out 2-3 V with wheels frozen earlier). Next: test over Bluetooth COM7 with NO cable, camera in front.
- 16:49 BLUETOOTH test, NO USB cable: 3/3 crouch+stand cycles while balancing, NO fall, tilt -0.1..2.2 deg, |out| <= 1.9 V, idle out ~0 V (was 2-3 V with the cable). => the USB CABLE caused the falls, not the leg. Clip clips/legs_test_bt.mkv (camera still side-on, can't judge both legs).
- Windows had lost the Rabot pairing; re-paired 2026-12-08: outgoing SPP is now **COM6** (COM7 = incoming). Use `python -u bridge.py COM6`.
- Test balancing/legs WITHOUT the USB cable from now on (flash with cable, then unplug).
- 16:51 WANDER v4 first real test (Bluetooth, no cable): 50 s, 7 walls handled (gap found after 48..184 deg), 1 unseen bump recovered, 1 "can't turn" recovered, never froze, no fall. User: turn angles look right (gyro heading OK). Rule: warn the user before stopping a test — it can bang on the floor.

## 2026-12-08 — up laser ON + auto-duck + wander staring fix (flashed)
- Up laser (XSHUT 4) woken AFTER front moved to 0x30, stays at 0x29, continuous 50 ms; lasers polled in turns (one per 25 ms). Telemetry/idle lines now have `up N` (app parses by name, unaffected). Boot: "up laser ok".
- Geometry (user): up laser on TOP of the head, 25 cm standing / 22 cm crouched, pointing up tilted ~50 deg forward. => it only sees things ABOVE the head; a 22-25 cm edge is invisible to both lasers (would need the up laser ~20 cm high, ~10 deg above horizontal). User: do both detections anyway.
- Auto-duck (key `u`, default ON): up < 400 mm and front NOT < 600 mm (user's rule: front also sees it = wall, don't crouch) -> crouch; stands up after up clear 1.5 s. Only undoes its own crouch; c/s/u cancel. Untested yet.
- Wander: body must turn >= 15 deg per 1.5 s (gyro) else "can't turn" -> back off, other way (it stared ~6 s with wheels slipping). Wheel stall 1.5 -> 1.0 s.
- Upload once failed with esptool IndexError; plain retry worked. Backups: _before_up_laser_ / _before_duck_2026-12-08.
- AUTO-DUCK TESTED 17:10-17:12 (Bluetooth): hand above -> "duck: something above (up 101-138 mm)" -> crouch; removed -> stands after ~1.5 s. Book as a wall 30 cm in front (front < 600 + up < 400 for ~4 s) -> NO crouch. User: good.
- Bug found: flashing with the battery switch OFF read ~4.8 V -> battLow -> crouched + SAVED the pose -> after battery on it thought it was crouched (balance 0.9), auto-duck did nothing. Fixed in code (compiled, NOT flashed yet): readings < 5.5 V are ignored as "pack switched off". Workaround until flashed: send `s` after boot.
- 17:13 wander near the table: ducked under it OK, 2 walls OK, then FELL: hit a LOW obstacle (user) while rolling BACKWARDS ~5-6 rad/s during the spin (pos drifted -6 rad), wheel vel jumped to -32.
- Fix (FLASHED 2026-12-08 ~17:20, with the <5.5 V battery fix): during SCAN/AIM hold the spot where the spin started (driveTarget = 1.0 * (holdPos - wheelPos), cap 1.5 rad/s); backing up 2 -> 1 rad/s for 1.5x longer. Cruise speed kept at 3 (user: don't slow it).
- Offered (not chosen yet): tilt the front laser down to see low obstacles/drops as "floor closer than normal" (needs laser height); bumpers.
- 17:20 wander again: spin-hold worked (no backward roll), but FELL driving forward into the same 5 cm cardboard box (lasers can't see it; it sticks out further than the 45 cm wall check).
- Front laser = 15 cm high. Options offered: tilt it ~15 deg down (sees low things, loses long view) or a 3rd laser (user has none, no room). USER DECISION 2026-12-08: LEAVE IT AS IT IS — wander is for clear floors; low obstacles stay a known blind spot.

## 2026-12-08 — odometry + precise moves (FLASHED, untested on the floor)
- Wheels 65 mm (R 3.25 cm), track 101 mm (user corrected from 110). x/y cm from wheels (wheelPos) + heading from the yaw gyro (turn units, + = g key way); wheel-based heading as cross-check.
- Line commands start with `!` and end with Enter: `!go 50`, `!turn 90`, `!square 40`, `!poly 3 40`, `!odo`, `!zero`, `!stop`. Moves queue up; arrows/space/w cancel. Go = profile on posTarget, lands exactly on target; turn = spin() (gyro, wheel-speed controlled, holds the spot) until within 3 deg, settle 0.7 s, up to 2 nudges.
- Telemetry line ends with `x .. y .. hd ..`.
- Gotcha: Arduino auto-prototypes come before an enum -> function params of enum type fail; use int.
- NEXT: balance retune over BT (user: it wanders backward; last tuned with the cable pulling), then `!go 100` along a tape measure.
- 17:30-17:42 balance retune over BT (user: it wandered backward; last tuned with the cable pulling). Tools: balanceBridge/drift.py (drift over N s), watch.py (live 3 s summaries, sends a safety key if rocking grows).
  bal2 1.1 -> 0.9 (saved): drift -25 -> -11 cm/20 s; 0.8 drifted forward. Floor isn't level, readings jump around -> raised kpos 0.05 -> 0.10: ~4 cm/25 s, then 45 s watch: tilt swing steady ~1.7 deg (not growing), x held, ~10 cm sideways in 40 s.
  One FORWARD fall during a 0.10 run — BT data had stalled so no data; it did NOT reboot (kpos still 0.10 after). Cause unknown. kpos default in code now 0.10 (NOT flashed yet; live value is 0.10 until reboot).
  Gotcha: `t` TOGGLES telemetry — check before sending it.
- 17:43-17:52 rocking tune (user: rocks 1-2 cm). Tool balanceBridge/rock.py (rms vel / rms tilt / drift over 25 s). Baseline kp 1.2 kd 0.05 kv 0.40 kpos 0.10: vel rms 0.39-0.43, tilt rms 0.28-0.38, drift ~1.5 cm.
  Tried one at a time, all worse or a trade: kv 0.35 (0.78) / 0.45 (0.30 but tilt 0.40) / 0.50; kd 0.04 / 0.06; kp 1.1 / 1.3; kpos 0.05 (drift 16.7 cm). KEPT baseline. Remaining 1-2 cm rocking likely mechanical (gear play / cogging), not gains.
- 17:51 Rabot RESTARTED by itself while standing (BT stalled, kpos back to 0.05 = reboot). Reason unknown -> added `!boot` (prints esp_reset_reason: BROWNOUT / CRASH / ...). Not flashed yet.
- bridge.py now sends '\n' too (it used to strip it, so `!` commands never ended).
- ODOMETRY TEST 17:55: `!go 100` -> robot 100.3 cm, TAPE AGREES (user: perfect). Gyro -2.3 vs wheels -2.4 deg heading = 101 mm track confirmed.
- `!turn 90` FAILED: 0 -> 104 deg in 1 s (scanV left at max from wander), overshot, swung 53..137, rolled 15 cm, ended ~126. Fix (compiled, not flashed): turn starts at scanV 0.4, speed scale |rem|/60 clamped 0.15..0.35 (was /40, 0.3..1.0).
- FLASHED ~18:00: kpos default 0.10, !boot (works; a USB/EN reset reports "power on"), slower precise turns.
- 18:00 turn at scale 0.15..0.35 stopped at 53 deg ("can't turn": too slow for the fixed stall limit). Flashed 18:02: scale 0.25..0.5 + stall = rate < 40% of the aimed rate. `!turn 90` -> 91.6 deg gyro (wheels 109: ~20% slip on spot turns), stayed on the spot, USER: real right angle, it corrects itself. Positive turn = LEFT.
- 18:05 `!square 40`: back within ~5 cm of start (user: looks like the same place), but the LAST turn stopped 24 deg short ("can't turn", nothing in the way, maybe crumbs). Fix FLASHED 18:08: on a stall push at full turn power and retry, up to 3 times per turn.
- 18:14 square retry run: stuck 11 deg short on the FIRST turn, pushes didn't help. Real cause: after a reboot the gyro sign (yawLearn) starts unlearned = +1, which is WRONG on this robot, and learning only happened on fast turns (twistVel > 0.8) — slow precise turns never taught it -> they followed a mirrored gyro (!odo: gyro -45 vs wheels +50). Earlier runs worked because wander/fast turns had taught it first.
  FIX FLASHED 18:20: yawLearn starts at -20 (correct sign), learns on slow turns too (twistVel > 0.3, yaw > 10 deg/s), !odo prints yawLearn.
- BT link stalls (no data, robot fine, "up 411 s" = no reboot) happened 3x today; reconnecting bridge.py fixes it. Probably the laptop's RZ616 Bluetooth.
- 18:22 square: turn 1 perfect, sides 40 cm OK, turn 2 went 90->160 then STOPPED DEAD (nothing there, user); 3 pushes at 1.1 V moved it ~5 deg. yawLearn ended +50: the correct sign is POSITIVE after all (my -1 conclusion was wrong; the 18:17 mismatch is unexplained) — the slow-turn learning fixed it within a moment, so start value -20 is harmless but wrong; set it to +20 next time.
- FIX FLASHED 18:27 (with yawLearn start +20): stuck precise turn pushes with spinCap 1.5 / 1.9 / 2.3 V; back to 1.1 cap as soon as rate > aimed, volts drop 2 V/s once rate > 1.5x aimed. Backup _before_turn_push_.
- 18:28 `!square 40` COMPLETE: 4 sides + 4 turns, no stalls/pushes, ~40 s. Ends x 4.9 y -3.2 cm from start (~6 cm), heading 366.8 deg (~7 deg over a full turn). Wheels say 438 deg = ~20% slip on spot turns (gyro is the truth).
- NEXT ideas: map (log x, y, heading + front/up laser while wandering, draw it on PC), app buttons for go/turn/square.

## 2026-12-09 — turn push breakaway fix (FLASHED 17:4x)
- Drawn paths ended ~20 cm off (phone). Bridge tests: straight there-and-back 5-10 cm off (odometry fine), 90 L + 90 R ~2 deg.
- `!turn 180`: froze DEAD at 101 deg (wheels 0, nothing in the way per user) through pushes 1.5 / 1.9 V; push 3 at 2.3 V broke
  free and volts only fell 2 V/s -> spun 100 -> 290 deg in 1 s, wheel vel -13 rad/s, ROLLED ~30 cm (user: it changed place).
- Fix in spin(): when rate > want while a push cap is active -> scanV = min(scanV, 0.6) at once. Backup _before_push_snap_.
- App side (rabot-app): "can't turn" now retries the leg (max 3), end point corrected if > 10 cm off.
- Flash: arduino-cli at "AppData/Local/Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe",
  fqbn esp32:esp32:esp32, USB = COM4 (CH340). Auto-reset worked this time.
- After flash: 180 turns still STALL often (start or ~140 deg) but pushes now break free without spinning away:
  clean `!turn 180` -> 180.0 deg gyro, moved 2 cm. 4 stuck/push events in a row stayed within ~5 cm. BT stalled once
  after the flash (restart bridge). NEXT: real drawn-path test from the phone; maybe find why slow spins stall (motor notches).
- Real drawn-path test from the phone after this fix: "pretty good now" (user, 2026-12-09).
- 2026-12-09 keep pose through falls (FLASHED 2026-12-09): updateOdometry re-init after a fall no longer resets
  odoHead0 (heading restarted at 0 = lost); wheel heading re-based via odoTwistRel. Backup _before_keep_pose_.

## 2026-12-10 — `!go` BLOCKED detection (FLASHED)
- User: "it loses track, like a bugged NPC walking into a wall". Book tests over the bridge: the wheel ODOMETRY WAS HONEST
  (book at the wheels: x -0.6; book 30 cm away: stopped at 20.7). The bug: `!go` measured progress on the HOLD POINT
  (posTarget), not the wheels -> "moves done" 80 cm short while still pushing at the book forever (and would lunge
  a metre once freed).
- Fix: during MS_GO, lag = target progress - wheel progress since the move started (goWheel0); lag > GO_LAG_RAD 2.5 (~8 cm)
  with |wheelVel| < 0.6 for GO_STUCK_MS 800 -> posTarget = wheelPos, "go: blocked after X of Y cm", stopMoves("blocked").
  Timeout also resets posTarget now. First version measured lag vs the old hold offset (took ~4 s); fixed + flashed.
  Test: "go: blocked after 32.9 of 100 cm" at the book. Backup _before_go_blocked_.
- App (85489f6): marks the low obstacle as wall cells in front of the wheels (lowBlocks, rays can't erase them),
  backs off 12 cm, then the normal detour. APK installed; real drawn-path test through the book = NEXT.
