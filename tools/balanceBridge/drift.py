"""Measure balance drift for N seconds via the running bridge (runs.log).
Optionally send a key first. Prints mean tilt, mean wheel speed, wheel position
change (rad and cm) and mean motor output — for balance-point tuning.

Usage: python drift.py SECONDS [KEY]
"""
import os, re, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG, CMD = os.path.join(HERE, "runs.log"), os.path.join(HERE, "cmd.txt")
secs = float(sys.argv[1])
f = open(LOG, encoding="utf-8", errors="replace"); f.seek(0, 2)
if len(sys.argv) > 2:
    open(CMD, "a").write(sys.argv[2])
time.sleep(2.0)                     # let it settle after the change
f.seek(0, 2)
rows, events, t0 = [], [], time.time()
pat = re.compile(r"tilt\s+([-+\d.]+)\s+gyro.*vel\s+([-+\d.]+).*out\s+([-+\d.]+).*x\s+([-+\d.]+)\s+y\s+([-+\d.]+)")
while time.time() - t0 < secs:
    line = f.readline()
    if not line:
        time.sleep(0.05); continue
    m = pat.search(line)
    if m: rows.append([float(v) for v in m.groups()])
    elif "fallen" in line or "balance" in line: events.append(line.strip())
for e in events: print(e)
if len(rows) < 5: print("not enough data", len(rows)); sys.exit()
n = len(rows)
mt = sum(r[0] for r in rows) / n; mv = sum(r[1] for r in rows) / n; mo = sum(r[2] for r in rows) / n
dx = rows[-1][3] - rows[0][3]; dy = rows[-1][4] - rows[0][4]
print(f"n {n}  tilt {mt:+.2f}  vel {mv:+.3f} rad/s  out {mo:+.2f} V  moved x {dx:+.1f} y {dy:+.1f} cm in {secs:.0f} s")
