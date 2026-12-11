"""Records a webcam clip for every balance run: starts on 'armed' in runs.log,
stops 1.5 s after 'fallen'/'stopped'. Clips go to clips/run_HHMMSS.mp4."""
import os, subprocess, time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "runs.log")
OUT = os.path.join(HERE, "clips")
os.makedirs(OUT, exist_ok=True)

f = open(LOG, encoding="utf-8", errors="replace")
f.seek(0, 2)
rec = None
stop_at = None
while True:
    line = f.readline()
    if not line:
        time.sleep(0.05)
        if rec and stop_at and time.time() > stop_at:
            rec.communicate(b"q"); print("saved", name, flush=True); rec = stop_at = None
        continue
    if " armed" in line and rec is None:
        name = os.path.join(OUT, "run_" + time.strftime("%H%M%S") + ".mkv")
        rec = subprocess.Popen(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "dshow",
             "-video_size", "1280x720", "-framerate", "30", "-rtbufsize", "200M",
             "-i", "video=HD Pro Webcam C920", "-c:v", "libx264", "-preset", "ultrafast",
             "-y", name], stdin=subprocess.PIPE)
        stop_at = None
    elif rec and ("fallen" in line or "stopped" in line or "gave up" in line):
        stop_at = time.time() + 1.5
