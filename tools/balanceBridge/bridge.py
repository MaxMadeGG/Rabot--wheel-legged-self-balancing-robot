"""Serial bridge for live tuning of the balance sketch.

- Holds COM3, logs every line with a timestamp to runs.log (append).
- Anything appended to cmd.txt is sent to the robot (so keys can be sent while
  the port is held).
- Prints only the important lines (run reports, arm/stop events, errors) so a
  watcher gets one event per run.

Usage: python -u bridge.py COM3 [--reset]   (--reset re-enables auto-arm)
"""
import os, re, sys, time, serial

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "runs.log")
CMD = os.path.join(HERE, "cmd.txt")
KEEP = re.compile(r"after .* s|^\s+kp |max drift|armed|stopped|FAILED|stopping|gave up|"
                  r"balance -?\d|telemetry|Chickbot|calibration|hold position|crouched|standing")

s = serial.Serial(sys.argv[1], 115200, timeout=0.05)
if "--reset" in sys.argv:
    s.dtr = False; s.rts = True; time.sleep(0.2); s.rts = False
open(CMD, "w").close()
sent = 0
log = open(LOG, "a", encoding="utf-8")
log.write(f"\n===== bridge start {time.strftime('%Y-%m-%d %H:%M:%S')} =====\n")
print("bridge running", flush=True)
buf = ""
while True:
    try:
        data = s.read(4096)
    except serial.SerialException as e:
        print(f"SERIAL LOST: {e}", flush=True); break
    if data:
        buf += data.decode(errors="replace")
        *lines, buf = buf.split("\n")
        t = time.strftime("%H:%M:%S")
        for line in lines:
            line = line.rstrip("\r")
            log.write(f"{t} {line}\n")
            if KEEP.search(line):
                print(f"{t} {line}", flush=True)
        log.flush()
    try:
        c = open(CMD, encoding="utf-8").read()
    except OSError:
        c = ""
    if len(c) > sent:
        new = c[sent:]; sent = len(c)
        for ch in new:                      # newline too: it ends '!' commands
            s.write(ch.encode()); time.sleep(0.01)
        log.write(f"{time.strftime('%H:%M:%S')} >>> sent {new.strip()!r}\n"); log.flush()
