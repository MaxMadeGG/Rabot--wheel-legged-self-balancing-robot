"""Rocking score over N seconds via runs.log, optionally after sending keys.
rms wheel speed (rad/s) + rms tilt deviation (deg) + drift (cm). Lower = calmer.
Usage: python rock.py SECONDS [KEYS]
"""
import os, re, sys, time, math

HERE = os.path.dirname(os.path.abspath(__file__))
LOG, CMD = os.path.join(HERE, "runs.log"), os.path.join(HERE, "cmd.txt")
secs = float(sys.argv[1])
f = open(LOG, encoding="utf-8", errors="replace"); f.seek(0, 2)
if len(sys.argv) > 2: open(CMD, "a").write(sys.argv[2])
time.sleep(3); f.seek(0, 2)
pat = re.compile(r"tilt\s+([-+\d.]+)\s+gyro.*vel\s+([-+\d.]+).*out\s+([-+\d.]+).*x\s+([-+\d.]+)\s+y\s+([-+\d.]+)")
rows, params, t0 = [], "", time.time()
while time.time() - t0 < secs:
    line = f.readline()
    if not line: time.sleep(0.05); continue
    if "fallen" in line: print(line.strip()); break
    if " kpos " in line: params = line.strip()
    m = pat.search(line)
    if m: rows.append([float(v) for v in m.groups()])
if len(rows) < 10: print("not enough data", len(rows)); sys.exit()
n = len(rows); mt = sum(r[0] for r in rows) / n
rv = math.sqrt(sum(r[1] ** 2 for r in rows) / n)
rt = math.sqrt(sum((r[0] - mt) ** 2 for r in rows) / n)
d = math.hypot(rows[-1][3] - rows[0][3], rows[-1][4] - rows[0][4])
print(f"n {n}  rocking: vel rms {rv:.2f} rad/s  tilt rms {rt:.2f} deg  drift {d:.1f} cm")
