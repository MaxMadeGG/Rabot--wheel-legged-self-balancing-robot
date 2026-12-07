// Rabot app — shared by the PC (Electron) and Android builds.
// Talks the same one-letter protocol as balanceBridge/drive.py over classic
// Bluetooth serial (SPP). The robot firmware is unchanged.
"use strict";

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- transports
// Each transport: list() -> [{id, name, sub}], connect(id), send(text), close()
// and calls onData(text) / onStatus(state, msg).
let onData = () => {}, onStatus = () => {};

const AndroidTransport = {
  // window.AndroidBT is the Java bridge (MainActivity.java)
  async list() { return JSON.parse(window.AndroidBT.paired()); },
  async connect(id) { window.AndroidBT.connect(id); },          // async; result via onStatus
  send(t) { window.AndroidBT.send(t); },
  close() { window.AndroidBT.close(); },
};
window.rabotNative = {                       // called from Java
  data: (t) => onData(t),
  status: (s, m) => onStatus(s, m || ""),
};

const SerialTransport = {
  // Electron: Web Serial; main.js answers requestPort() with our own picker.
  port: null, writer: null, reading: false,
  async list() { return []; },               // picking happens in requestPort
  async connect() {
    onStatus("wait", "opening…");
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: 115200 });
    this.writer = this.port.writable.getWriter();
    onStatus("on", "connected");
    this.readLoop();
  },
  async readLoop() {
    this.reading = true;
    const dec = new TextDecoder();
    try {
      while (this.port && this.port.readable && this.reading) {
        const reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            onData(dec.decode(value, { stream: true }));
          }
        } finally { reader.releaseLock(); }
      }
    } catch (e) {
      onStatus("off", "lost: " + e.message);
    }
  },
  send(t) { if (this.writer) this.writer.write(new TextEncoder().encode(t)).catch(() => {}); },
  async close() {
    this.reading = false;
    try { this.writer && this.writer.releaseLock(); } catch {}
    try { this.port && await this.port.close(); } catch {}
    this.port = this.writer = null;
    onStatus("off", "not connected");
  },
};

const transport = window.AndroidBT ? AndroidTransport
                : navigator.serial ? SerialTransport : null;

// ---------------------------------------------------------------- connection
let connected = false;
onStatus = (state, msg) => {
  connected = state === "on";
  $("connDot").className = "dot " + state;
  $("connText").textContent = msg;
  $("connectBtn").textContent = connected ? "Disconnect" : "Connect";
  if (connected) { lastTele = 0; connectedAt = Date.now(); log("connected"); }
  else if (state === "off" && msg && msg !== "not connected") log(msg);
};

async function connectFlow() {
  if (!transport) { alert("No Bluetooth serial support here."); return; }
  if (connected) { stopDriving(); transport.close(); return; }
  try {
    if (transport === AndroidTransport) {
      const devs = await transport.list();
      const id = await pick(devs);
      if (!id) return;
      localStorage.rabotDevice = id;
      onStatus("wait", "connecting…");
      await transport.connect(id);
    } else {
      await transport.connect();
    }
  } catch (e) {
    onStatus("off", "failed: " + (e.message || e));
  }
}
$("connectBtn").onclick = connectFlow;

// Device picker (Android: paired devices; PC: COM ports from main.js)
function pick(items) {
  return new Promise((resolve) => {
    const list = $("pickList");
    list.innerHTML = "";
    if (!items.length) list.innerHTML = '<div class="hint">Nothing found. Pair Rabot first.</div>';
    // Rabot first
    items.sort((a, b) => (/rabot/i.test(b.name) ? 1 : 0) - (/rabot/i.test(a.name) ? 1 : 0));
    for (const it of items) {
      const b = document.createElement("button");
      b.innerHTML = `${esc(it.name)}<span class="sub">${esc(it.sub || it.id)}</span>`;
      b.onclick = () => { close(); resolve(it.id); };
      list.appendChild(b);
    }
    const close = () => $("picker").classList.add("hidden");
    $("pickCancel").onclick = () => { close(); resolve(null); };
    $("picker").classList.remove("hidden");
  });
}
if (window.rabotHost) {                       // Electron preload: COM port list
  window.rabotHost.onPorts(async (ports) => {
    const items = ports.map((p) => ({ id: p.portId, name: p.portName,
      sub: p.displayName || "" }));
    const remembered = items.find((i) => i.name === localStorage.rabotPort);
    const id = remembered ? remembered.id : await pick(items);
    const chosen = items.find((i) => i.id === id);
    if (chosen) localStorage.rabotPort = chosen.name;
    window.rabotHost.choosePort(id || "");
  });
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function send(t) { if (connected) transport.send(t); }

// ---------------------------------------------------------------- incoming
let buf = "", lastTele = 0, connectedAt = 0, lastToggle = 0;
const tiltHist = [];                          // [time, tilt]

onData = (text) => {
  buf += text;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, "");
    buf = buf.slice(i + 1);
    handleLine(line);
  }
  if (buf.length > 4000) buf = "";
};

const num = (line, key) => {
  const m = line.match(new RegExp(key + "\\s+([-+]?\\d+(?:\\.\\d+)?)"));
  return m ? parseFloat(m[1]) : null;
};

let balancing = false;
function handleLine(line) {
  if (!line.trim()) return;
  const isIdle = line.startsWith("[idle]");
  if (isIdle || line.startsWith("tilt ")) {
    lastTele = Date.now();
    const tilt = num(line, "tilt"), front = num(line, "front"), bat = num(line, "bat");
    if (tilt !== null) { $("tTilt").textContent = tilt.toFixed(1); tiltHist.push([Date.now(), tilt]); }
    if (!isIdle) {
      const vel = num(line, "vel"), out = num(line, "out");
      if (vel !== null) $("tVel").textContent = vel.toFixed(1);
      if (out !== null) $("tOut").textContent = out.toFixed(1);
    } else {
      $("tVel").textContent = "0.0"; $("tOut").textContent = "0.0";
    }
    if (front !== null) showFront(front);
    if (bat !== null) showBat(bat);
    if (isIdle && stateText === "balancing") setState("stopped");
    else if (!isIdle && !/crouch|standing|battery/.test(stateText)) setState("balancing");
    return;
  }
  // events
  log(line);
  if (/^armed/.test(line)) { balancing = true; setState("balancing"); }
  else if (/fallen|stopped|BATTERY EMPTY|encoder dead|MPU fail/.test(line)) { balancing = false; setState(/fallen/.test(line) ? "fallen" : "stopped"); setWander(false); }
  else if (/^wander ON/.test(line)) setWander(true);
  else if (/^wander off/.test(line)) setWander(false);
  else if (/^crouching\.\.\./.test(line)) setState("crouching…");
  else if (/^standing up/.test(line)) setState("standing up…");
  else if (/^(crouched|standing) /.test(line)) setState(balancing ? "balancing" : "stopped");
  else if (/BATTERY LOW/.test(line)) setState("battery low!");
  else if (/auto-arm on/.test(line)) setState("waiting (stand it up)");
}

let stateText = "—";
function setState(s) { stateText = s; $("tState").textContent = s; }
function setWander(on) { $("wanderBtn").classList.toggle("on", on); $("wanderBtn").textContent = on ? "Wander ON" : "Wander"; }

function showFront(mm) {
  const el = $("frontBar");
  if (mm < 0) { $("tFront").textContent = "clear"; el.style.width = "100%"; el.style.background = "var(--ok)"; return; }
  $("tFront").textContent = (mm / 10).toFixed(0) + " cm";
  el.style.width = Math.min(100, mm / 12) + "%";                  // 1.2 m = full
  el.style.background = mm < 250 ? "var(--bad)" : mm < 600 ? "var(--warn)" : "var(--ok)";
}
function showBat(v) {
  $("tBat").textContent = v.toFixed(2) + " V";
  const pct = Math.max(0, Math.min(100, (v - 6.4) / (8.4 - 6.4) * 100));
  const el = $("batBar");
  el.style.width = pct + "%";
  el.style.background = v < 6.8 ? "var(--bad)" : v < 7.4 ? "var(--warn)" : "var(--ok)";
}

// Telemetry is a toggle ('t') on the robot and starts OFF after a reset:
// if nothing arrives for a while, toggle it on (never more than every 5 s).
setInterval(() => {
  if (!connected) return;
  const now = Date.now();
  if (now - connectedAt > 1500 && now - lastTele > 2500 && now - lastToggle > 5000) {
    lastToggle = now;
    send("t");
  }
}, 500);

// ---------------------------------------------------------------- chart
const cv = $("chart"), cx = cv.getContext("2d");
function drawChart() {
  const w = cv.width = cv.clientWidth * devicePixelRatio, h = cv.height = cv.clientHeight * devicePixelRatio;
  const now = Date.now();
  while (tiltHist.length && now - tiltHist[0][0] > 10000) tiltHist.shift();
  cx.clearRect(0, 0, w, h);
  const range = 10;                                              // ±10°
  const y = (t) => h / 2 - Math.max(-range, Math.min(range, t)) / range * (h / 2 - 2);
  cx.strokeStyle = "#2a313b"; cx.lineWidth = 1;
  cx.beginPath(); cx.moveTo(0, h / 2); cx.lineTo(w, h / 2); cx.stroke();
  cx.strokeStyle = "#4fb3ff"; cx.lineWidth = 2 * devicePixelRatio;
  cx.beginPath();
  tiltHist.forEach(([t, v], i) => {
    const x = w - (now - t) / 10000 * w;
    i ? cx.lineTo(x, y(v)) : cx.moveTo(x, y(v));
  });
  cx.stroke();
  requestAnimationFrame(drawChart);
}
requestAnimationFrame(drawChart);

// ---------------------------------------------------------------- controls
// Hold-to-drive: while a direction is held, its key is re-sent every 120 ms;
// the robot stops 350 ms after the last one (so a lost link = it stops).
const held = new Set();
setInterval(() => {
  if (!held.size) return;
  let k = "";
  if (held.has("f")) k += "f"; else if (held.has("v")) k += "v";
  if (held.has("g")) k += "g"; else if (held.has("h")) k += "h";
  send(k);
}, 120);
function press(k, on) {
  on ? held.add(k) : held.delete(k);
  document.querySelectorAll(`.hold[data-key="${k}"]`).forEach((b) => b.classList.toggle("held", on));
}
function stopDriving() { held.clear(); document.querySelectorAll(".hold").forEach((b) => b.classList.remove("held")); }

document.querySelectorAll(".hold").forEach((b) => {
  const k = b.dataset.key;
  b.addEventListener("pointerdown", (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); press(k, true); });
  const up = () => press(k, false);
  b.addEventListener("pointerup", up);
  b.addEventListener("pointercancel", up);
  b.addEventListener("lostpointercapture", up);
});
document.querySelectorAll("[data-cmd]").forEach((b) => {
  b.addEventListener("click", () => {
    const c = b.dataset.cmd;
    if (c === "x") stopDriving();
    send(c);
  });
});

// PC keyboard: arrows hold, letters like drive.py
const ARROWS = { ArrowUp: "f", ArrowDown: "v", ArrowLeft: "g", ArrowRight: "h" };
window.addEventListener("keydown", (e) => {
  if (ARROWS[e.key]) { e.preventDefault(); press(ARROWS[e.key], true); return; }
  if (e.repeat) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); stopDriving(); send(" "); }
  else if ("xrcsw".includes(k) && k.length === 1) { if (k === "x") stopDriving(); send(k); }
});
window.addEventListener("keyup", (e) => { if (ARROWS[e.key]) press(ARROWS[e.key], false); });
window.addEventListener("blur", stopDriving);

// ---------------------------------------------------------------- log
function log(t) {
  const el = $("log");
  const time = new Date().toLocaleTimeString();
  el.textContent += `${time}  ${t}\n`;
  const lines = el.textContent.split("\n");
  if (lines.length > 200) el.textContent = lines.slice(-200).join("\n");
  el.scrollTop = el.scrollHeight;
}
log(transport ? "ready — press Connect" : "no Bluetooth serial support in this browser");
