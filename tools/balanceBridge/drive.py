"""Drive Rabot with the arrow keys (bridge.py must be running).

  HOLD Up / Down     drive forward / backward   (let go = stops, keeps balancing)
  HOLD Left / Right  turn
  c / s              crouch / stand      x  MOTORS OFF      r  arm
  w                  wander mode on/off (drives by itself, laser = eyes)
  q                  quit this program

Only works while THIS window is the active one.
Keys are appended to cmd.txt; bridge.py sends them to the robot.
"""
import ctypes, msvcrt, os, time

CMD = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cmd.txt")
user32 = ctypes.windll.user32
VK = {"f": 0x26, "v": 0x28, "g": 0x25, "h": 0x27}   # up, down, left, right
TICK = 0.12                                         # robot stops 350 ms after the last key

def send(keys):
    with open(CMD, "a", encoding="utf-8") as f:
        f.write(keys)

def held(vk):
    return user32.GetAsyncKeyState(vk) & 0x8000

print(__doc__)
myWindow = user32.GetForegroundWindow()     # the window this was started in
shown = ""
while True:
    active = user32.GetForegroundWindow() == myWindow
    keys = ""
    if active:
        if held(VK["f"]):   keys += "f"
        elif held(VK["v"]): keys += "v"
        if held(VK["g"]):   keys += "g"
        elif held(VK["h"]): keys += "h"
    if keys:
        send(keys)
    state = {"": "balancing", "f": "forward", "v": "back"}.get(keys.strip("gh"), "") + \
            (" + left" if "g" in keys else " + right" if "h" in keys else "")
    if state != shown:
        print(state, flush=True); shown = state

    while msvcrt.kbhit():                   # other keys; drop arrow-key codes
        ch = msvcrt.getch()
        if ch in (b"\xe0", b"\x00"):
            msvcrt.getch(); continue
        c = ch.decode(errors="ignore")
        if c == "q":
            raise SystemExit
        if c in "csxrw ":
            send(c); print({"c": "crouch", "s": "stand", "x": "MOTORS OFF", "r": "arm", "w": "wander on/off", " ": "stop (ends wander)"}[c], flush=True)
    time.sleep(TICK)
