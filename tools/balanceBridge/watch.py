"""Watch balance live for N seconds via runs.log: every 3 s print tilt/vel
swing (min..max), mean out, position change; if the tilt swing keeps growing
(rocking building up) send a key (e.g. 'k' to lower kpos) once.

Usage: python watch.py SECONDS [SAFETY_KEY]
"""
import os, re, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG, CMD = os.path.join(HERE, "runs.log"), os.path.join(HERE, "cmd.txt")
secs = float(sys.argv[1]); key = sys.argv[2] if len(sys.argv) > 2 else None
f = open(LOG, encoding="utf-8", errors="replace"); f.seek(0, 2)
pat = re.compile(r"tilt\s+([-+\d.]+)\s+gyro.*vel\s+([-+\d.]+).*out\s+([-+\d.]+).*x\s+([-+\d.]+)\s+y\s+([-+\d.]+)")
t0 = tb = time.time(); win = []; swings = []; sent = False; last_rx = time.time()
while time.time() - t0 < secs:
    line = f.readline()
    if not line:
        time.sleep(0.05)
        if time.time() - last_rx > 4:
            print(f"{time.time()-t0:5.0f}s  NO DATA for 4 s (Bluetooth stalled?)", flush=True); last_rx = time.time()
    else:
        last_rx = time.time()
        if "fallen" in line or "stopped" in line:
            print(line.strip(), flush=True); break
        m = pat.search(line)
        if m: win.append([float(v) for v in m.groups()])
    if time.time() - tb >= 3 and win:
        t = [r[0] for r in win]; v = [r[1] for r in win]
        sw = max(t) - min(t); swings.append(sw)
        print(f"{time.time()-t0:5.0f}s  tilt {min(t):+.1f}..{max(t):+.1f}  vel {min(v):+.1f}..{max(v):+.1f}  "
              f"out {sum(r[2] for r in win)/len(win):+.2f}  x {win[-1][3]:+.1f} y {win[-1][4]:+.1f}", flush=True)
        if key and not sent and len(swings) >= 3 and swings[-1] > 3.0 and swings[-1] > swings[-2] > swings[-3]:
            open(CMD, "a").write(key); sent = True
            print(f"       rocking is building up -> sent '{key}'", flush=True)
        win = []; tb = time.time()
