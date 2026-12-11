# Rabot — wheel-legged self-balancing robot

A two-wheeled self-balancing robot with servo legs. An ESP32 runs hand-written
field-oriented control (FOC) on two gimbal motors, balances with an MPU-6050,
and uses two laser sensors to see what's in front of it and above it.

<p>
  <img src="images/rabot-front.jpg" width="32%">
  <img src="images/rabot-back.jpg" width="32%">
  <img src="images/rabot-balancing.jpg" width="32%">
</p>

It can:

- balance standing up or crouched, and stand up / crouch while balancing
- drive by remote (PC or Android app over Bluetooth)
- wander on its own and avoid obstacles
- duck under things it sees with the up laser
- track where it is (odometry), drive a path you draw in the app, build a map
  with the front laser and find itself on it

## Repo layout

| Folder | What's in it |
|---|---|
| `firmware/selfBalancingRobot/` | ESP32 sketch (Arduino) + `NOTES.md` |
| `app/` | Control app: PC (Electron) and Android (WebView), same UI in `app/web/` |
| `tools/balanceBridge/` | Python scripts used for live tuning over serial |
| `3d-models/` | All 3D printed parts (STL) |
| `images/` | Photos of the robot |
| `BOM.csv` | Parts list |

## Parts

See [`BOM.csv`](BOM.csv). Main parts:

| Part | Notes |
|---|---|
| ESP32 NodeMCU-32S | 30 pin |
| 2x SimpleFOC Mini (DRV8313) | needs at least 8 V |
| 2x gimbal motor | 7 pole pairs, ~35 Ω |
| 2x AS5600 | encoders, address 0x36 (can't be changed) |
| MPU-6050 | 0x68 |
| 2x MG90S | leg servos |
| 2x VL53L0X | distance sensors: front (obstacles, map) and up (auto-duck) |
| 2S LiPo 2600 mAh | |
| XL6009 boost | 10 V for the drivers |
| 2x Mini560 buck | 5 V: one for the ESP32, one for the servos |
| 2x 220 µF cap | one on each driver, needed or the ESP32 resets |
| Passive buzzer | sounds, on GPIO 12 |

## Power

```
2S LiPo -> switch -+-> XL6009 boost -> 10 V -> both motor drivers
                   +-> Mini560 buck ->  5 V -> ESP32 VIN
                   +-> Mini560 buck ->  5 V -> both servos
```

3.3 V for the encoders, IMU and lasers comes from the ESP32's own regulator.
The servos have their own buck: sharing the ESP32's 5 V made it brown out.

Battery sense: 100 k from the switched battery to GPIO 35, 22 k from there to GND.

## Pins
<img width="594" height="480" alt="image" src="https://github.com/user-attachments/assets/baca3bd1-b5c1-43fd-a6f9-d5bdd09a798f" />

| Function | GPIO |
|---|---|
| Motor 1 phases / enable | 16, 17, 18 / 5 |
| Motor 2 phases / enable | 25, 26, 14 / 27 |
| I2C bus 0 — SDA / SCL | 21 / 19 |
| I2C bus 1 — SDA / SCL | 22 / 23 |
| Servo 1 (left leg) | 33 |
| Servo 2 (right leg) | 13 |
| Eye LEDs | 15, 2 |
| Laser XSHUT front / up | 32 / 4 |
| Passive buzzer | 12 |
| Battery sense | 35 |

Servo 2 and the buzzer were swapped by mistake in the schematic, so the whole
custom PCB has them swapped too: servo 2 is on GPIO 13 and the buzzer on GPIO 12.

I2C:

- **Bus 0:** encoder of motor 1 (0x36), MPU-6050 (0x68), front laser (moved to 0x30 at boot), up laser (0x29)
- **Bus 1:** encoder of motor 2 (0x36)

## Firmware

Open `firmware/selfBalancingRobot/selfBalancingRobot.ino` in the Arduino IDE
(or arduino-cli) with the ESP32 board package, board **NodeMCU-32S**.
Library needed: **VL53L0X** by Pololu.

The robot shows up over Bluetooth as **Rabot** (serial port, 115200 baud over USB).
Stand it upright and hold it still for about half a second: it arms itself.

## App

```
cd app
npm install
npm start              # PC app
npm run dist:win       # Windows installer
```

Android: open `app/android` in Android Studio, or `./gradlew assembleDebug`.
Pair the phone/PC with **Rabot** first.

## License

[CC BY-NC 4.0](LICENSE): you can use, copy and modify everything here (code,
3D models, docs) as long as you credit MaxMadeGG. Commercial use is not allowed.
