import re, sys, time, numpy as np
LOG="runs.log"
def grab(sec):
    f=open(LOG,encoding="utf-8",errors="replace"); f.seek(0,2); t0=time.time(); rows=[]; ev=[]
    while time.time()-t0<sec:
        l=f.readline()
        if not l: time.sleep(0.05); continue
        if "fallen" in l or "stopped" in l: ev.append(l.strip())
        m=re.findall(r'(?:tilt|gyro|vel|pos|lean|out)\s+([+-]?[\d.]+)',l)
        if "gyro" in l and len(m)==6: rows.append([float(x) for x in m])
    return np.array(rows), ev
def stats(d,label):
    t,g,v,p,le,o=d.T
    x=g-g.mean(); f=np.fft.rfftfreq(len(x),0.05); P=abs(np.fft.rfft(x)); pk=f[np.argmax(P[5:])+5]
    print(f"{label}: n {len(d)}  tilt std {t.std():.2f}  gyro std {g.std():.2f} (peak {pk:.2f} Hz)  vel std {v.std():.2f}  pos std {p.std():.2f}  out std {o.std():.2f}  mean vel {v.mean():+.2f}", flush=True)
keys=sys.argv[1]; sec=float(sys.argv[2])
a,ev=grab(sec); stats(a,"before"); print(ev)
open("cmd.txt","a").write(keys+"\n"); time.sleep(1)
b,ev=grab(sec); stats(b,"after "); print(ev)
