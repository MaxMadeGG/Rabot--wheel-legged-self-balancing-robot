// Rabot balance — auto-arm.
//
// On battery: power on, hold still for ~3 s (gyro bias), stand it up, and
// it engages itself. Knock it over and stand it up again and it re-arms.
//
// Serial (optional):
//   1 / 2   kp   - / +  0.1
//   3 / 4   kd   - / +  0.01
//   7 / 8   kv   - / +  0.05      wheel velocity -> lean
//   k / l   kpos - / +  0.05      wheel position -> lean   (L, not 1)
//   9 / 0   max volts - / +  0.5
//   5 / 6   balance point - / +  0.5 deg   (saved to flash)
//   , / .   balance point - / +  0.1 deg   (saved to flash)
//   b       set balance point to current tilt, and save
//   z       re-zero the hold position
//   f / v   drive forward / backward  } only while repeated (hold-to-drive,
//   g / h   turn one way / the other  }  drive.py): stops 350 ms after the last
//   space   stop driving + turning (keeps balancing)
//   w       wander mode on/off: drives around by itself, front laser = eyes
//   !go 50 / !turn 90 / !square 40 / !poly 3 40 / !odo / !zero / !stop   (end with Enter)
//           precise moves + odometry (x y in cm, heading in deg)
//   u       auto-duck on/off (default on): up laser sees something low -> crouch under it
//   t       toggle live telemetry
//   r       arm now (also re-enables auto-arm)
//   x       stop and stay stopped
//   c / s   crouch / stand, both legs together, works WHILE balancing (each pose has its own
//           balance point, b / 5 / 6 edit the current pose's)
//
// Encoder fixes (2026-11-25, see NOTES.md in this folder):
//   resetEncoderConf()  forces both AS5600s out of the 100 ms low-power mode
//                       M1's chip has burned in. Must print "CONF ok" at boot.
//   ENC_HARM / encCorr  corrects M1's repeatable angle error. Tied to these
//                       exact encoders: zero a row if you replace/move one.

#include <Wire.h>
#include <Preferences.h>
#include <BluetoothSerial.h>
#include <VL53L0X.h>

// ---- lasers (VL53L0X, bus 0): front moved to 0x30, up stays at 0x29 ----
const int XSHUT_FRONT = 32, XSHUT_UP = 4;
const int STOP_MM = 250;          // won't drive toward the laser side closer than this
const int SLOW_MM = 600;          // ...and slows down from here
const int FRONT_IS_FWD = +1;      // +1: f (Up arrow) drives toward the laser. Flip if not.
VL53L0X laserFront, laserUp;

// ---- battery (2S LiPo, GPIO 35 divider x5.545) ----
const float BATT_LOW  = 6.8f;     // 3.4 V/cell: crouch, eyes blink fast, no driving
const float BATT_DEAD = 6.4f;     // 3.2 V/cell: motors off to save the pack
float battV = 8.4f;               // filtered (sags while the motors pull)
bool  battLow = false;
bool frontOk = false, upOk = false;
int  upMm = -1;                   // up laser, -1 = nothing in range / no reading
int  frontMm = -1;                // -1 = nothing in range / no reading

// Bluetooth: pair the PC with "Rabot", it gets a COM port; bridge.py
// works on it exactly like on USB. All output goes to USB AND Bluetooth.
BluetoothSerial SerialBT;
bool btMute = false;   // set around lines that should go to USB only
class DualOut : public Print {
public:
  size_t write(uint8_t c) override { return write(&c, 1); }
  size_t write(const uint8_t* b, size_t n) override {
    Serial.write(b, n);
    if (!btMute && SerialBT.hasClient()) SerialBT.write(b, n);
    return n;
  }
};
DualOut Out;

Preferences prefs;

const float TWO_PI_F  = 6.28319f;
const float PI_F      = 3.14159f;
const float HALF_PI_F = 1.57080f;
const float PHASE_B   = 2.09440f;
const float PHASE_C   = 4.18879f;

const int   POLE_PAIRS  = 7;
const float SUPPLY      = 10.0f;
const float CAL_VOLTAGE = 8.0f;
const int   ELEC_REVS   = 20;
const float CAL_STEP    = 0.01f;

const uint32_t PERIOD_US = 1000;           // 1 kHz
const float    DT        = PERIOD_US * 1e-6f;
const int      MPU_EVERY = 5;              // 200 Hz
const float    MPU_DT    = MPU_EVERY * DT;

// ======== THE THINGS TO SET ========
const bool  MOTOR_ENABLED = true;
const bool  FORCE_RECAL   = false;
const bool  FALL_STOP     = true;
const bool  AUTO_ARM      = true;          // engage by itself when stood up

float BALANCE_POINT = -1.2f;               // active pose; overridden by the saved value
float BAL_STAND = -1.2f, BAL_CROUCH = 5.0f; // per pose, NVS bal2 / balC
float kp   = 1.2f;   // tuned live 2026-12-06 (was 1.0)
float kd   = 0.05f;   // tuned live 2026-12-06 (was 0.02)
float kv   = 0.40f;   // tuned live 2026-12-06 (was 0.30)
float kpos = 0.10f;   // 0.05 -> 0.10 on 2026-12-08: drift 25 cm/20 s -> ~10 cm/40 s, stable
float MAX_VOLTS = 6.0f;

const float MOTOR_SIGN[2] = { +1.0f, -1.0f };   // flipped 2026-12-06 after M2 offset +pi fix
// ===================================

// ---- axes, measured on the robot ----
const int   GYRO_PITCH = 0;                // X, along the axle
const float GYRO_SIGN  = -1.0f;
const int   ACC_FWD    = 2;                // Z, forward
const int   ACC_UP     = 1;                // Y, vertical

const uint32_t RUN_MS   = 0;               // 0 = no limit
const float FALL_LIMIT  = 35.0f;
const float RAMP_MS     = 150.0f;
const float START_WINDOW= 2.0f;   // was 5: arming far off balance caused a big first lurch
const float MAX_LEAN    = 12.0f;
const float VEL_ALPHA   = 0.02f;

// auto-arm: must be upright AND still, and not have just fallen
const float    ARM_GYRO_MAX     = 15.0f;   // deg/s
const uint32_t ARM_STILL_MS     = 600;
const uint32_t FALL_COOLDOWN_MS = 2500;

const int   ENC_FAIL_LIMIT = 50;
const float ENC_JUMP_MAX   = 0.25f;      // rad per tick, see updateAngle()

// ---- servos ----
const int SV1 = 33, SV2 = 13;
const int SV1_STAND = 2300, SV1_CROUCH = 2100;   // 2050 was a bit deep (2026-12-07)
const int SV2_STAND = 681,  SV2_CROUCH = 900;   // was 701: +20 us preload, weak right leg sagged (2026-12-08)

struct Motor {
  const char* name;
  int      pinA, pinB, pinC, pinEN;
  TwoWire* bus;
  float    offset;
  int      encDir;
  bool     ready;
  float    angle;
  float    lastRaw;
  bool     started;
  int      fails;
  uint32_t failTotal;
  int      jumps;          // glitch filter: consecutive rejected jumps
};

Motor motors[] = {
  { "M1", 16, 17, 18,  5, &Wire,  0.0f, +1, false, 0, 0, false, 0, 0 },
  { "M2", 25, 26, 14, 27, &Wire1, 0.0f, +1, false, 0, 0, false, 0, 0 },
};
const int N_MOTORS = 2;

float gyroBias = 0, tilt = 0;
float wheelVel = 0;
bool  freshStart = false;   // first tick after engage: encoder angles were just reset
float wheelPos = 0, posTarget = 0;

// ---- driving (keys f / v / g / h / space) ----
// Drive = the hold position moves at driveCmd rad/s, and kv aims at that
// speed instead of 0. Turn = extra volts, + on one wheel, - on the other
// (the average position doesn't change, so balance isn't disturbed).
const float DRIVE_SPEED = 4.5f;   // rad/s while f / v is held
const float DRIVE_ACCEL = 4.0f;   // rad/s per second, smooth starts/stops
const float TURN_V      = 0.9f;   // volts while g / h is held
const uint32_t HOLD_MS  = 350;    // no key for this long = let go -> stop
uint32_t driveKeyAt = 0, turnKeyAt = 0;
const float TURN_RATE   = 3.0f;   // volts per second
float driveTarget = 0, driveCmd = 0, turnTarget = 0, turnCmd = 0;
bool  posInit = false;
float idleGyro = 0;

// ---- wheel sync / heading hold (key y toggles) ----
// twist = how far the wheels have turned relative to each other (= heading).
// When not steering, push the lagging wheel harder and the other one less so
// a crumb under one wheel doesn't spin the robot. While g / h is held the
// held heading just follows along.
bool  syncOn = true;
float twist = 0, twistVel = 0, twistTarget = 0;
const float K_TWIST    = 2.0f;    // volts per rad of heading error
const float KD_TWIST   = 0.05f;   // volts per rad/s
const float TWIST_MAXV = 2.0f;    // cap on the correction
const float TWIST_MAXE = 1.5f;    // bigger error (picked up, spun by hand) = give up the rest

uint32_t runStart = 0, fellAt = 0, stillSince = 0;
bool fallen = true;
bool armEnabled = AUTO_ARM;
bool crouched = false;
bool telemetry = false;

float sumErr = 0, sumVel = 0;
float maxDrift = 0;
uint32_t nStats = 0;
float bestSecs = 0;
uint32_t satTicks = 0;

// ---------------- lasers ----------------

void setupLasers() {
  pinMode(XSHUT_FRONT, OUTPUT); digitalWrite(XSHUT_FRONT, LOW);
  pinMode(XSHUT_UP,    OUTPUT); digitalWrite(XSHUT_UP,    LOW);   // up waits until front has moved
  delay(10);
  digitalWrite(XSHUT_FRONT, HIGH);
  delay(10);
  laserFront.setTimeout(30);
  if (laserFront.init()) {
    laserFront.setAddress(0x30);
    laserFront.startContinuous(50);       // new reading every 50 ms
    frontOk = true;
    Out.println("front laser ok");
  } else {
    Out.println("front laser NOT found");
  }
  // up laser: wake it only now, so it is the only one left at the default 0x29
  digitalWrite(XSHUT_UP, HIGH);
  delay(10);
  laserUp.setTimeout(30);
  if (laserUp.init()) {
    laserUp.startContinuous(50);
    upOk = true;
    Out.println("up laser ok");
  } else {
    Out.println("up laser NOT found");
  }
}

// read one sensor if it has a fresh measurement; -1 = nothing / out of range
void pollLaser(VL53L0X& l, int& outMm) {
  if ((l.readReg(VL53L0X::RESULT_INTERRUPT_STATUS) & 0x07) == 0) return;
  uint16_t mm = l.readReg16Bit(VL53L0X::RESULT_RANGE_STATUS + 10);
  l.writeReg(VL53L0X::SYSTEM_INTERRUPT_CLEAR, 0x01);
  outMm = (mm >= 8000 || mm == 0) ? -1 : mm;
}

// Non-blocking: only reads when a measurement is ready (balance loop shares the bus).
// Takes turns: front, up, front, up... one sensor per 25 ms keeps bus time low.
void updateLasers() {
  static uint32_t last = 0;
  static bool upTurn = false;
  if (millis() - last < 25) return;
  last = millis();
  upTurn = !upTurn;
  if (upTurn && upOk) pollLaser(laserUp, upMm);
  else if (!upTurn && frontOk) pollLaser(laserFront, frontMm);
}

// ---------------- servos ----------------

void servoUs(int pin, int us) {
  ledcWrite(pin, (uint32_t)(us * 65536.0f / 20000.0f));
}

void servoRamp(int pin, int from, int to, int ms) {
  const int steps = ms / 20;
  for (int i = 0; i <= steps; i++) {
    servoUs(pin, from + (to - from) * i / steps);
    delay(20);
  }
}

void savePose() {               // so a reset boots in the same pose
  prefs.begin("chickbot", false);
  prefs.putBool("crch", crouched);
  prefs.end();
}

// Pose change that runs WHILE balancing (non-blocking, called every loop).
// Both legs move together in small steps. (Taking turns was tried 2026-12-07:
// one leg alone can't lift the body — the right servo stalled.)
const int LEG_STEP_US = 10;     // per step, both legs
const int LEG_STEP_MS = 60;     // between steps -> ~1.2 s stand/crouch
int  sv1Us = SV1_STAND, sv2Us = SV2_STAND;   // where the legs are now
bool legsMoving = false, legsToCrouch = false;
uint32_t legStepAt = 0;

int stepToward(int cur, int target) {
  if (abs(target - cur) <= LEG_STEP_US) return target;
  return cur + (target > cur ? LEG_STEP_US : -LEG_STEP_US);
}

void startPose(bool toCrouch) {
  legsToCrouch = toCrouch;
  legsMoving = true;
  legStepAt = 0;
  Out.println(toCrouch ? "crouching..." : "standing up...");
}

// Right leg (SV2) is only just strong enough to lift the body: at the end of
// standing up, aim it SV2_KICK past its stand position for KICK_MS so it pushes
// hard through the last bit, then settle back on SV2_STAND (2026-12-08).
const int SV2_KICK = 80;          // us past stand (681 -> 601 = 100 past the old 701)
const uint32_t KICK_MS = 500;
uint32_t kickUntil = 0;

void updateLegs() {
  if (kickUntil && millis() > kickUntil) {
    kickUntil = 0;
    if (!crouched && !legsMoving) servoUs(SV2, SV2_STAND);
  }
  if (!legsMoving || millis() - legStepAt < LEG_STEP_MS) return;
  legStepAt = millis();
  const int t1 = legsToCrouch ? SV1_CROUCH : SV1_STAND;
  const int t2 = legsToCrouch ? SV2_CROUCH : SV2_STAND;
  sv1Us = stepToward(sv1Us, t1); servoUs(SV1, sv1Us);
  sv2Us = stepToward(sv2Us, t2); servoUs(SV2, sv2Us);

  // balance point follows the legs (0 = standing, 1 = crouched)
  float f = (float)(sv1Us - SV1_STAND) / (SV1_CROUCH - SV1_STAND);
  BALANCE_POINT = BAL_STAND + f * (BAL_CROUCH - BAL_STAND);

  if (sv1Us == t1 && sv2Us == t2) {
    legsMoving = false;
    crouched = legsToCrouch;
    BALANCE_POINT = crouched ? BAL_CROUCH : BAL_STAND;
    savePose();
    if (!crouched) {                     // push the weak right leg all the way up
      servoUs(SV2, SV2_STAND - SV2_KICK);
      kickUntil = millis() + KICK_MS;
    }
    Out.printf("%s  balance %.2f\n", crouched ? "crouched" : "standing", BALANCE_POINT);
  }
}

// ---------------- motors ----------------

float normAngle(float a) {
  a = fmodf(a, TWO_PI_F);
  return (a >= 0) ? a : a + TWO_PI_F;
}

float readAngle(Motor& m) {
  m.bus->beginTransmission(0x36);
  m.bus->write(0x0C);
  if (m.bus->endTransmission(false) != 0) return -1.0f;
  if (m.bus->requestFrom((uint8_t)0x36, (uint8_t)2) != 2) return -1.0f;
  int raw = ((m.bus->read() << 8) | m.bus->read()) & 0x0FFF;
  float a = TWO_PI_F - (raw * TWO_PI_F / 4096.0f);
  return normAngle(m.encDir > 0 ? a : -a);
}

float updateAngle(Motor& m) {
  float raw = readAngle(m);
  if (raw < 0) return -1.0f;
  if (!m.started) { m.lastRaw = raw; m.angle = raw; m.started = true; m.jumps = 0; }
  float d = raw - m.lastRaw;
  if (d >  PI_F) d -= TWO_PI_F;
  if (d < -PI_F) d += TWO_PI_F;
  // Glitch filter (2026-12-07): a read that "succeeds" but returns a wrong
  // angle made the wheels jump 0.8 rad in one tick and threw the robot over.
  // The wheel can't turn more than ~0.15 rad per 1 ms tick. Reject bigger
  // jumps; if the new angle is still there after 3 reads, it's real: accept.
  if (fabsf(d) > ENC_JUMP_MAX && m.jumps < 3) {
    m.jumps++;                             // counted as an enc glitch
    return -1.0f;                          // caller reuses the last good angle
  }
  m.jumps = 0;
  m.angle  += d;
  m.lastRaw = raw;
  return raw;
}

void setPhase(Motor& m, float a, float volts) {
  float amp = (volts / (SUPPLY * 0.5f)) * 127.0f;
  ledcWrite(m.pinA, constrain(128 + (int)(amp * sinf(a)),           0, 255));
  ledcWrite(m.pinB, constrain(128 + (int)(amp * sinf(a + PHASE_B)), 0, 255));
  ledcWrite(m.pinC, constrain(128 + (int)(amp * sinf(a + PHASE_C)), 0, 255));
}

// Per-encoder angle error correction, measured 2026-11-25 with
// foc_diag "map" (harmonics 1..3 of the mechanical angle, electrical deg:
// c1 s1 c2 s2 c3 s3). M1's AS5600 reads up to +-35 el deg wrong twice per
// rev (tilted / uneven magnet); this cut its speed ripple 27% -> 12%.
// Only valid for THESE encoders and magnets: if you replace or move one,
// re-run foc_diag map + the fit, or zero its row.
const float ENC_HARM[2][6] = {
  { -1.31f, 5.21f, -2.36f, -34.06f, 0.04f, 0.73f },   // M1
  { -1.27f, 0.78f, -2.66f,   1.82f, 0.13f, -0.24f },  // M2
};

float encCorr(Motor& m, float raw) {
  const float* h = ENC_HARM[&m == &motors[0] ? 0 : 1];
  float c = 0;
  for (int k = 1; k <= 3; k++) c += h[2*k-2] * cosf(k * raw) + h[2*k-1] * sinf(k * raw);
  return c * 0.0174533f;
}

void setTorqueAt(Motor& m, float rawAngle, float volts) {
  float e = normAngle(rawAngle * POLE_PAIRS - m.offset - encCorr(m, rawAngle));
  float lead = (volts >= 0) ? HALF_PI_F : -HALF_PI_F;
  setPhase(m, normAngle(e + lead), fabsf(volts));
}

void motorOff(Motor& m) { setPhase(m, 0, 0); digitalWrite(m.pinEN, LOW); }
void allOff() { for (int i = 0; i < N_MOTORS; i++) motorOff(motors[i]); }
void allOn()  { for (int i = 0; i < N_MOTORS; i++) if (motors[i].ready) digitalWrite(motors[i].pinEN, HIGH); }

// M1's AS5600 has garbage burned into its OTP config (ZMCO=3): power mode
// LPM3 = angle only updates every 100 ms, which made closed-loop FOC stall.
// The CONF register is still writable in RAM, so force normal mode (all 0)
// at every boot and verify. Burned values come back on each power-up.
void resetEncoderConf(Motor& m) {
  for (int tries = 0; tries < 5; tries++) {
    m.bus->beginTransmission(0x36);
    m.bus->write(0x07); m.bus->write(0x00); m.bus->write(0x00);
    m.bus->endTransmission();
    delay(2);
    m.bus->beginTransmission(0x36);
    m.bus->write(0x07);
    if (m.bus->endTransmission(false) == 0 &&
        m.bus->requestFrom((uint8_t)0x36, (uint8_t)2) == 2) {
      int conf = (m.bus->read() << 8) | m.bus->read();
      if ((conf & 0x3FFF) == 0) { Out.printf("%s encoder CONF ok\n", m.name); return; }
    }
  }
  Out.printf("%s encoder CONF reset FAILED (motor will be weak)\n", m.name);
}

void setupPins(Motor& m) {
  pinMode(m.pinEN, OUTPUT);
  digitalWrite(m.pinEN, LOW);
  ledcAttach(m.pinA, 20000, 8);
  ledcAttach(m.pinB, 20000, 8);
  ledcAttach(m.pinC, 20000, 8);
  setPhase(m, 0, 0);
}

bool calibrate(Motor& m) {
  Out.printf("%s calibrating (encDir %+d)\n", m.name, m.encDir);
  digitalWrite(m.pinEN, HIGH);
  setPhase(m, 0, CAL_VOLTAGE);
  delay(1000);

  float prev = readAngle(m);
  if (prev < 0) { motorOff(m); return false; }

  float total = 0;
  const int steps = (int)(TWO_PI_F * ELEC_REVS / CAL_STEP);
  for (int i = 0; i < steps; i++) {
    setPhase(m, normAngle(i * CAL_STEP), CAL_VOLTAGE);
    delayMicroseconds(500);
    float cur = readAngle(m);
    if (cur < 0) { motorOff(m); return false; }
    float d = cur - prev;
    if (d >  PI_F) d -= TWO_PI_F;
    if (d < -PI_F) d += TWO_PI_F;
    total += d;
    prev = cur;
  }

  float mechRevs = total / TWO_PI_F;
  float implied  = ELEC_REVS / fabsf(mechRevs);
  Out.printf("  mech revs %.4f   implied poles %.2f\n", mechRevs, implied);

  if (mechRevs < 0 && m.encDir > 0) {
    m.encDir = -1;
    setPhase(m, 0, 0);
    digitalWrite(m.pinEN, LOW);
    delay(500);
    return calibrate(m);
  }
  if (fabsf(implied - POLE_PAIRS) > 0.5f) {
    Out.println("  BAD — rotor not turning");
    motorOff(m);
    return false;
  }

  setPhase(m, 0, CAL_VOLTAGE);
  delay(1500);
  float a = readAngle(m);
  if (a < 0) { motorOff(m); return false; }
  m.offset = normAngle(a * POLE_PAIRS - encCorr(m, a));
  setPhase(m, 0, 0);
  digitalWrite(m.pinEN, LOW);
  Out.printf("  offset %.4f\n", m.offset);
  m.ready = true;
  return true;
}

bool readMPU(float acc[3], float gyro[3]) {
  Wire.beginTransmission(0x68);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((uint8_t)0x68, (uint8_t)14) != 14) return false;
  if (Wire.available() < 14) return false;
  int16_t raw[7];
  for (int i = 0; i < 7; i++) raw[i] = (Wire.read() << 8) | Wire.read();
  for (int i = 0; i < 3; i++) {
    acc[i]  = raw[i]     / 16384.0f;
    gyro[i] = raw[i + 4] / 131.0f;
  }
  return true;
}

// Forward axis over vertical axis. Upright ~0, nose-down negative.
float accTilt(float acc[3]) {
  return atan2f(acc[ACC_FWD], acc[ACC_UP]) * 57.2958f;
}

void saveBalance() {
  prefs.begin("chickbot", false);
  if (crouched) BAL_CROUCH = BALANCE_POINT; else BAL_STAND = BALANCE_POINT;
  prefs.putFloat(crouched ? "balC" : "bal2", BALANCE_POINT);
  prefs.end();
}

void report(const char* why) {
  float secs = (millis() - runStart) / 1000.0f;
  bool best = secs > bestSecs;
  if (best) bestSecs = secs;
  Out.printf("\n%s after %.1f s%s   mean err %+.2f   mean vel %+.2f\n",
                why, secs, best ? "   <-- BEST" : "",
                nStats ? sumErr / nStats : 0.0f,
                nStats ? sumVel / nStats : 0.0f);
  Out.printf("  kp %.2f  kd %.3f  kv %.2f  kpos %.2f  maxV %.1f  balance %.1f   (best %.1f s)\n",
                kp, kd, kv, kpos, MAX_VOLTS, BALANCE_POINT, bestSecs);
  Out.printf("  max drift %.1f rad   saturated %.1f%%   enc glitches M1 %lu  M2 %lu\n\n",
                maxDrift,
                nStats ? 100.0f * satTicks / nStats : 0.0f,
                motors[0].failTotal, motors[1].failTotal);
}

// Engage now. The caller has already checked it is upright.
void engage() {
  for (int i = 0; i < N_MOTORS; i++) {
    motors[i].started   = false;
    motors[i].fails     = 0;
    motors[i].failTotal = 0;
  }
  wheelVel = 0;
  driveTarget = driveCmd = turnTarget = turnCmd = 0;
  freshStart = true;
  posInit  = false;
  sumErr = sumVel = 0;
  maxDrift = 0;
  nStats = 0;
  satTicks = 0;
  stillSince = 0;
  fallen = false;
  runStart = millis();
  allOn();
  Out.println("armed");
}

// Key Y (only when NOT balancing, wheels free): bench test of wheel sync
// alone. Asks for +0.5 rad of twist, then back to 0, and logs the error.
// The twist error must shrink toward 0 each time; if it grows, the sign is wrong.
void syncTest() {
  Out.println("sync test: wheels must spin freely (robot on its side/back)");
  for (int i = 0; i < N_MOTORS; i++) { motors[i].started = false; motors[i].fails = 0; }
  float raw[2] = {0, 0};
  for (int i = 0; i < N_MOTORS; i++) { float r = updateAngle(motors[i]); raw[i] = r < 0 ? 0 : r; }
  auto tw = []() { return (motors[0].angle * MOTOR_SIGN[0] - motors[1].angle * MOTOR_SIGN[1]) / 2; };
  float start = tw(), prev = start, vel = 0, target = start + 0.5f;
  allOn();
  uint32_t t0 = millis(), lastPrint = 0, tNext = micros();
  bool aborted = false;
  while (millis() - t0 < 3000) {
    if (Serial.available() || SerialBT.available()) { aborted = true; break; }
    while ((int32_t)(micros() - tNext) < 0) {}
    tNext += PERIOD_US;
    if (millis() - t0 > 1500) target = start;
    for (int i = 0; i < N_MOTORS; i++) {
      float r = updateAngle(motors[i]);
      if (r >= 0) raw[i] = r;
    }
    float t = tw();
    vel += (((t - prev) / DT) - vel) * VEL_ALPHA;
    prev = t;
    float e = constrain(target - t, -TWIST_MAXE, TWIST_MAXE);
    float yawV = constrain(K_TWIST * e - KD_TWIST * vel, -TWIST_MAXV, TWIST_MAXV);
    for (int i = 0; i < N_MOTORS; i++)
      if (motors[i].ready) setTorqueAt(motors[i], raw[i], (i == 0 ? yawV : -yawV) * MOTOR_SIGN[i]);
    if (millis() - lastPrint >= 50) {
      lastPrint = millis();
      Out.printf("sync t %4lu  err %+6.3f  yawV %+5.2f\n", millis() - t0, e, yawV);
    }
  }
  allOff();
  Out.println(aborted ? "sync test aborted" : "sync test done");
}

void stopBalancing(const char* why) {
  report(why);
  allOff();
  fallen = true;
  fellAt = millis();
  stillSince = 0;
}

// Manual 'r': wait for upright, then engage.
void restart() {
  armEnabled = true;
  Out.println("stand it up...");
  uint32_t t0 = millis();
  while (millis() - t0 < 15000) {
    float a[3], g[3];
    if (readMPU(a, g)) {
      tilt = accTilt(a);
      if (fabsf(tilt - BALANCE_POINT) < START_WINDOW) { engage(); return; }
    }
    delay(20);
  }
  Out.printf("gave up — tilt %.1f (balance %.1f)\n", tilt, BALANCE_POINT);
}

// ---- Eyes on GPIO 15 and 2. Brightness via the SIGMA-DELTA unit, which is
// separate hardware from LEDC (LEDC timers belong to motors + servos —
// never touch them). Non-blocking, called every loop. ----
const int EYE_L = 15, EYE_R = 2;
const int EYE_FULL = 255, EYE_DIM = 60;      // "looking away" eye brightness

void setEyesLevel(int l, int r) {             // 0..255, written only on change
  static int lastL = -1, lastR = -1;
  if (l != lastL) { sigmaDeltaWrite(EYE_L, l); lastL = l; }
  if (r != lastR) { sigmaDeltaWrite(EYE_R, r); lastR = r; }
}

void setEyes(bool l, bool r) { setEyesLevel(l ? EYE_FULL : 0, r ? EYE_FULL : 0); }

// Glance: every few seconds one eye dims for 1-2.5 s so it looks to one
// side, with a smooth fade. Returns target levels via l/r.
void glance(uint32_t now, int& l, int& r) {
  static uint32_t nextLook = 0, lookEnd = 0;
  static int side = 0;                        // 0 none, 1 dim left, 2 dim right
  static float fl = EYE_FULL, fr = EYE_FULL;
  static uint32_t lastT = 0;
  if (nextLook == 0) nextLook = now + 4000;
  if (side == 0 && (int32_t)(now - nextLook) >= 0) {
    side = 1 + (esp_random() % 2);
    lookEnd = now + 1000 + (esp_random() % 1500);
  } else if (side != 0 && (int32_t)(now - lookEnd) >= 0) {
    side = 0;
    nextLook = now + 3000 + (esp_random() % 5000);
  }
  float tl = (side == 1) ? EYE_DIM : EYE_FULL;
  float tr = (side == 2) ? EYE_DIM : EYE_FULL;
  float dt = (lastT == 0) ? 0 : (now - lastT);
  lastT = now;
  float k = constrain(dt / 150.0f, 0.0f, 1.0f);   // ~150 ms fade
  fl += (tl - fl) * k;
  fr += (tr - fr) * k;
  l = (int)fl; r = (int)fr;
}

// Awake eyes: glancing + a short natural blink every 3-6 s.
void awakeEyes(uint32_t now) {
  int l, r;
  glance(now, l, r);
  if (!blinkOpen(now)) l = r = 0;
  setEyesLevel(l, r);
}

// Open eyes with a short natural blink every 3-6 s.
bool blinkOpen(uint32_t now) {
  static uint32_t nextBlink = 0;
  if (nextBlink == 0) nextBlink = now + 3000;
  if ((int32_t)(now - nextBlink) >= 0) {
    if (now - nextBlink < 130) return false;          // eyelids shut
    nextBlink = now + 3000 + (esp_random() % 3000);
  }
  return true;
}

void updateBattery() {
  static uint32_t last = 0, lowSince = 0, deadSince = 0;
  if (millis() - last < 100) return;
  last = millis();
  float v = analogReadMilliVolts(35) * 5.545f / 1000.0f;
  // on USB with the battery switch OFF it reads ~4.7 V (USB backfeed): that is
  // "no pack", not "low pack" — ignore it, or it crouches and remembers the
  // crouch (happened 2026-12-08 after a flash). A real 2S pack is never < 5.5 V.
  if (v < 5.5f) return;
  battV += (v - battV) * 0.05f;            // ~2 s smoothing, ignores motor spikes
  // must stay low for 3 s, so one hard push doesn't trigger it
  if (battV < BATT_LOW) { if (!lowSince) lowSince = millis(); } else lowSince = 0;
  if (battV < BATT_DEAD) { if (!deadSince) deadSince = millis(); } else deadSince = 0;
  if (!battLow && lowSince && millis() - lowSince > 3000) {
    battLow = true;
    Out.printf("BATTERY LOW %.2f V — crouching, charge me\n", battV);
    if (!crouched && !legsMoving) startPose(true);
  }
  // recovers (e.g. battery switch was off at boot, or a fresh pack)
  static uint32_t okSince = 0;
  if (battLow && battV > BATT_LOW + 0.5f) {
    if (!okSince) okSince = millis();
    if (millis() - okSince > 3000) { battLow = false; Out.printf("battery ok again %.2f V\n", battV); }
  } else okSince = 0;
  if (deadSince && millis() - deadSince > 3000 && !fallen) {
    armEnabled = false;
    stopBalancing("BATTERY EMPTY");
  }
}

// ---------------- auto-duck (key u, default on) ----------------
// The up laser sits on top of the head (25 cm standing, 22 crouched) and looks
// up, tilted ~50 deg forward. Something low above/ahead + front laser clear =
// a table, chair, bed... -> crouch, stay crouched while under it, stand up when
// the up laser has been clear for DUCK_CLEAR_MS. Front laser ALSO sees
// something = it's a wall -> don't crouch (user's rule, 2026-12-08).
// Only undoes crouches it made itself; c / s / u cancel it.
bool duckOn = true, autoCrouched = false;
const int DUCK_UP_MM = 400;        // up laser closer than this = something low overhead
const int DUCK_WALL_MM = 600;      // front laser closer than this = it's a wall, not a table
const uint32_t DUCK_CLEAR_MS = 1500;
uint32_t upClearSince = 0;
extern bool fallen;

void updateDuck() {
  if (!duckOn || fallen || battLow || legsMoving) { upClearSince = 0; return; }
  bool low  = upMm > 0 && upMm < DUCK_UP_MM;
  bool wall = frontMm > 0 && frontMm < DUCK_WALL_MM;
  uint32_t now = millis();
  if (!crouched) {
    if (low && !wall) {
      Out.printf("duck: something above (up %d mm, front %d) -> crouch\n", upMm, frontMm);
      autoCrouched = true;
      startPose(true);
    }
  } else if (autoCrouched) {
    if (low) upClearSince = 0;
    else if (!upClearSince) upClearSince = now;
    else if (now - upClearSince > DUCK_CLEAR_MS) {
      Out.println("duck: clear above -> stand up");
      autoCrouched = false; upClearSince = 0;
      startPose(false);
    }
  }
}

// ---------------- wander mode (key w) ----------------
// Rabot drives around on its own, using the front laser as its eyes.
// v4 "smart" (2026-12-08): instead of turning a random way until something
// looks clear (it used to stall or sweep back and forth facing a wall), it
// LOOKS AROUND: spins in place while remembering the most open direction
// (gyro heading), stops early if it finds a wide open gap, otherwise turns
// back to the best direction it saw. The spin is speed-controlled on the
// wheels, so if 0.5 V isn't enough to turn (carpet, low battery) it pushes
// harder; if the wheels still don't move it backs off and tries the other way.
// Boxed in everywhere -> back off and look again; 3 times -> give up.
const float WANDER_SPEED = 3.0f;   // rad/s cruising
const int   SEE_MM   = 450;        // obstacle: stop and look around
const int   TOO_CLOSE_MM = 200;    // back off first
const int   CLEAR_MM = 800;        // counts as open beyond this (or nothing seen)
const int   OPEN_MM  = 2000;       // "nothing seen" scores as this far
const float GAP_DEG  = 30;         // open for this many degrees of the spin = go there
const float SCAN_TWIST_RATE = 1.5f;// wheel rad/s (each way) while spinning
const float SCAN_V_MIN = 0.3f, SCAN_V_MAX = 1.1f;   // spin volts: start 0.5, adapt
const float STUCK_VEL = 1.0f;      // cruising but wheels slower than this...
const uint32_t STUCK_MS = 800;     // ...for this long = bumped into something unseen
enum WanderState { W_OFF, W_CRUISE, W_BACKUP, W_SCAN, W_AIM };
WanderState wander = W_OFF;
int   wanderDir = 1;
uint32_t wanderAt = 0, slowSince = 0, stallSince = 0;
uint32_t lastStuckAt = 0, backupMs = 700;
int   stuckCount = 0, boxedCount = 0;
float scanV = 0.5f;                // adaptive spin voltage (kept between scans)
float spinCap = 1.1f;              // = SCAN_V_MAX; raised for a push on a stuck precise turn (see spin)
float scanStart = 0, scanMinDeg = 0, gapStart = -1;
float bestHeading = 0; int bestMm = 0;
// spinning in place used to roll it backwards (-6 rad, then it hit a low
// obstacle behind and fell, 2026-12-08): hold the spot where the spin started
const float HOLD_K = 1.0f;          // rad/s of drive per rad of drift
const float HOLD_MAX = 1.5f;        // rad/s cap
float holdPos = 0;
const float BACKUP_SPEED = 1.0f;    // rad/s reversing (was 2: it's blind backwards)
float aimHeading = 0;
uint32_t wanderUs = 0;
// "is the BODY really turning?" (wheels can slip / rock while it just stares):
// must turn PROGRESS_DEG within PROGRESS_MS, otherwise it counts as stuck
const float PROGRESS_DEG = 15;
const uint32_t PROGRESS_MS = 1500;
float progHeading = 0; uint32_t progAt = 0;

// heading from the yaw gyro (degrees, raw sign) — filled in by the balance loop
float yawRate = 0, yawBias = 0, heading = 0;
float yawLearn = 20;               // >0: gyro yaw agrees with +twist. On this robot it learns POSITIVE
                                   // (learned +50 on 2026-12-08). Start there; slow turns keep learning it.
inline float yawSign() { return yawLearn >= 0 ? 1.0f : -1.0f; }
// degrees turned in the +turnCmd direction since 'from'
inline float turnedSince(float from) { return (heading - from) * yawSign(); }

void setWander(bool on) {
  wander = on ? W_CRUISE : W_OFF;
  wanderAt = millis();
  driveTarget = turnTarget = 0;
  boxedCount = 0;
  Out.println(on ? "wander ON" : "wander off");
}

void startScan(uint32_t now, float minDeg) {
  wander = W_SCAN; wanderAt = now; stallSince = 0;
  scanStart = heading; scanMinDeg = minDeg; gapStart = -1;
  holdPos = wheelPos; spinCap = SCAN_V_MAX;
  progHeading = heading; progAt = now;
  bestHeading = heading; bestMm = -1;
}

void startBackup(uint32_t now, uint32_t ms) {
  wander = W_BACKUP; wanderAt = now; backupMs = ms * 3 / 2;   // slower, so a bit longer
  posTarget = wheelPos;                         // stop pulling into whatever it is
}

// spin in place at a steady wheel speed; returns true if the wheels stalled
// spinCap: normally SCAN_V_MAX; a stuck precise turn raises it for a push
// (floor friction / crumbs held it dead at 1.1 V, 2026-12-08). Back to normal
// as soon as it turns again, and volts drop fast so it doesn't spin away.
bool spin(int dir, float speedScale, float dt, uint32_t now) {
  float rate = dir * twistVel;                  // + = turning the way we want
  float want = SCAN_TWIST_RATE * speedScale;
  scanV += 0.6f * (want - rate) * dt;
  // moving again after a push: drop the volts AT ONCE (2026-12-09: freed at 2.3 V, volts only
  // fell 2 V/s -> spun 100 -> 290 deg in 1 s, wheels 13 rad/s, rolled 30 cm)
  if (rate > want && spinCap > SCAN_V_MAX) scanV = min(scanV, 0.6f);
  if (rate > want) spinCap = SCAN_V_MAX;        // moving again: no more push
  if (rate > 1.5f * want) scanV -= 2.0f * dt;   // broke free: back off quickly
  scanV = constrain(scanV, SCAN_V_MIN, spinCap);
  driveTarget = constrain(HOLD_K * (holdPos - wheelPos), -HOLD_MAX, HOLD_MAX);
  turnTarget = dir * scanV;
  if (rate < 0.4f * want && scanV >= spinCap - 0.01f) {   // relative: slow precise turns aim low
    if (!stallSince) stallSince = now;
  } else stallSince = 0;
  if (fabsf(heading - progHeading) >= PROGRESS_DEG * speedScale) { progHeading = heading; progAt = now; }
  return (stallSince && now - stallSince > 1000) || now - progAt > PROGRESS_MS;
}

void updateWander() {
  uint32_t us = micros();
  float dt = constrain((us - wanderUs) * 1e-6f, 0.0f, 0.05f);
  wanderUs = us;
  if (wander == W_OFF) return;
  if (fallen || battLow) { setWander(false); return; }
  uint32_t now = millis();
  bool seen = frontMm > 0 && frontMm < SEE_MM;
  int  dist = frontMm < 0 ? OPEN_MM : frontMm;

  switch (wander) {
    case W_CRUISE:
      driveTarget = WANDER_SPEED; turnTarget = 0;
      // stuck: something too small/low for the laser. Wheels should be near
      // cruise speed after the 1.5 s start; if they're crawling, we hit it.
      if (now - wanderAt > 1500 && wheelVel < STUCK_VEL) {
        if (!slowSince) slowSince = now;
      } else slowSince = 0;
      if (slowSince && now - slowSince > STUCK_MS) {
        stuckCount = (now - lastStuckAt < 8000) ? min(stuckCount + 1, 4) : 1;
        lastStuckAt = now;
        Out.printf("wander: stuck (x%d), backing off\n", stuckCount);
        slowSince = 0;
        startBackup(now, 600 + 300 * stuckCount);   // 0.9 .. 1.8 s
        break;
      }
      if (now - wanderAt > 3000) boxedCount = 0;      // got going again
      if (seen) {
        Out.printf("wander: wall at %d mm, looking around\n", frontMm);
        if (frontMm < TOO_CLOSE_MM) startBackup(now, 700);
        else { wanderDir = (esp_random() & 1) ? 1 : -1; startScan(now, 0); }
      }
      break;

    case W_BACKUP:                                  // reverse a little
      driveTarget = -BACKUP_SPEED; turnTarget = 0;
      if (now - wanderAt > backupMs) {
        // after a bump the laser can't see what we hit: spin at least a bit
        float minDeg = (now - lastStuckAt < 3000) ? 45.0f * stuckCount : 0;
        if (minDeg == 0 || stuckCount == 1) wanderDir = (esp_random() & 1) ? 1 : -1;
        startScan(now, minDeg);
      }
      break;

    case W_SCAN: {                                  // look around, remember the best way
      float ang = turnedSince(scanStart) * wanderDir;   // degrees spun so far
      if (dist > bestMm && ang > scanMinDeg * 0.5f) { bestMm = dist; bestHeading = heading; }
      // a wide open gap: go to its middle right away
      if (dist >= CLEAR_MM && ang >= scanMinDeg) {
        if (gapStart < 0) gapStart = ang;
        if (ang - gapStart >= GAP_DEG) {
          aimHeading = heading - wanderDir * yawSign() * (GAP_DEG / 2);
          Out.printf("wander: open gap after %.0f deg, going\n", ang);
          wander = W_AIM; wanderAt = now; stallSince = 0; progHeading = heading; progAt = now;
          break;
        }
      } else gapStart = -1;
      if (spin(wanderDir, 1.0f, dt, now)) {         // wheels won't turn
        Out.println("wander: can't turn, backing off, other way");
        wanderDir = -wanderDir; startBackup(now, 600);
        break;
      }
      if (ang >= 360 || now - wanderAt > 15000) {   // full look around done
        if (bestMm >= SEE_MM + 100) {
          Out.printf("wander: best way %d mm, turning to it\n", bestMm);
          aimHeading = bestHeading; boxedCount = 0;
          wander = W_AIM; wanderAt = now; stallSince = 0; progHeading = heading; progAt = now;
        } else if (++boxedCount >= 3) {
          Out.println("wander: boxed in, giving up");
          setWander(false);
        } else {
          Out.printf("wander: boxed in (best %d mm), backing off\n", bestMm);
          startBackup(now, 1200);
        }
      }
      break;
    }

    case W_AIM: {                                   // turn to the chosen heading
      float e = (aimHeading - heading) * yawSign();   // degrees still to turn (+ = +turnCmd way)
      if (fabsf(e) < 8 || now - wanderAt > 6000) {
        wander = W_CRUISE; wanderAt = now; slowSince = 0; stuckCount = 0;
        turnTarget = 0;
        break;
      }
      wanderDir = e > 0 ? 1 : -1;
      if (spin(wanderDir, constrain(fabsf(e) / 45.0f, 0.4f, 1.0f), dt, now)) {
        wander = W_CRUISE; wanderAt = now; slowSince = 0;   // stuck turning: just try
      }
      break;
    }
    default: break;
  }
  driveKeyAt = turnKeyAt = now;                     // we are the one "holding the keys"
}

// ---------------- odometry + precise moves (2026-12-08) ----------------
// Position from the wheels (distance) + the yaw gyro (direction; the wheels
// slip when spinning on the spot). Wheels 65 mm across, 101 mm apart (user).
// x / y in cm from where it was zeroed (!zero), heading in degrees,
// + = the +turnCmd way (key g). Wheel-based heading kept as a cross-check.
const float WHEEL_R_CM = 3.25f;    // 65 mm diameter
const float TRACK_CM   = 10.1f;    // wheel to wheel (user: 101 mm)
float odoX = 0, odoY = 0, odoHead0 = 0, odoTwist0 = 0, lastOdoPos = 0;
bool  odoInit = false;
bool  odoEver = false; float odoTwistRel = 0;   // see updateOdometry
inline float odoHeading() { return turnedSince(odoHead0); }               // gyro, deg
inline float wheelHeading() { return (twist - odoTwist0) * WHEEL_R_CM / (TRACK_CM / 2) * 57.2958f; }

void odoZero() {
  odoX = odoY = 0; odoHead0 = heading; odoTwist0 = twist; lastOdoPos = wheelPos; odoInit = true; odoEver = true;
}

// After a fall + stand up: keep x, y AND heading (2026-12-09: the heading used to restart at
// 0 = "lost"). The gyro keeps counting while it lies there; only the wheel angles restart
// at arming, so re-base the wheel side (lastOdoPos, wheel heading) and nothing else.
void updateOdometry() {
  if (fallen || !posInit) { odoInit = false; return; }
  if (!odoInit) {
    lastOdoPos = wheelPos; odoInit = true;
    if (!odoEver) { odoHead0 = heading; odoTwist0 = twist; odoEver = true; }
    else odoTwist0 = twist - odoTwistRel;                   // wheel heading carries on
  }
  odoTwistRel = twist - odoTwist0;
  float d = wheelPos - lastOdoPos;
  lastOdoPos = wheelPos;
  if (fabsf(d) > 2.0f) return;                 // re-armed / jump: don't teleport
  float h = odoHeading() / 57.2958f;
  odoX += d * WHEEL_R_CM * cosf(h);
  odoY += d * WHEEL_R_CM * sinf(h);
}

void printOdo() {
  Out.printf("odo x %.1f cm  y %.1f cm  heading %.1f deg (gyro)  %.1f deg (wheels)  yawLearn %.0f\n",
             odoX, odoY, odoHeading(), wheelHeading(), yawLearn);
}

// a queue of moves: go (cm) / turn (deg), each followed by a short settle
enum MoveType { MV_GO, MV_TURN };
struct Move { MoveType type; float val; };
const int MQ_MAX = 24;
Move mq[MQ_MAX]; int mqHead = 0, mqLen = 0;
enum MoveState { MS_IDLE, MS_GO, MS_TURN, MS_SETTLE };
MoveState mstate = MS_IDLE;
uint32_t mAt = 0;
float goStart = 0, goTarget = 0, turnGoal = 0;
int turnFixes = 0, turnPushes = 0;
bool lastWasTurn = false;
const float GO_SPEED = 4.0f;       // rad/s max (~13 cm/s)
const float GO_DECEL = 3.0f;       // rad/s^2, under DRIVE_ACCEL so the slew keeps up
const float TURN_DONE_DEG = 3.0f;
const uint32_t SETTLE_MS = 700;
const float GO_LAG_RAD = 2.5f;     // ~8 cm: hold point that far ahead of the wheels...
const uint32_t GO_STUCK_MS = 800;  // ...with still wheels this long = blocked
float goWheel0 = 0; uint32_t goStuckAt = 0;

void stopMoves(const char* why) {
  if (mstate == MS_IDLE && mqLen == 0) return;
  mstate = MS_IDLE; mqLen = 0;
  driveTarget = turnTarget = 0;
  if (why) Out.printf("moves stopped: %s\n", why);
}

void queueMove(int t, float v) {   // int, not MoveType: Arduino auto-prototypes come before the enum
  if (mqLen >= MQ_MAX) { Out.println("move queue full"); return; }
  mq[(mqHead + mqLen) % MQ_MAX] = { (MoveType)t, v }; mqLen++;
}

void startNextMove(uint32_t now) {
  if (mqLen == 0) { mstate = MS_IDLE; Out.print("moves done: "); printOdo(); return; }
  Move m = mq[mqHead]; mqHead = (mqHead + 1) % MQ_MAX; mqLen--;
  mAt = now;
  if (m.type == MV_GO) {
    goStart = posTarget; goTarget = m.val / WHEEL_R_CM;      // rad of wheel
    goWheel0 = wheelPos; goStuckAt = 0;
    mstate = MS_GO; lastWasTurn = false;
    Out.printf("go %.0f cm\n", m.val);
  } else {
    turnGoal = heading + m.val * yawSign();                  // raw gyro units
    turnFixes = 0; turnPushes = 0; holdPos = wheelPos; spinCap = SCAN_V_MAX;
    scanV = 0.4f;                     // start gently (wander may have left it at max)
    progHeading = heading; progAt = now; stallSince = 0;
    mstate = MS_TURN; lastWasTurn = true;
    Out.printf("turn %.0f deg\n", m.val);
  }
}

void updateMoves() {
  static uint32_t lastUs = 0;
  uint32_t us = micros();
  float dt = constrain((us - lastUs) * 1e-6f, 0.0f, 0.05f);
  lastUs = us;
  if (mstate == MS_IDLE && mqLen == 0) return;
  if (fallen || battLow) { stopMoves(fallen ? "fell" : "battery low"); return; }
  uint32_t now = millis();
  switch (mstate) {
    case MS_IDLE: startNextMove(now); break;
    case MS_GO: {
      float rem = goTarget - (posTarget - goStart);         // rad still to go (hold point)
      float sp = min(GO_SPEED, sqrtf(2 * GO_DECEL * fabsf(rem)));
      driveTarget = rem > 0 ? sp : -sp; turnTarget = 0;
      // BLOCKED (2026-12-10 book test): the hold point ran on while the wheels stood
      // still, the move said "done" 80 cm short and kept pushing into the book.
      // Hold point > GO_LAG_RAD ahead of the wheels + wheels ~still for GO_STUCK_MS = blocked.
      // measured from the start of this move (a left-over hold offset delayed it ~3 s)
      float lag = ((posTarget - goStart) - (wheelPos - goWheel0)) * (goTarget > 0 ? 1 : -1);
      if (lag > GO_LAG_RAD && fabsf(wheelVel) < 0.6f) {
        if (!goStuckAt) goStuckAt = now;
        else if (now - goStuckAt > GO_STUCK_MS) {
          float done = (wheelPos - goWheel0) * WHEEL_R_CM;
          posTarget = wheelPos;                             // stop pulling into whatever it is
          Out.printf("go: blocked after %.1f of %.0f cm\n", done, goTarget * WHEEL_R_CM);
          stopMoves("blocked");
          break;
        }
      } else goStuckAt = 0;
      bool timeout = now - mAt > (uint32_t)(fabsf(goTarget) / GO_SPEED * 1000 * 2.5f) + 3000;
      if (fabsf(rem) < 0.05f || timeout) {
        if (timeout) { Out.println("go: timeout (blocked? laser stop?)"); posTarget = wheelPos; }
        else posTarget = goStart + goTarget;                // land exactly on it
        driveTarget = 0; mstate = MS_SETTLE; mAt = now;
      }
      break;
    }
    case MS_TURN: {
      float rem = (turnGoal - heading) * yawSign();          // deg still to turn (+ = +turnCmd)
      if (fabsf(rem) < TURN_DONE_DEG) { turnTarget = 0; driveTarget = 0; mstate = MS_SETTLE; mAt = now; break; }
      int dir = rem > 0 ? 1 : -1;
      // precise turn: max ~1/3 of wander speed, slow down from 60 deg out (1st try
      // at full speed went 0 -> 104 deg in 1 s, overshot and swung to 137)
      if (spin(dir, constrain(fabsf(rem) / 60.0f, 0.25f, 0.5f), dt, now)) {
        // a crumb or the motor notches can hold it at the slow end of a turn:
        // push at full turn power and try again (square 2026-12-08 stopped 24 deg short)
        if (turnPushes < 3) {
          turnPushes++;
          Out.printf("turn: stuck %.0f deg short, pushing harder (%d)\n", fabsf(rem), turnPushes);
          spinCap = min(SCAN_V_MAX + 0.4f * turnPushes, 2.3f);   // 1.5, 1.9, 2.3 V
          scanV = spinCap; stallSince = 0; progHeading = heading; progAt = now;
        } else stopMoves("can't turn");
      }
      break;
    }
    case MS_SETTLE:
      driveTarget = 0; turnTarget = 0;
      if (now - mAt > SETTLE_MS) {
        // turn overshot/undershot more than a few degrees: nudge, max 2 times
        float rem = (turnGoal - heading) * yawSign();
        if (lastWasTurn && fabsf(rem) > TURN_DONE_DEG + 1 && turnFixes < 2) {
          turnFixes++; progHeading = heading; progAt = now; stallSince = 0;
          mstate = MS_TURN; mAt = now;
        } else startNextMove(now);
      }
      break;
    default: break;
  }
  driveKeyAt = turnKeyAt = now;                     // we are the one "holding the keys"
}

// line commands: '!' ... Enter
char cmdBuf[40]; int cmdLen = 0; bool cmdMode = false;

void runCommand(char* c) {
  float a = 0, b = 0; int n = 0;
  if (sscanf(c, "go %f", &a) == 1)        { if (wander) setWander(false); queueMove(MV_GO, a); }
  else if (sscanf(c, "turn %f", &a) == 1) { if (wander) setWander(false); queueMove(MV_TURN, a); }
  else if (sscanf(c, "square %f", &a) == 1) {
    if (wander) setWander(false);
    for (int i = 0; i < 4; i++) { queueMove(MV_GO, a); queueMove(MV_TURN, 90); }
  } else if (sscanf(c, "poly %d %f", &n, &a) == 2 && n >= 3 && n <= 8) {
    if (wander) setWander(false);
    for (int i = 0; i < n; i++) { queueMove(MV_GO, a); queueMove(MV_TURN, 360.0f / n); }
  } else if (!strcmp(c, "odo"))  printOdo();
  else if (!strcmp(c, "boot")) {                // why did it last restart? (BT misses the boot log)
    const char* why[] = { "unknown", "power on", "external pin", "software restart", "CRASH (panic)",
                          "interrupt watchdog", "task watchdog", "other watchdog", "deep sleep",
                          "BROWNOUT", "SDIO" };
    int r = (int)esp_reset_reason();
    Out.printf("last restart: %s (%d), up %lu s\n", (r >= 0 && r <= 10) ? why[r] : "?", r, millis() / 1000);
  }
  else if (!strcmp(c, "zero")) { odoZero(); Out.println("odo zeroed"); }
  else if (!strcmp(c, "stop")) stopMoves("asked");
  else Out.printf("unknown command: %s\n", c);
  (void)b;
}

void updateEyes() {
  uint32_t now = millis();
  if (battLow && now - fellAt >= FALL_COOLDOWN_MS) {  // low battery: fast blink
    bool on = (now / 100) % 2;
    setEyes(on, on);
  } else if (!fallen && (wander == W_SCAN || wander == W_AIM)) {           // wander: look where it turns
    setEyesLevel(wanderDir > 0 ? 255 : EYE_DIM, wanderDir > 0 ? EYE_DIM : 255);
  } else if (!fallen) {                                // balancing
    awakeEyes(now);
  } else if (now - fellAt < FALL_COOLDOWN_MS) {        // just fell: dizzy
    bool a = (now / 150) % 2;
    setEyes(a, !a);
  } else if (!armEnabled) {                            // stopped: asleep
    bool on = (now % 2000) < 80;
    setEyes(on, on);
  } else if (stillSince != 0) {                        // about to arm
    bool on = (now / 60) % 2;
    setEyes(on, on);
  } else if (fabsf(tilt - BALANCE_POINT) < 12.0f) {    // held near upright, not
    setEyesLevel(EYE_DIM, EYE_DIM);                    // in the window yet: dim
  } else {                                             // waiting, awake
    awakeEyes(now);
  }
}

void setup() {
  sigmaDeltaAttach(EYE_L, 312500);
  sigmaDeltaAttach(EYE_R, 312500);
  setEyes(true, true);                                 // eyes open while booting
  Serial.begin(115200);
  SerialBT.begin("Rabot");
  delay(2000);
  Out.println("\nRabot balance — auto-arm");

  for (int i = 0; i < N_MOTORS; i++) setupPins(motors[i]);

  ledcAttach(SV1, 50, 16);
  ledcAttach(SV2, 50, 16);
  // Boot in the pose we were last in, so a reset doesn't snap the legs.
  prefs.begin("chickbot", true);
  crouched = prefs.getBool("crch", false);
  prefs.end();
  sv1Us = crouched ? SV1_CROUCH : SV1_STAND;
  sv2Us = crouched ? SV2_CROUCH : SV2_STAND;
  servoUs(SV1, sv1Us);
  delay(400);
  servoUs(SV2, sv2Us);
  delay(600);

  // A brownout reset must never auto-arm (it used to restart balancing
  // in someone's hands, then brown out again).
  if (esp_reset_reason() == ESP_RST_BROWNOUT) {
    armEnabled = false;
    Out.println("BROWNOUT reset — auto-arm off, check battery");
  }
  battV = analogReadMilliVolts(35) * 5.545f / 1000.0f;
  if (battV < 3.0f) battV = 8.4f;     // USB only
  Out.printf("battery %.2f V\n", battV);

  Wire.begin(21, 19, 400000);   Wire.setTimeOut(10);
  Wire1.begin(22, 23, 400000);  Wire1.setTimeOut(10);
  delay(200);
  for (int i = 0; i < N_MOTORS; i++) resetEncoderConf(motors[i]);
  setupLasers();

  bool mpuOk = false;
  for (int i = 0; i < 10 && !mpuOk; i++) {
    Wire.beginTransmission(0x68);
    Wire.write(0x6B);
    Wire.write(0x00);
    mpuOk = (Wire.endTransmission() == 0);
    if (!mpuOk) delay(100);
  }
  if (!mpuOk) {
    Out.println("MPU not found — stopping");
    while (1) delay(1000);
  }
  delay(100);

  prefs.begin("chickbot", false);
  BAL_STAND  = prefs.getFloat("bal2", BAL_STAND);
  BAL_CROUCH = prefs.getFloat("balC", BAL_CROUCH);
  BALANCE_POINT = crouched ? BAL_CROUCH : BAL_STAND;

  if (MOTOR_ENABLED) {
    bool haveCal = prefs.getBool("cal", false) && !FORCE_RECAL;

    if (haveCal) {
      for (int i = 0; i < N_MOTORS; i++) {
        char k1[8], k2[8];
        sprintf(k1, "off%d", i);
        sprintf(k2, "dir%d", i);
        motors[i].offset = prefs.getFloat(k1, 0.0f);
        motors[i].encDir = prefs.getInt(k2, 1);
        motors[i].ready  = true;
      }
      prefs.end();
      Out.println("calibration loaded");
    } else {
      prefs.end();
      for (int i = 0; i < N_MOTORS; i++) calibrate(motors[i]);
      bool allOk = true;
      for (int i = 0; i < N_MOTORS; i++) if (!motors[i].ready) allOk = false;
      if (allOk) {
        prefs.begin("chickbot", false);
        for (int i = 0; i < N_MOTORS; i++) {
          char k1[8], k2[8];
          sprintf(k1, "off%d", i);
          sprintf(k2, "dir%d", i);
          prefs.putFloat(k1, motors[i].offset);
          prefs.putInt(k2, motors[i].encDir);
        }
        prefs.putBool("cal", true);
        prefs.end();
        Out.println("calibration saved");
      }
    }

    int ready = 0;
    for (int i = 0; i < N_MOTORS; i++) if (motors[i].ready) ready++;
    if (ready < 2) { Out.println("need both motors — stopping"); while (1) delay(1000); }
  } else {
    prefs.end();
  }

  Out.println("gyro bias — hold still");
  float sum = 0, ysum = 0; int n = 0;
  for (int i = 0; i < 400; i++) {
    float a[3], g[3];
    if (readMPU(a, g)) { sum += g[GYRO_PITCH]; ysum += g[ACC_UP]; n++; }
    delay(3);
  }
  if (n < 300) { Out.println("MPU unreliable — stopping"); while (1) delay(1000); }
  gyroBias = sum / n;
  yawBias = ysum / n;

  float a[3], g[3];
  readMPU(a, g);
  tilt = accTilt(a);
  fellAt = millis() - FALL_COOLDOWN_MS;       // ready to arm immediately

  Out.printf("\ntilt %.1f   balance %.1f   kp %.2f  kd %.3f  kv %.2f  kpos %.2f  maxV %.1f\n",
                tilt, BALANCE_POINT, kp, kd, kv, kpos, MAX_VOLTS);
  Out.printf("auto-arm %s — stand it up\n", armEnabled ? "on" : "off");
  Out.println("1/2 kp   3/4 kd   7/8 kv   k/l kpos   9/0 maxV   5/6 balance");
  Out.println("b set balance   z re-zero hold   t telemetry   r arm   x stop\n");
}

void loop() {
  updateEyes();
  updateLegs();
  updateDuck();
  updateLasers();
  updateBattery();
  updateWander();
  updateOdometry();
  updateMoves();
  if (battLow) driveTarget = 0;   // no driving on a low pack
  if (millis() - driveKeyAt > HOLD_MS) driveTarget = 0;   // arrow released
  if (millis() - turnKeyAt  > HOLD_MS) turnTarget  = 0;
  while (Serial.available() || SerialBT.available()) {
    char c = Serial.available() ? Serial.read() : SerialBT.read();
    if (cmdMode) {                                  // collecting a '!' line command
      if (c == '\n' || c == '\r') {
        cmdBuf[cmdLen] = 0; cmdMode = false;
        if (cmdLen) runCommand(cmdBuf);
      } else if (cmdLen < (int)sizeof(cmdBuf) - 1) cmdBuf[cmdLen++] = c;
      continue;
    }
    if (c == '!') { cmdMode = true; cmdLen = 0; continue; }
    switch (c) {
      case '1': kp   -= 0.1f;  break;
      case '2': kp   += 0.1f;  break;
      case '3': kd   -= 0.01f; break;
      case '4': kd   += 0.01f; break;
      case '7': kv   -= 0.05f; break;
      case '8': kv   += 0.05f; break;
      case 'k': kpos -= 0.05f; break;
      case 'l': kpos += 0.05f; break;
      case '9': MAX_VOLTS -= 0.5f; break;
      case '0': MAX_VOLTS += 0.5f; break;
      case '5': BALANCE_POINT -= 0.5f; saveBalance(); break;
      case '6': BALANCE_POINT += 0.5f; saveBalance(); break;
      case 'b': BALANCE_POINT = tilt;  saveBalance(); break;
      case 'z': posTarget = wheelPos;
                Out.println("hold position re-zeroed");
                continue;
      case 'Y': if (fallen) syncTest(); else Out.println("not while balancing");
                continue;
      case 'y': syncOn = !syncOn;
                Out.printf("wheel sync %s\n", syncOn ? "on" : "off");
                continue;
      case 't': telemetry = !telemetry;
                Out.printf("telemetry %s\n", telemetry ? "on" : "off");
                continue;
      case 'r': restart(); continue;
      case 'x': armEnabled = false;             // stays stopped
                if (!fallen) stopBalancing("stopped");
                else { allOff(); Out.println("stopped"); }
                continue;
      // hold-to-drive: drive.py repeats these while the arrow is held
      case 'w': stopMoves("wander"); setWander(wander == W_OFF); continue;
      case 'f': stopMoves("key"); if (wander) setWander(false); driveTarget =  DRIVE_SPEED; driveKeyAt = millis(); continue;
      case 'v': stopMoves("key"); if (wander) setWander(false); driveTarget = -DRIVE_SPEED; driveKeyAt = millis(); continue;
      case 'g': stopMoves("key"); if (wander) setWander(false); turnTarget  =  TURN_V;      turnKeyAt  = millis(); continue;
      case 'h': stopMoves("key"); if (wander) setWander(false); turnTarget  = -TURN_V;      turnKeyAt  = millis(); continue;
      case ' ': stopMoves("key"); if (wander) setWander(false); driveTarget = 0; turnTarget = 0; break;
      case 'c': autoCrouched = false; startPose(true);  continue;   // works while balancing
      case 's': autoCrouched = false; startPose(false); continue;
      case 'u': duckOn = !duckOn; autoCrouched = false;
                Out.printf("auto-duck %s\n", duckOn ? "on" : "off"); continue;
      case ',': BALANCE_POINT -= 0.1f; saveBalance(); break;
      case '.': BALANCE_POINT += 0.1f; saveBalance(); break;
      default: continue;
    }
    if (kp   < 0) kp   = 0;
    if (kd   < 0) kd   = 0;
    if (kv   < 0) kv   = 0;
    if (kpos < 0) kpos = 0;
    MAX_VOLTS = constrain(MAX_VOLTS, 1.0f, 8.0f);
    Out.printf("kp %.2f  kd %.3f  kv %.2f  kpos %.2f  maxV %.1f  balance %.1f  drive %+.1f  turn %+.1f\n",
                  kp, kd, kv, kpos, MAX_VOLTS, BALANCE_POINT, driveTarget, turnTarget);
  }

  if (!fallen && RUN_MS && millis() - runStart > RUN_MS) stopBalancing("time up");

  // ---- stopped: keep the filter alive, and auto-arm when stood up ----
  if (fallen) {
    static uint32_t idle = 0, idlePrint = 0;
    if (millis() - idle > 5) {
      idle = millis();
      float acc[3], gyr[3];
      if (readMPU(acc, gyr)) {
        idleGyro = GYRO_SIGN * (gyr[GYRO_PITCH] - gyroBias);
        tilt = 0.99f * (tilt + idleGyro * 0.005f) + 0.01f * accTilt(acc);
      }
    }
    if (telemetry && millis() - idlePrint > 250) {
      idlePrint = millis();
      Out.printf("[idle] tilt %+6.2f  front %d  up %d  bat %.2f\n", tilt, frontMm, upMm, battV);
    }

    // Upright AND still AND not just fallen. The stillness test is what
    // stops it engaging while it is being carried around.
    if (armEnabled && millis() - fellAt > FALL_COOLDOWN_MS) {
      bool upright = fabsf(tilt - BALANCE_POINT) < START_WINDOW;
      bool quiet   = fabsf(idleGyro) < ARM_GYRO_MAX;
      if (upright && quiet) {
        if (stillSince == 0) stillSince = millis();
        if (millis() - stillSince > ARM_STILL_MS) engage();
      } else {
        stillSince = 0;
      }
    }
    delay(2);
    return;
  }

  static uint32_t tNext = 0;
  uint32_t now = micros();
  if (tNext == 0) tNext = now;
  if ((int32_t)(now - tNext) < 0) return;
  tNext += PERIOD_US;
  if ((int32_t)(now - tNext) > (int32_t)PERIOD_US) tNext = now + PERIOD_US;

  // --- encoders ---
  float rawAngle[2], prevAngle[2];
  bool encDead = false;
  for (int i = 0; i < N_MOTORS; i++) {
    prevAngle[i] = motors[i].angle;
    float r = updateAngle(motors[i]);
    if (r < 0) {
      motors[i].fails++;
      motors[i].failTotal++;
      rawAngle[i] = motors[i].lastRaw;
      if (motors[i].fails > ENC_FAIL_LIMIT) encDead = true;
    } else {
      motors[i].fails = 0;
      rawAngle[i] = r;
    }
  }
  if (encDead) { stopBalancing("encoder dead"); return; }

  float vSum = 0, pSum = 0;
  for (int i = 0; i < N_MOTORS; i++) {
    vSum += ((motors[i].angle - prevAngle[i]) / DT) * MOTOR_SIGN[i];
    pSum += motors[i].angle * MOTOR_SIGN[i];
  }
  if (freshStart) { vSum = 0; freshStart = false; }   // no fake speed spike at arm
  wheelVel += ((vSum / N_MOTORS) - wheelVel) * VEL_ALPHA;
  wheelPos  = pSum / N_MOTORS;

  float twistNow = (motors[0].angle * MOTOR_SIGN[0] - motors[1].angle * MOTOR_SIGN[1]) / 2;
  if (!posInit) { posTarget = wheelPos; twist = twistTarget = twistNow; twistVel = 0; posInit = true; }
  twistVel += (((twistNow - twist) / DT) - twistVel) * VEL_ALPHA;
  twist = twistNow;

  // driving: slew the commands, then move the hold position along
  float dStep = DRIVE_ACCEL * DT, tStep = TURN_RATE * DT;
  float want = driveTarget;           // front laser: slow, then refuse
  if (want * FRONT_IS_FWD > 0 && frontMm > 0 && frontMm < SLOW_MM)
    want *= constrain((float)(frontMm - STOP_MM) / (SLOW_MM - STOP_MM), 0.0f, 1.0f);
  driveCmd += constrain(want - driveCmd, -dStep, dStep);
  turnCmd  += constrain(turnTarget  - turnCmd,  -tStep, tStep);
  posTarget += driveCmd * DT;

  float posErr = wheelPos - posTarget;
  if (fabsf(posErr) > maxDrift) maxDrift = fabsf(posErr);

  // --- MPU at 200 Hz ---
  static float gyroRate = 0;
  static int div = 0, mpuFails = 0;
  if (++div >= MPU_EVERY) {
    div = 0;
    float acc[3], gyr[3];
    if (readMPU(acc, gyr)) {
      mpuFails = 0;
      gyroRate = GYRO_SIGN * (gyr[GYRO_PITCH] - gyroBias);
      tilt = 0.99f * (tilt + gyroRate * MPU_DT) + 0.01f * accTilt(acc);
      yawRate = gyr[ACC_UP] - yawBias;               // deg/s around the vertical
      heading += yawRate * MPU_DT;
      // learn which way the gyro counts vs the wheels (any real turn teaches it)
      if (fabsf(twistVel) > 0.3f && fabsf(yawRate) > 10)   // slow precise turns teach it too
        yawLearn = constrain(yawLearn + ((twistVel * yawRate > 0) ? 1 : -1), -50.0f, 50.0f);
    } else if (++mpuFails > 20) {
      stopBalancing("MPU fail");
      return;
    }
  }

  // Outer loop. kv brings the wheels to a stop; kpos decides WHERE they
  // stop. Without the position term the robot random-walks until it hits
  // something.
  float lean   = constrain(kv * (wheelVel - driveCmd) + kpos * posErr, -MAX_LEAN, MAX_LEAN);
  float target = BALANCE_POINT + lean;

  float ramp  = constrain((millis() - runStart) / RAMP_MS, 0.0f, 1.0f);
  float error = target - tilt;
  float raw   = kp * error - kd * gyroRate;
  float out   = constrain(raw, -MAX_VOLTS, MAX_VOLTS) * ramp;

  if (fabsf(raw) >= MAX_VOLTS) satTicks++;

  sumErr += (tilt - BALANCE_POINT);
  sumVel += wheelVel;
  nStats++;

  if (FALL_STOP && fabsf(tilt - BALANCE_POINT) > FALL_LIMIT) {
    stopBalancing("fallen");
    return;
  }

  // wheel sync: hold the heading unless steering
  float yawV = 0;
  if (!syncOn || turnTarget != 0 || fabsf(turnCmd) > 0.01f) {
    twistTarget = twist;
  } else {
    float e = twistTarget - twist;
    if (e >  TWIST_MAXE) { twistTarget = twist + TWIST_MAXE; e =  TWIST_MAXE; }
    if (e < -TWIST_MAXE) { twistTarget = twist - TWIST_MAXE; e = -TWIST_MAXE; }
    yawV = constrain(K_TWIST * e - KD_TWIST * twistVel, -TWIST_MAXV, TWIST_MAXV) * ramp;
  }

  for (int i = 0; i < N_MOTORS; i++) {
    float v = out + (i == 0 ? turnCmd + yawV : -turnCmd - yawV);
    v = constrain(v, -MAX_VOLTS, MAX_VOLTS);
    if (motors[i].ready) setTorqueAt(motors[i], rawAngle[i], v * MOTOR_SIGN[i]);
  }

  if (telemetry) {
    static uint32_t last = 0;
    if (millis() - last >= 50) {        // 20 Hz for live tuning logs
      last = millis();
      static uint8_t n = 0;
      btMute = (++n % 4) != 0;          // Bluetooth gets 5 Hz (it lagged ~15 s at 20 Hz)
      Out.printf("tilt %+6.2f  gyro %+7.1f  vel %+6.2f  pos %+7.2f  lean %+5.1f  out %+5.2f  front %d  up %d  bat %.2f  x %.1f  y %.1f  hd %.0f\n",
                    tilt, gyroRate, wheelVel, posErr, lean, out, frontMm, upMm, battV, odoX, odoY, odoHeading());
      btMute = false;
    }
  }
}
