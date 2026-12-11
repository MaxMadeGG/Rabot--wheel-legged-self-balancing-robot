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
  if (connected) {
    lastTele = 0; connectedAt = Date.now(); log("connected");
    // Rabot may have been moved or restarted since the map was made: don't trust the pose
    // until a spin matches it (Come here / Where am I? search the whole map while lost)
    if (mapCells.size && !lost) setLost(true, "new connection, not synced to the map yet");
  }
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
    // the remembered COM port may be stale (Rabot was re-paired and moved COM7 -> COM6):
    // forget it so the next Connect shows the list again
    delete localStorage.rabotPort;
    onStatus("off", "failed: " + (e.message || e) + " — press Connect to pick the port");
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

// value after a whole-word key ("x 12.3" must not match inside another word)
const num = (line, key) => {
  const m = line.match(new RegExp("(?:^|\\s)" + key + "\\s+([-+]?\\d+(?:\\.\\d+)?)"));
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
      // wheels racing far faster than it ever drives (max 9 rad/s) = lifted / wheels in the air
      fastWheels = vel !== null && Math.abs(vel) > 15 ? fastWheels + 1 : 0;
      if (fastWheels >= 2 && mapCells.size && !lost) setLost(true, "wheels racing — lifted?");
      if (out !== null) $("tOut").textContent = out.toFixed(1);
    } else {
      $("tVel").textContent = "0.0"; $("tOut").textContent = "0.0";
    }
    if (front !== null) { showFront(front); onFront(front); }
    if (bat !== null) showBat(bat);
    const up = num(line, "up");
    if (up !== null) $("tUp").textContent = up < 0 ? "clear" : (up / 10).toFixed(0) + " cm";
    const x = num(line, "x"), y = num(line, "y"), hd = num(line, "hd");
    if (x !== null && y !== null && hd !== null) showPos(x, y, hd);
    if (!isIdle && front !== null && pose && x !== null) mapRay(front, tilt);
    if (isIdle && stateText === "balancing") setState("stopped");
    else if (!isIdle && !/crouch|standing|battery|moving/.test(stateText)) setState("balancing");
    return;
  }
  // events
  log(line);
  if (/^Rabot balance/.test(line) && mapCells.size) setLost(true, "Rabot restarted");   // boot: odometry back to 0
  if (/^armed/.test(line)) {
    balancing = true; setState("balancing");
    if (fellLost) { fellLost = false; setTimeout(() => { if (lost) log("standing again — press 📍 Where am I? (in Draw) so the map lines up"); }, 1500); }
  }
  else if (/^(fallen|stopped)|BATTERY EMPTY|encoder dead|MPU fail/.test(line)) {   // not "moves stopped"
    balancing = false; setState(/fallen/.test(line) ? "fallen" : "stopped"); setWander(false);
    if (follow) endFollow("robot " + (/fallen/.test(line) ? "fell" : "stopped"));
    if (findMe) finishFindMe(false);
    if (/fallen/.test(line) && mapCells.size) { fellLost = true; setLost(true, "it fell"); }
  }
  else if (/^wander ON/.test(line)) setWander(true);
  else if (/^wander off/.test(line)) setWander(false);
  else if (/^(go |turn )/.test(line)) { setState("moving…"); if (follow) follow.going = /^go /.test(line); }
  else if (/^moves (done|stopped)/.test(line)) {
    setState(balancing ? "balancing" : "stopped");
    // "moves done: odo x 4.9 cm  y -3.2 cm  heading 366.8 deg ..." = exact pose for the next leg
    const x = num(line, "x"), y = num(line, "y"), hd = num(line, "heading");
    if (x !== null && y !== null && hd !== null) showPos(x, y, hd);
    if (findMe) finishFindMe(/done/.test(line) || /can't turn/.test(line));
    else if (follow) /done/.test(line) ? followDone() : followStopped(line.replace(/^moves stopped:\s*/, ""));
  }
  else if (/^go: blocked after/.test(line)) markBlocked();
  else if (/^odo zeroed/.test(line)) { path.length = 0; if (mapCells.size) { mapClear(); log("new zero: map cleared"); } else setCorr({ dx: 0, dy: 0, dth: 0 }); setLost(false); }
  else if (/^auto-duck (on|off)/.test(line)) setDuck(/on/.test(line));
  else if (/^crouching\.\.\./.test(line)) setState("crouching…");
  else if (/^standing up/.test(line)) setState("standing up…");
  else if (/^(crouched|standing) /.test(line)) setState(balancing ? "balancing" : "stopped");
  else if (/BATTERY LOW/.test(line)) setState("battery low!");
  else if (/auto-arm on/.test(line)) setState("waiting (stand it up)");
}

let stateText = "—";
let fellLost = false, fastWheels = 0;
function setState(s) { stateText = s; $("tState").textContent = s; }
function setWander(on) { $("wanderBtn").classList.toggle("on", on); $("wanderBtn").textContent = on ? "Wander ON" : "Wander"; }
// auto-duck starts ON after every robot reset; 'u' toggles and the robot answers "auto-duck on/off"
function setDuck(on) { $("duckBtn").classList.toggle("on", on); $("duckBtn").textContent = on ? "Duck ON" : "Duck off"; }

// ---------------------------------------------------------------- position (odometry)
// telemetry "x <cm> y <cm> hd <deg>"; + heading = left turn. Path kept for the Path view.
const path = [];                               // [x, y]
let pose = null;                 // CORRECTED pose (odometry + map correction): everything uses this
let rawPose = null;              // what the robot says (odometry only)
// map correction (step 2, "SLAM"): world = rotate(raw, dth) + (dx, dy), heading + dth
let corr = { dx: 0, dy: 0, dth: 0 };
try { corr = JSON.parse(localStorage.rabotCorr) || corr; } catch { /* none */ }
function applyCorr(x, y, hd) {
  const t = corr.dth * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
  return { x: c * x - s * y + corr.dx, y: s * x + c * y + corr.dy, hd: hd + corr.dth };
}
function showPos(rx, ry, rhd) {
  rawPose = { x: rx, y: ry, hd: rhd };
  pose = applyCorr(rx, ry, rhd);
  const { x, y, hd } = pose;
  $("tPos").textContent = `x ${x.toFixed(0)}  y ${y.toFixed(0)} cm · ${hd.toFixed(0)}°`;
  const last = path[path.length - 1];
  if (!last || Math.hypot(x - last[0], y - last[1]) > 1) path.push([x, y]);
  if (path.length > 3000) path.shift();
}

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
let view = "tilt";
function setView(v) {
  if (v === "draw") { openDraw(); return; }                     // Draw = its own full-screen window
  view = v;
  $("tabTilt").classList.toggle("on", v === "tilt");
  $("tabPath").classList.toggle("on", v === "path");
}

// ---------------------------------------------------------------- map (front laser + odometry)
// Occupancy grid, MAP_CELL cm squares, log-odds: every telemetry line (5 Hz) casts the
// front laser ray from Rabot's pose. Cells along the ray get "free", the cell it hits
// gets "wall". -1 = nothing within ~1.2 m: free up to FREE_NONE cm (weaker, it can also
// mean "no reading"). The map lives in odometry coordinates, so a new Zero clears it.
const MAP_CELL = 5, LASER_FWD = 4, MAX_MM = 1200, FREE_NONE = 80;
const L_HIT = 1.4, L_FREE = 0.35, L_FREE_NONE = 0.15, L_MIN = -2.5, L_MAX = 3.5, L_WALL = 1.0;
const mapCells = new Map();      // "i,j" -> log-odds
let mapDirty = false;
function cellKey(x, y) { return Math.floor(x / MAP_CELL) + "," + Math.floor(y / MAP_CELL); }
const lowBlocks = new Set();     // cells marked by markBlocked: the laser sees OVER them, so free rays must not erase them
function bump(x, y, d) {
  const k = cellKey(x, y);
  if (d < 0 && lowBlocks.has(k)) return;
  const v = (mapCells.get(k) || 0) + d;
  mapCells.set(k, Math.max(L_MIN, Math.min(L_MAX, v)));
}
function mapUpdate(p, front) {    // p = corrected pose of that reading (filters are in mapRay)
  const a = p.hd * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const ox = p.x + c * LASER_FWD, oy = p.y + s * LASER_FWD;
  const hit = front > 0 && front <= MAX_MM, d = hit ? front / 10 : FREE_NONE;
  const hitKey = hit ? cellKey(ox + c * d, oy + s * d) : null;
  for (let r = 0; r < d - MAP_CELL / 2; r += MAP_CELL / 2) {
    const x = ox + c * r, y = oy + s * r;
    if (cellKey(x, y) !== hitKey) bump(x, y, -(hit ? L_FREE : L_FREE_NONE) / 2);   // 2 samples per cell
  }
  if (hit) bump(ox + c * d, oy + s * d, L_HIT);
  mapDirty = true;
}
// "go: blocked after .." (firmware 2026-12-10): the wheels hit something the laser can't
// see (low: a book, a LEGO plate). Put it on the map as a wall just in front of the
// wheels, Rabot's width, so drawn routes get the wall warning and later rays don't erase it.
const BLOCK_AHEAD = 9, BLOCK_HALF = 8;
function markBlocked() {
  if (!pose || lost) return;
  const a = pose.hd * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  for (let w = -BLOCK_HALF; w <= BLOCK_HALF; w += MAP_CELL / 2) {
    const x = pose.x + c * BLOCK_AHEAD - s * w, y = pose.y + s * BLOCK_AHEAD + c * w;
    const k = cellKey(x, y); mapCells.set(k, L_MAX); lowBlocks.add(k);
  }
  mapDirty = true; saveMap();
  log("blocked by something low the laser can't see — marked on the map");
}
function mapClear() { lost = false; mapCells.clear(); lowBlocks.clear(); rays.length = 0; mapDirty = true; setCorr({ dx: 0, dy: 0, dth: 0 }); saveMap(); }
function setCorr(c) {
  corr = c; localStorage.rabotCorr = JSON.stringify(c);
  if (rawPose) showPos(rawPose.x, rawPose.y, rawPose.hd);
}

// ---- step 2: keep Rabot on its map ("localisation")
// Laser rays are held back for a few seconds. Once there are enough hits, try small
// shifts/turns of Rabot's pose (+-20 cm, +-8 deg): the one that puts the most hits on
// walls ALREADY on the map wins, if it is clearly better than no change. That fixes the
// drift of the wheels/gyro. Then the held rays go into the map at the corrected pose.
// (Rays are held back so a scan isn't matched against itself.)
const rays = [];                 // { raw: {x,y,hd}, front, at }
const MATCH_HITS = 20, MATCH_MIN = 12, RAY_HOLD_MS = 8000, MIN_WALLS = 30;
const SEARCH_CM = 20, SEARCH_DEG = 8;
let lastMatch = null;            // { at, cm, deg }
function mapRay(front, tilt) {
  if (tilt === null || Math.abs(tilt) > 6) return;   // leaning = laser may see the floor
  if (front > 0 && front < 60) return;               // floor / own wheel
  if (findMe) { findMe.rays.push({ raw: { ...rawPose }, front }); return; }   // held for the global search
  if (lost) return;                                  // don't draw walls in the wrong place
  rays.push({ raw: { ...rawPose }, front, at: Date.now() });
  let walls = 0; for (const v of mapCells.values()) if (v > L_WALL && ++walls >= MIN_WALLS) break;
  if (walls < MIN_WALLS) { flushRays(); return; }    // nothing to match against yet: just map
  const hits = rays.filter((r) => r.front > 0 && r.front <= MAX_MM).length;
  if (hits >= MATCH_HITS || Date.now() - rays[0].at > RAY_HOLD_MS) { localise(); flushRays(); }
}
function flushRays() {
  for (const r of rays) mapUpdate(applyCorr(r.raw.x, r.raw.y, r.raw.hd), r.front);
  rays.length = 0;
}
function hitPoint(r) {            // world cm of the laser hit, with the current correction
  const p = applyCorr(r.raw.x, r.raw.y, r.raw.hd), a = p.hd * Math.PI / 180, d = LASER_FWD + r.front / 10;
  return [p.x + Math.cos(a) * d, p.y + Math.sin(a) * d];
}
function localise() {
  const pts = rays.filter((r) => r.front > 0 && r.front <= MAX_MM).map(hitPoint);
  if (pts.length < MATCH_MIN || !pose) return;
  // "near a wall" field: wall cell 1, next to one 0.6, two away 0.25
  const field = new Map();
  const put = (i, j, w) => { const k = i + "," + j; if ((field.get(k) || 0) < w) field.set(k, w); };
  mapCells.forEach((v, k) => {
    if (v <= L_WALL) return;
    const [i, j] = k.split(",").map(Number);
    for (let a = -2; a <= 2; a++) for (let b = -2; b <= 2; b++) {
      const m = Math.max(Math.abs(a), Math.abs(b)); put(i + a, j + b, m === 0 ? 1 : m === 1 ? 0.6 : 0.25);
    }
  });
  const cx0 = pose.x, cy0 = pose.y, n = pts.length;
  const score = (tx, ty, tth) => {
    const t = tth * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
    let sum = 0;
    for (const [x, y] of pts) {
      const ux = x - cx0, uy = y - cy0;
      sum += field.get(cellKey(c * ux - s * uy + cx0 + tx, s * ux + c * uy + cy0 + ty)) || 0;
    }
    return sum - 0.02 * n * (Math.hypot(tx, ty) / 5 + Math.abs(tth) / 5);   // prefer small changes
  };
  const base = score(0, 0, 0);
  let best = { s: base, tx: 0, ty: 0, tth: 0 };
  for (let tth = -SEARCH_DEG; tth <= SEARCH_DEG; tth += 2)
    for (let tx = -SEARCH_CM; tx <= SEARCH_CM; tx += 2.5)
      for (let ty = -SEARCH_CM; ty <= SEARCH_CM; ty += 2.5) {
        const v = score(tx, ty, tth); if (v > best.s) best = { s: v, tx, ty, tth };
      }
  const coarse = { ...best };                                   // refine around the winner
  for (let tth = coarse.tth - 1; tth <= coarse.tth + 1; tth += 0.5)
    for (let tx = coarse.tx - 2; tx <= coarse.tx + 2; tx += 1)
      for (let ty = coarse.ty - 2; ty <= coarse.ty + 2; ty += 1) {
        const v = score(tx, ty, tth); if (v > best.s) best = { s: v, tx, ty, tth };
      }
  // accept only a clear, confident match
  if (best.s < 0.45 * n || best.s - base < 0.2 * n || (!best.tx && !best.ty && !best.tth)) return;
  const t = best.tth * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
  const ux = corr.dx - cx0, uy = corr.dy - cy0;
  setCorr({ dx: c * ux - s * uy + cx0 + best.tx, dy: s * ux + c * uy + cy0 + best.ty, dth: corr.dth + best.tth });
  lastMatch = { at: Date.now(), cm: Math.hypot(best.tx, best.ty), deg: best.tth };
  log(`map: position fixed by ${lastMatch.cm.toFixed(0)} cm, ${best.tth.toFixed(1)}°`);
}
function saveMap() {
  if (!mapDirty) return; mapDirty = false;
  const cells = []; mapCells.forEach((v, k) => { if (Math.abs(v) > 0.2) cells.push(k + "," + v.toFixed(2)); });
  try { localStorage.rabotMap = cells.join(";"); } catch { /* full */ }
}
(function loadMap() {
  for (const t of (localStorage.rabotMap || "").split(";")) {
    const [i, j, v] = t.split(",").map(Number);
    if (!isNaN(v)) mapCells.set(i + "," + j, v);
  }
})();
setInterval(saveMap, 3000);
function isWall(x, y) { return (mapCells.get(cellKey(x, y)) || 0) > L_WALL; }
function mapBounds() {           // walls only (cm), or null
  let b = null;
  mapCells.forEach((v, k) => {
    if (v <= L_WALL) return;
    const [i, j] = k.split(",").map(Number), x = i * MAP_CELL, y = j * MAP_CELL;
    if (!b) b = { minX: x, maxX: x + MAP_CELL, minY: y, maxY: y + MAP_CELL };
    else { b.minX = Math.min(b.minX, x); b.maxX = Math.max(b.maxX, x + MAP_CELL); b.minY = Math.min(b.minY, y); b.maxY = Math.max(b.maxY, y + MAP_CELL); }
  });
  return b;
}
// draw the grid with any world->screen mapping; k = px per cm
function drawMap(g, toS, k) {
  const sz = MAP_CELL * k + 0.5;
  mapCells.forEach((v, key) => {
    if (Math.abs(v) < 0.3) return;
    const [i, j] = key.split(",").map(Number);
    // cell spans x i*5..i*5+5 (up), y j*5..j*5+5 (left): its top-left corner on screen = (x max, y max)
    const [px, py] = toS((i + 1) * MAP_CELL, (j + 1) * MAP_CELL);
    if (v > 0) g.fillStyle = `rgba(232,236,241,${Math.min(1, v / L_MAX + 0.15)})`;   // wall
    else g.fillStyle = `rgba(60,207,122,${Math.min(0.16, -v / 12)})`;                 // seen free
    g.fillRect(px, py, sz, sz);
  });
}
// does the planned route cross a wall on the map?
function crossesWall(pts) {
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], L = Math.hypot(bx - ax, by - ay);
    for (let r = 0; r <= L; r += 2) if (isWall(ax + (bx - ax) * r / L, ay + (by - ay) * r / L)) return true;
  }
  return false;
}
// ---- "Find me": global relocalisation (after a fall, or carried somewhere)
// Spin once (!turn 360) holding every laser ray, then try EVERY free spot of the map
// (10 cm) x every direction (4 deg): the pose where the most hits land on known walls
// wins, if it's clearly better than the best pose somewhere else (no look-alike spot).
let findMe = null;               // { rays: [] } while the scan runs
// lost = after a fall or a failed Find me: the pose can't be trusted, so the map is NOT
// updated (a failed Find me used to add its scan at the wrong spot = map ruined, 2026-12-09)
let lost = false;
function setLost(v, why) { if (lost === v) return; lost = v; if (v) log(`${why}: map paused until a spin finds Rabot on it — press 📍 Where am I? or 🏃 Come here`); drawInfo(); }
function startFindMe() {
  if (!connected) { log("connect first"); return; }
  if (follow || findMe) return;
  let walls = 0; for (const v of mapCells.values()) if (v > L_WALL) walls++;
  if (walls < MIN_WALLS) { log("map too empty to search: scan a few spots first"); return; }
  flushRays();
  findMe = { rays: [] };
  sendCmd("turn 360"); log("finding myself: one slow turn…");
  drawInfo();
}
function finishFindMe(ok) {
  const f = findMe; findMe = null;
  if (!f) return;
  if (f.after) {                 // look-around spin of Come here
    const found = ok && globalLocalise(f.rays, f.near);
    if (found) { setLost(false); rays.push(...f.rays.map((r) => ({ ...r, at: Date.now() }))); flushRays(); }
    else if (!f.near) {          // was lost and still is: driving on a wrong pose = wrong place
      log("couldn't find myself on the map — move me near some walls and try again");
      drawInfo(); endFollow("not synced ✗"); return;
    }
    else log("look-around: no sure match, keeping the wheel position");   // its rays are dropped (could be misplaced)
    drawInfo();
    if (ok) setTimeout(f.after, 300);
    return;
  }
  const found = ok && globalLocalise(f.rays);
  if (found) {                   // only a good match may add this scan to the map
    setLost(false);
    rays.push(...f.rays.map((r) => ({ ...r, at: Date.now() })));
    flushRays();
  } else setLost(true, "Find me didn't find a sure match");
  drawInfo();
}
// near = { cm, deg }: only search around where Rabot thinks it is (look-around spins
// of Come here) - faster, and it can't jump to a look-alike on the far side of the room.
function globalLocalise(rs, near) {
  const hitsR = rs.filter((r) => r.front > 0 && r.front <= MAX_MM);
  if (hitsR.length < 15 || !rawPose) { log(`find me: only ${hitsR.length} wall readings, not enough (more walls within 1.2 m?)`); return false; }
  // hits in Rabot's own frame at the END of the scan (it turned on the spot)
  const e = rawPose, eh = e.hd * Math.PI / 180, ce = Math.cos(-eh), se = Math.sin(-eh);
  const local = hitsR.map((r) => {
    const a = r.raw.hd * Math.PI / 180, d = LASER_FWD + r.front / 10;
    const wx = r.raw.x + Math.cos(a) * d - e.x, wy = r.raw.y + Math.sin(a) * d - e.y;
    return [ce * wx - se * wy, se * wx + ce * wy];
  });
  // field on a flat grid over the walls (+1.3 m)
  const b = mapBounds(); if (!b) return false;
  const C = MAP_CELL, x0 = Math.floor((b.minX - 130) / C), y0 = Math.floor((b.minY - 130) / C);
  const W = Math.ceil((b.maxX + 130) / C) - x0, H = Math.ceil((b.maxY + 130) / C) - y0;
  const field = new Float32Array(W * H);
  mapCells.forEach((v, k) => {
    if (v <= L_WALL) return;
    const [i, j] = k.split(",").map(Number);
    for (let a = -2; a <= 2; a++) for (let c = -2; c <= 2; c++) {
      const ii = i + a - x0, jj = j + c - y0; if (ii < 0 || jj < 0 || ii >= W || jj >= H) continue;
      const m = Math.max(Math.abs(a), Math.abs(c)), w = m === 0 ? 1 : m === 1 ? 0.6 : 0.25;
      if (field[ii * H + jj] < w) field[ii * H + jj] = w;
    }
  });
  const scoreAt = (X, Y, th) => {
    const c = Math.cos(th), s = Math.sin(th); let sum = 0;
    for (const [lx, ly] of local) {
      const ii = Math.floor((X + c * lx - s * ly) / C) - x0, jj = Math.floor((Y + s * lx + c * ly) / C) - y0;
      if (ii >= 0 && jj >= 0 && ii < W && jj < H) sum += field[ii * H + jj];
    }
    return sum;
  };
  // candidates: cells the laser has seen as FREE floor, every 10 cm
  const cands = [];
  const here = applyCorr(e.x, e.y, e.hd);
  if (near) {                    // every 5 cm around the current pose (also not-yet-seen floor)
    for (let dx = -near.cm; dx <= near.cm; dx += C) for (let dy = -near.cm; dy <= near.cm; dy += C)
      if (Math.hypot(dx, dy) <= near.cm && !isWall(here.x + dx, here.y + dy)) cands.push([here.x + dx, here.y + dy]);
  } else mapCells.forEach((v, k) => {
    if (v > -0.3) return;
    const [i, j] = k.split(",").map(Number);
    if ((i & 1) || (j & 1)) return;
    cands.push([(i + 0.5) * C, (j + 0.5) * C]);
  });
  const degs = [];
  if (near) for (let d = -near.deg; d <= near.deg; d += 2) degs.push(here.hd + d);
  else for (let d = 0; d < 360; d += 4) degs.push(d);
  const t0 = performance.now(), res = [];
  for (const [X, Y] of cands)
    for (const deg of degs) {
      const v = scoreAt(X, Y, deg * Math.PI / 180);
      if (v > 0.35 * local.length) res.push([v, X, Y, deg]);
    }
  res.sort((p, q) => q[0] - p[0]);
  if (!res.length) { log(`find me: this spot doesn't match the map (${local.length} hits)`); return false; }
  const [bs, bx, by, bd] = res[0];
  // best look-alike elsewhere (> 60 cm or > 30 deg away)
  const other = res.find(([, x, y, d]) => Math.hypot(x - bx, y - by) > 60 || Math.abs(((d - bd + 540) % 360) - 180) > 30);
  const now = applyCorr(e.x, e.y, e.hd), cur = scoreAt(now.x, now.y, now.hd * Math.PI / 180);
  const ms = (performance.now() - t0).toFixed(0);
  const pct = (v) => (100 * v / local.length).toFixed(0) + "%";
  const info = `best ${pct(bs)}, next ${other ? pct(other[0]) : "—"}, here ${pct(cur)}, ${local.length} hits`;
  if (bs < 0.5 * local.length) { log(`find me: no good match (${info})`); return false; }
  if (other && bs < 1.12 * other[0]) { log(`find me: two places look alike (${info})`); return false; }
  if (bs < cur * 1.05) { log(`find me: I was already in the right place ✓ (${info})`); return true; }
  // corr so that applyCorr(raw end pose) = (bx, by, bd)
  const dth = bd - e.hd, t = dth * Math.PI / 180;
  setCorr({ dx: bx - (Math.cos(t) * e.x - Math.sin(t) * e.y), dy: by - (Math.sin(t) * e.x + Math.cos(t) * e.y), dth });
  log(`find me: found! moved ${Math.hypot(bx - now.x, by - now.y).toFixed(0)} cm, turned ${(((bd - now.hd) % 360 + 540) % 360 - 180).toFixed(0)}° (${info}, ${ms} ms)`);
  // fine-tune with the local matcher
  rays.length = 0; rays.push(...rs.map((r) => ({ ...r, at: Date.now() }))); localise(); rays.length = 0;
  return true;
}
$("findBtn").onclick = startFindMe;

// ---- "🏃 Come here" (2026-12-10): tap your spot on the map -> Rabot spins once to find
// itself (local search +-1 m, or the whole map if lost), plans a route around the walls
// on the map, and drives it, stopping for another look-around every LOOK_EVERY cm.
const LOOK_EVERY = 150, COME_STOP = 30, LOOK_NEAR = { cm: 100, deg: 25 };
let comeTap = false, comeTarget = null;
function lookAround(after) {
  let walls = 0; for (const v of mapCells.values()) if (v > L_WALL) walls++;
  if (walls < MIN_WALLS) { after(); return; }               // nothing to match yet: just go
  flushRays();
  findMe = { rays: [], after, near: lost ? null : LOOK_NEAR };
  sendCmd("turn 360"); log(lost ? "lost: one slow turn to find myself on the whole map…" : "looking around to check my position…");
  drawInfo();
}
$("comeBtn").onclick = () => {
  if (follow || findMe) return;
  if (!connected) { log("connect first"); return; }
  if (!pose) { log("no position yet — is Rabot balancing with telemetry on?"); return; }
  comeTap = !comeTap; drawInfo();
};
function comeTo(target) {
  comeTap = false; comeTarget = target;
  drawn = []; waypoints = [];
  follow = { i: 0, come: true, since: 0 };                    // blocks drawing/buttons while it runs
  path.length = 0;
  log(`coming to you (${(Math.hypot(target[0] - pose.x, target[1] - pose.y) / 100).toFixed(1)} m away)`);
  lookAround(comePlan);
}
function comePlan() {
  if (!follow || !follow.come) return;
  const route = planRoute([pose.x, pose.y], comeTarget);
  if (!route) { endFollow("no way there on the map ✗"); return; }
  // stop COME_STOP cm before you (don't drive into your feet)
  const [ax, ay] = route.length > 1 ? route[route.length - 2] : [pose.x, pose.y], [bx, by] = route[route.length - 1];
  const L = Math.hypot(bx - ax, by - ay);
  if (L > COME_STOP + 5) route[route.length - 1] = [bx - (bx - ax) * COME_STOP / L, by - (by - ay) * COME_STOP / L];
  else route.pop();
  if (!route.length) { endFollow("already here ✓"); return; }
  waypoints = route; follow.i = 0; follow.since = 0;
  log(`route: ${route.length} point${route.length > 1 ? "s" : ""}, ${(driveLen() / 100).toFixed(1)} m`);
  followLeg();
}
// A* on the map grid (5 cm), walls grown by PLAN_GROW so Rabot (~15 cm wide) fits.
// Unknown floor counts as free. Then shortcut: keep only the corners that are needed.
const PLAN_GROW = 3;             // cells (15 cm)
function planRoute(from, to) {
  const C = MAP_CELL, b = mapBounds() || { minX: from[0], maxX: from[0], minY: from[1], maxY: from[1] };
  const minX = Math.min(b.minX, from[0], to[0]) - 60, minY = Math.min(b.minY, from[1], to[1]) - 60;
  const maxX = Math.max(b.maxX, from[0], to[0]) + 60, maxY = Math.max(b.maxY, from[1], to[1]) + 60;
  const i0 = Math.floor(minX / C), j0 = Math.floor(minY / C);
  const W = Math.ceil(maxX / C) - i0, H = Math.ceil(maxY / C) - j0;
  if (W * H > 400000) { log("map too big to plan on"); return null; }
  const block = new Uint8Array(W * H);
  mapCells.forEach((v, k) => {
    if (v <= L_WALL) return;
    const [i, j] = k.split(",").map(Number);
    for (let a = -PLAN_GROW; a <= PLAN_GROW; a++) for (let c = -PLAN_GROW; c <= PLAN_GROW; c++) {
      if (a * a + c * c > PLAN_GROW * PLAN_GROW + 1) continue;
      const ii = i + a - i0, jj = j + c - j0;
      if (ii >= 0 && jj >= 0 && ii < W && jj < H) block[ii * H + jj] = 1;
    }
  });
  const cell = ([x, y]) => [Math.floor(x / C) - i0, Math.floor(y / C) - j0];
  const [si, sj] = cell(from), [gi, gj] = cell(to);
  // start/goal squeezed next to a wall: free a small circle around them
  for (const [ci, cj] of [[si, sj], [gi, gj]])
    for (let a = -PLAN_GROW; a <= PLAN_GROW; a++) for (let c = -PLAN_GROW; c <= PLAN_GROW; c++) {
      const ii = ci + a, jj = cj + c;
      if (ii >= 0 && jj >= 0 && ii < W && jj < H && !isWall((ii + i0 + 0.5) * C, (jj + j0 + 0.5) * C)) block[ii * H + jj] = 0;
    }
  const N = W * H, g = new Float32Array(N).fill(Infinity), came = new Int32Array(N).fill(-1), closed = new Uint8Array(N);
  const h = (i, j) => Math.hypot(i - gi, j - gj);
  const open = [];               // binary heap of [f, idx]
  const push = (f, x) => { open.push([f, x]); let n = open.length - 1; while (n) { const p = (n - 1) >> 1; if (open[p][0] <= open[n][0]) break; [open[p], open[n]] = [open[n], open[p]]; n = p; } };
  const pop = () => { const top = open[0], last = open.pop(); if (open.length) { open[0] = last; let n = 0; for (;;) { const l = 2 * n + 1, r = l + 1; let m = n; if (l < open.length && open[l][0] < open[m][0]) m = l; if (r < open.length && open[r][0] < open[m][0]) m = r; if (m === n) break; [open[m], open[n]] = [open[n], open[m]]; n = m; } } return top; };
  const s0 = si * H + sj, goal = gi * H + gj;
  g[s0] = 0; push(h(si, sj), s0);
  while (open.length) {
    const [, x] = pop(); if (closed[x]) continue; closed[x] = 1;
    if (x === goal) break;
    const i = Math.floor(x / H), j = x % H;
    for (let a = -1; a <= 1; a++) for (let c = -1; c <= 1; c++) {
      if (!a && !c) continue;
      const ii = i + a, jj = j + c; if (ii < 0 || jj < 0 || ii >= W || jj >= H) continue;
      const y = ii * H + jj; if (block[y] || closed[y]) continue;
      const ng = g[x] + (a && c ? 1.4142 : 1);
      if (ng < g[y]) { g[y] = ng; came[y] = x; push(ng + h(ii, jj), y); }
    }
  }
  if (!closed[goal]) return null;
  const cells = []; for (let x = goal; x !== -1; x = came[x]) cells.push(x);
  cells.reverse();
  const pts = cells.map((x) => [(Math.floor(x / H) + i0 + 0.5) * C, (x % H + j0 + 0.5) * C]);
  pts[0] = [...from]; pts[pts.length - 1] = [...to];
  const free = (p, q) => {       // straight line p -> q stays off grown walls?
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
    for (let r = 0; r <= L; r += 2) {
      const [ii, jj] = cell([p[0] + (q[0] - p[0]) * r / L, p[1] + (q[1] - p[1]) * r / L]);
      if (ii >= 0 && jj >= 0 && ii < W && jj < H && block[ii * H + jj]) return false;
    }
    return true;
  };
  const out = []; let k = 0;
  while (k < pts.length - 1) {
    let m = pts.length - 1; while (m > k + 1 && !free(pts[k], pts[m])) m--;
    out.push(pts[m]); k = m;
  }
  return out;
}
$("scanBtn").onclick = () => {
  if (!connected) { log("connect first"); return; }
  if (follow) return;
  sendCmd("turn 360"); log("scanning: one slow turn on the spot");
};
$("mapClear").onclick = () => { if (!mapCells.size) return; if ($("mapClear").textContent !== "Sure?") { $("mapClear").textContent = "Sure?"; setTimeout(() => $("mapClear").textContent = "✕ Map", 3000); return; } mapClear(); $("mapClear").textContent = "✕ Map"; log("map cleared"); };

// ---------------------------------------------------------------- draw a path, Rabot drives it
// Draw window: full screen, its own canvas. drawSpan = cm across the short side
// (zoom: wheel / pinch / + -), drawCenter = world point in the middle (pan: right-drag /
// two fingers). Same axes as Path: forward (+x) up, left (+y) left.
const dcv = $("drawCv"), dcx = dcv.getContext("2d");
const SPAN_MIN = 40, SPAN_MAX = 3000;
let drawSpan = 300, drawOpen = false;
let drawn = [];                  // raw finger/mouse points, world cm [x, y]
let waypoints = [];              // simplified
let drawCenter = { x: 0, y: 0 };
let follow = null;               // { i } while driving
function drawK(w, h) { return Math.min(w, h) / drawSpan; }
function toScreen(x, y, w, h) { const k = drawK(w, h); return [w / 2 - (y - drawCenter.y) * k, h / 2 - (x - drawCenter.x) * k]; }
function toWorld(px, py, w, h) { const k = drawK(w, h); return [drawCenter.x - (py - h / 2) / k, drawCenter.y - (px - w / 2) / k]; }

// Ramer–Douglas–Peucker, then no legs shorter than MIN_LEG
const SIMPLIFY_CM = 4, MIN_LEG = 10, MAX_WP = 40;
function simplify(pts) {
  if (pts.length < 3) return pts.slice();
  const [a, b] = [pts[0], pts[pts.length - 1]];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  let far = 0, idx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / L;
    if (d > far) { far = d; idx = i; }
  }
  if (far < SIMPLIFY_CM) return [a, b];
  return simplify(pts.slice(0, idx + 1)).slice(0, -1).concat(simplify(pts.slice(idx)));
}
function makeWaypoints() {
  const s = simplify(drawn), out = [];
  for (const p of s) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= MIN_LEG) out.push(p);
  }
  const end = drawn[drawn.length - 1];                       // always finish where the line ends
  if (end && out.length && out[out.length - 1] !== end &&
      Math.hypot(end[0] - out[out.length - 1][0], end[1] - out[out.length - 1][1]) >= 3) out.push(end);
  waypoints = out.slice(0, MAX_WP);
}
function pathLen(pts) { let L = 0; for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return L; }
// how far Rabot would really drive (from where it is now)
function driveLen() {
  if (!waypoints.length) return 0;
  return (pose ? Math.hypot(waypoints[0][0] - pose.x, waypoints[0][1] - pose.y) : 0) + pathLen(waypoints);
}
const MIN_DRIVE = 15;            // cm: anything smaller does nothing (legs < 8-10 cm are skipped)
let drawMsg = "", drawMsgUntil = 0;
function drawInfo() {
  const el = $("drawText");
  const small = waypoints.length > 0 && driveLen() < MIN_DRIVE;
  if (Date.now() < drawMsgUntil) el.textContent = drawMsg;     // last log line, so it isn't hidden
  else if (follow) el.textContent = follow.mode === "leg" || !follow.mode
    ? `driving point ${follow.i + 1} / ${waypoints.length}`
    : `going around an obstacle (point ${follow.i + 1} / ${waypoints.length})`;
  else if (small) el.textContent = `too small to drive (${driveLen().toFixed(0)} cm) — zoom out, draw bigger`;
  else if (waypoints.length) el.textContent = `${waypoints.length} point${waypoints.length > 1 ? "s" : ""}, ${(driveLen() / 100).toFixed(1)} m` +
    (crossesWall(pose ? [[pose.x, pose.y], ...waypoints] : waypoints) ? " · ⚠ crosses a wall on the map" : "");
  else el.textContent = "draw a line from Rabot with your finger";
  $("drawGo").disabled = !waypoints.length || small || !!follow;
  $("drawGo").textContent = follow ? "driving…" : "▶ Drive it";
  $("drawStop").classList.toggle("hidden", !follow);
  $("drawClear").classList.toggle("hidden", !!follow);
  $("scanBtn").disabled = !!follow || !!findMe;
  $("findBtn").disabled = !!follow || !!findMe;
  if (findMe && Date.now() >= drawMsgUntil) $("drawText").textContent = "finding myself…";
  else if (lost && !follow && Date.now() >= drawMsgUntil) $("drawText").textContent = "⚠ not synced to the map — press 📍 Where am I? or 🏃 Come here";
  $("findBtn").classList.toggle("go", lost);
  $("comeBtn").disabled = !!follow || !!findMe;
  $("comeBtn").textContent = comeTap ? "✕ Cancel" : "🏃 Come here";
  if (comeTap) $("drawText").textContent = "tap where YOU are on the map";
  else if (follow && follow.come && !findMe && Date.now() >= drawMsgUntil) $("drawText").textContent = "coming to you…";
  if ($("pathSave")) $("pathSave").disabled = !waypoints.length || !!follow;
}

let drawing = false, prevDrawn = null, prevWp = null;
const ptrs = new Map();          // active pointers: id -> [px, py] (canvas pixels)
let gesture = null;              // two-finger pinch / mouse pan
const evPos = (e) => { const r = dcv.getBoundingClientRect(); return [(e.clientX - r.left) * devicePixelRatio, (e.clientY - r.top) * devicePixelRatio]; };
function openDraw() {
  if (!drawn.length && !follow) drawCenter = pose ? { x: pose.x, y: pose.y } : { x: 0, y: 0 };
  const wasOpen = drawOpen;
  drawOpen = true; $("drawWin").classList.remove("hidden"); $("tabDraw").classList.add("on");
  drawInfo(); if (!wasOpen) requestAnimationFrame(renderDraw);
}
function closeDraw() { drawOpen = false; $("drawWin").classList.add("hidden"); $("tabDraw").classList.remove("on"); }
// zoom by factor f keeping the world point under screen point (px, py) still
function zoomAt(f, px, py) {
  const w = dcv.width, h = dcv.height, before = toWorld(px, py, w, h);
  drawSpan = Math.max(SPAN_MIN, Math.min(SPAN_MAX, drawSpan * f));
  const after = toWorld(px, py, w, h);
  drawCenter = { x: drawCenter.x + before[0] - after[0], y: drawCenter.y + before[1] - after[1] };
}
function panBy(dx, dy) {           // screen pixels
  const k = drawK(dcv.width, dcv.height);
  drawCenter = { x: drawCenter.x + dy / k, y: drawCenter.y + dx / k };
}
function twoFinger() {
  const [a, b] = [...ptrs.values()];
  return { mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1 };
}
dcv.addEventListener("contextmenu", (e) => e.preventDefault());
dcv.addEventListener("pointerdown", (e) => {
  e.preventDefault(); dcv.setPointerCapture(e.pointerId);
  const p = evPos(e);
  ptrs.set(e.pointerId, p);
  if (e.pointerType === "mouse" && e.button !== 0) { gesture = { pan: true, last: p }; return; }
  if (ptrs.size === 2) {                                        // 2nd finger: it was a pinch, not a line
    if (drawing) { drawing = false; drawn = prevDrawn; waypoints = prevWp; drawInfo(); }
    gesture = twoFinger(); return;
  }
  if (ptrs.size > 2 || follow) return;
  if (comeTap) { comeTo(toWorld(...p, dcv.width, dcv.height)); return; }   // Come here: this tap = where you are
  drawing = true; prevDrawn = drawn; prevWp = waypoints;
  drawn = [toWorld(...p, dcv.width, dcv.height)];
  waypoints = [];
});
dcv.addEventListener("pointermove", (e) => {
  if (!ptrs.has(e.pointerId)) return;
  const p = evPos(e);
  ptrs.set(e.pointerId, p);
  if (gesture && gesture.pan) { panBy(p[0] - gesture.last[0], p[1] - gesture.last[1]); gesture.last = p; return; }
  if (gesture && ptrs.size === 2) {
    const g = twoFinger();
    panBy(g.mid[0] - gesture.mid[0], g.mid[1] - gesture.mid[1]);
    zoomAt(gesture.d / g.d, ...g.mid);
    gesture = g; return;
  }
  if (!drawing) return;
  const q = toWorld(...p, dcv.width, dcv.height), last = drawn[drawn.length - 1];
  if (Math.hypot(q[0] - last[0], q[1] - last[1]) > 0.5) drawn.push(q);
});
const endPtr = (e) => {
  ptrs.delete(e.pointerId);
  if (gesture && (gesture.pan || ptrs.size < 2)) gesture = null;
  if (!drawing) return;
  drawing = false; makeWaypoints(); drawInfo();
};
dcv.addEventListener("pointerup", endPtr);
dcv.addEventListener("pointercancel", endPtr);
dcv.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(Math.exp(e.deltaY * 0.0015), ...evPos(e)); }, { passive: false });
$("drawIn").onclick = () => zoomAt(1 / 1.4, dcv.width / 2, dcv.height / 2);
$("drawOut").onclick = () => zoomAt(1.4, dcv.width / 2, dcv.height / 2);
$("drawCenterBtn").onclick = () => { if (pose) drawCenter = { x: pose.x, y: pose.y }; };
$("drawClose").onclick = closeDraw;
window.addEventListener("keydown", (e) => { if (e.key === "Escape" && drawOpen) closeDraw(); });

// Driving it: one leg at a time from the robot's REAL pose (moves done / telemetry),
// so turn and distance errors don't add up.
function startFollow() {
  if (!connected) { log("connect first"); return; }
  if (!pose) { log("no position yet — is Rabot balancing with telemetry on?"); return; }
  if (!waypoints.length) return;
  // you never start drawing exactly ON the robot: a first point a few cm beside or
  // behind it made Rabot turn to it, creep there and turn again ("looking around").
  // A line that starts within START_NEAR cm counts as starting at the robot.
  const START_NEAR = 30;
  let first = 0;
  while (first < waypoints.length - 1 &&
         Math.hypot(waypoints[first][0] - pose.x, waypoints[first][1] - pose.y) < START_NEAR) first++;
  follow = { i: first };
  path.length = 0;                                            // fresh track in blue
  log(`driving the drawn path: ${waypoints.length} points`);
  followLeg();
}
// One leg = turn toward the next point + go. mode: "leg" (on the path), "look"
// (turned to check a way around), "side" (driving the side step of a detour).
function followLeg() {
  if (!follow) return;
  follow.mode = "leg";
  while (follow.i < waypoints.length) {
    const [tx, ty] = waypoints[follow.i];
    const dx = tx - pose.x, dy = ty - pose.y, d = Math.hypot(dx, dy);
    if (d < 8) { follow.i++; follow.detours = 0; continue; }   // already there (too short to bother)
    const bearing = Math.atan2(dy, dx) * 180 / Math.PI;       // + = left of forward
    let turn = bearing - pose.hd;
    turn = ((turn % 360) + 540) % 360 - 180;                  // shortest way, -180..180
    let go = d;
    if (follow.come) {           // Come here: look around every LOOK_EVERY cm
      if (follow.since >= LOOK_EVERY && d > 20) { follow.since = 0; follow.mode = "lookaround"; lookAround(followLeg); return; }
      go = Math.min(d, LOOK_EVERY - follow.since + 10);
      follow.partial = go < d - 5;
      follow.since += go;
    }
    if (Math.abs(turn) >= 4) sendCmd("turn " + turn.toFixed(0));
    sendCmd("go " + go.toFixed(0));
    drawInfo();
    return;                                                   // wait for "moves done"
  }
  endFollow(follow.come ? "here I am ✓" : "done ✓");
}

// ---- going around obstacles (app side, no firmware change) ----
// While a "go" runs, the front laser closer than BLOCK_MM (and closer than the point
// we're driving to) for 3 telemetry lines in a row = blocked: stop, then look
// 45/90 deg to the side that worked last time, then the other side; the first
// direction with CLEAR_MM free gets a SIDE_CM step, then re-aim at the same point.
// After the side step it turns back parallel and drives PASS_CM past the obstacle
// (re-aiming straight from the side step cut the corner: Rabot is ~15 cm wide).
const BLOCK_MM = 350, CLEAR_MM = 600, SIDE_CM = 35, PASS_CM = 40, MAX_DETOURS = 6;
let lastFront = -1;
function onFront(mm) {
  lastFront = mm;
  if (!follow || !follow.going || follow.blocked || !["leg", "side", "pass"].includes(follow.mode)) return;
  let rem = follow.mode === "pass" ? PASS_CM : SIDE_CM;
  if (follow.mode === "leg" && pose) { const [tx, ty] = waypoints[follow.i]; rem = Math.hypot(tx - pose.x, ty - pose.y); }
  const near = mm > 0 && mm < BLOCK_MM && mm / 10 < rem + 10;
  follow.near = near ? (follow.near || 0) + 1 : 0;
  if (follow.near >= 3) {
    follow.blocked = true; follow.going = false; follow.near = 0;
    log(`obstacle at ${(mm / 10).toFixed(0)} cm — looking for a way around`);
    sendCmd("stop");                                          // answer: "moves stopped: asked"
  }
}
function followDone() {
  if (!follow) return;
  follow.going = false;
  if (follow.mode === "backoff") setTimeout(startDetour, 300);
  else if (follow.mode === "look") setTimeout(checkLook, 700);   // let a few fresh laser readings in
  else if (follow.mode === "side") {                        // turn back parallel to the old direction...
    follow.mode = "passturn"; sendCmd("turn " + (-follow.look)); follow.look = 0;
  }
  else if (follow.mode === "passturn") setTimeout(checkPass, 700);
  else if (follow.mode === "pass") setTimeout(followLeg, 300);
  else if (follow.partial) { follow.partial = false; setTimeout(followLeg, 300); }   // Come here: part of a leg, look-around next
  else {
    // last point: make sure Rabot really got there (a short turn = off by a few cm per metre)
    const last = follow.i === waypoints.length - 1, [tx, ty] = waypoints[follow.i];
    if (last && pose && Math.hypot(tx - pose.x, ty - pose.y) > END_TOL && (follow.endFix || 0) < 2) {
      follow.endFix = (follow.endFix || 0) + 1;
      log(`end point ${Math.hypot(tx - pose.x, ty - pose.y).toFixed(0)} cm off — correcting`);
      setTimeout(followLeg, 500); return;
    }
    follow.i++; follow.detours = 0; follow.retries = 0; setTimeout(followLeg, 300);
  }
}
const END_TOL = 10, MAX_RETRIES = 3;
function followStopped(why) {
  if (!follow) return;
  follow.going = false;
  if (follow.blocked) { follow.blocked = false; setTimeout(startDetour, 300); }
  else if (/blocked/.test(why) && follow.mode !== "backoff") {
    // wheels hit something low (no laser warning): back off, then the normal detour
    follow.mode = "backoff"; sendCmd("go -12");
  }
  else if (/can't turn/.test(why) && (follow.retries || 0) < MAX_RETRIES) {
    // a turn got stuck (crumbs, rug edge): used to end the whole path right there.
    // Re-plan the same leg from where Rabot really is now.
    follow.retries = (follow.retries || 0) + 1;
    log(`turn got stuck — trying again (${follow.retries}/${MAX_RETRIES})`);
    setTimeout(follow.mode === "leg" ? followLeg : () => endFollow(why), 1000);
  }
  else endFollow(why);
}
function startDetour() {
  if (!follow) return;
  follow.detours = (follow.detours || 0) + 1;
  if (follow.detours > MAX_DETOURS) { endFollow("blocked, couldn't get around ✗"); return; }
  const s = follow.side || 1;                                 // + = left first
  follow.cands = [45 * s, -45 * s, 90 * s, -90 * s];
  follow.look = 0;
  tryCandidate();
}
function checkPass() {
  if (!follow || follow.mode !== "passturn") return;
  if (lastFront < 0 || lastFront >= CLEAR_MM) {
    const [tx, ty] = waypoints[follow.i];
    const d = Math.min(PASS_CM, Math.hypot(tx - pose.x, ty - pose.y));
    follow.mode = "pass"; sendCmd("go " + d.toFixed(0));
  } else startDetour();                                       // still in the way: step further aside
}
function tryCandidate() {
  if (!follow) return;
  if (!follow.cands.length) { endFollow("blocked on all sides ✗"); return; }
  const a = follow.cands.shift();
  follow.mode = "look"; follow.lookSide = Math.sign(a);
  sendCmd("turn " + (a - follow.look));
  follow.look = a;
  drawInfo();
}
function checkLook() {
  if (!follow || follow.mode !== "look") return;
  if (lastFront < 0 || lastFront >= CLEAR_MM) {
    follow.side = follow.lookSide;
    follow.mode = "side";
    log(`way around: ${follow.look > 0 ? "left" : "right"} ${Math.abs(follow.look)}°`);
    sendCmd("go " + SIDE_CM);
    drawInfo();
  } else tryCandidate();
}
function endFollow(why) {
  if (!follow) return;
  if (follow.come) { comeTarget = null; waypoints = []; }
  follow = null;
  log("drawn path: " + why);
  drawInfo();
}
$("drawGo").onclick = startFollow;

// ---------------------------------------------------------------- saved paths (localStorage)
// Stored RELATIVE to Rabot's pose when saved (a = forward cm, b = left cm), so loading
// puts the same shape in front of Rabot wherever it is now.
function loadSaved() { try { return JSON.parse(localStorage.rabotPaths || "[]"); } catch { return []; } }
function storeSaved(list) { localStorage.rabotPaths = JSON.stringify(list); }
const refPose = () => pose || { x: 0, y: 0, hd: 0 };
function toRobot([x, y], r) {
  const t = r.hd * Math.PI / 180, dx = x - r.x, dy = y - r.y;
  return [+(dx * Math.cos(t) + dy * Math.sin(t)).toFixed(1), +(-dx * Math.sin(t) + dy * Math.cos(t)).toFixed(1)];
}
function fromRobot([a, b], r) {
  const t = r.hd * Math.PI / 180;
  return [r.x + a * Math.cos(t) - b * Math.sin(t), r.y + a * Math.sin(t) + b * Math.cos(t)];
}
function renderSaved() {
  const list = loadSaved(), box = $("pathsList");
  $("pathSave").disabled = !waypoints.length || !!follow;
  const nSaved = list.length + loadMaps().length;
  $("pathsBtn").textContent = `★ Saved${nSaved ? " (" + nSaved + ")" : ""}`;
  box.innerHTML = list.length ? "" : '<p class="hint">nothing saved yet</p>';
  list.forEach((p, i) => {
    const row = document.createElement("div"); row.className = "pitem";
    const name = document.createElement("div"); name.className = "pname"; name.textContent = p.name;
    const sub = document.createElement("small");
    sub.textContent = `${(p.len / 100).toFixed(1)} m · ${new Date(p.at).toLocaleDateString()}`; name.appendChild(sub);
    const load = document.createElement("button"); load.textContent = "Load";
    load.onclick = () => {
      if (follow) return;
      const r = refPose();
      drawn = p.pts.map((q) => fromRobot(q, r));
      makeWaypoints(); drawInfo();
      const xs = drawn.map((q) => q[0]), ys = drawn.map((q) => q[1]);           // fit it on screen
      drawCenter = { x: (Math.min(...xs, r.x) + Math.max(...xs, r.x)) / 2, y: (Math.min(...ys, r.y) + Math.max(...ys, r.y)) / 2 };
      const ext = Math.max(Math.max(...xs, r.x) - Math.min(...xs, r.x), Math.max(...ys, r.y) - Math.min(...ys, r.y));
      drawSpan = Math.max(SPAN_MIN, Math.min(SPAN_MAX, ext * 1.3 + 40));
      $("pathsPanel").classList.add("hidden");
      log(`loaded path "${p.name}"`);
    };
    const del = document.createElement("button"); del.className = "del"; del.textContent = "🗑";
    del.title = "delete";
    del.onclick = () => {                                       // two taps: 🗑 then "Delete?"
      if (!del.classList.contains("sure")) {
        del.classList.add("sure"); del.textContent = "Delete?";
        setTimeout(() => { if (del.isConnected) { del.classList.remove("sure"); del.textContent = "🗑"; } }, 3000);
        return;
      }
      const l = loadSaved(); l.splice(i, 1); storeSaved(l); renderSaved();
    };
    row.append(name, load, del); box.appendChild(row);
  });
}
// ---- saved maps: the grid as-is (odometry coordinates from the Zero spot)
function loadMaps() { try { return JSON.parse(localStorage.rabotMaps || "[]"); } catch { return []; } }
function storeMaps(l) { try { localStorage.rabotMaps = JSON.stringify(l); return true; } catch { log("no room to save the map"); return false; } }
function mapString() { const c = []; mapCells.forEach((v, k) => { if (Math.abs(v) > 0.2) c.push(k + "," + v.toFixed(2)); }); return c.join(";"); }
function wallCount(str) { return str ? str.split(";").filter((t) => +t.split(",")[2] > L_WALL).length : 0; }
function renderMaps() {
  const list = loadMaps(), box = $("mapsList");
  $("mapSave").disabled = !mapCells.size;
  box.innerHTML = list.length ? "" : '<p class="hint">no maps saved yet</p>';
  list.forEach((m, i) => {
    const row = document.createElement("div"); row.className = "pitem";
    const name = document.createElement("div"); name.className = "pname"; name.textContent = m.name;
    const sub = document.createElement("small");
    sub.textContent = `${wallCount(m.cells)} wall spots · ${new Date(m.at).toLocaleDateString()}`; name.appendChild(sub);
    const load = document.createElement("button"); load.textContent = "Load";
    load.onclick = () => {
      mapCells.clear(); lowBlocks.clear(); rays.length = 0; setCorr({ dx: 0, dy: 0, dth: 0 });
      lost = false; setLost(true, "map loaded");               // any start spot: Where am I? / Come here finds it
      for (const t of m.cells.split(";")) { const [a, b, v] = t.split(",").map(Number); if (!isNaN(v)) mapCells.set(a + "," + b, v); }
      mapDirty = true; saveMap();
      const mb = mapBounds();                                    // fit it on screen
      if (mb) { drawCenter = { x: (mb.minX + mb.maxX) / 2, y: (mb.minY + mb.maxY) / 2 };
        drawSpan = Math.max(SPAN_MIN, Math.min(SPAN_MAX, Math.max(mb.maxX - mb.minX, mb.maxY - mb.minY) + 60)); }
      $("pathsPanel").classList.add("hidden"); drawInfo();
      log(`loaded map "${m.name}"`);
    };
    const del = document.createElement("button"); del.className = "del"; del.textContent = "🗑"; del.title = "delete";
    del.onclick = () => {
      if (!del.classList.contains("sure")) {
        del.classList.add("sure"); del.textContent = "Delete?";
        setTimeout(() => { if (del.isConnected) { del.classList.remove("sure"); del.textContent = "🗑"; } }, 3000);
        return;
      }
      const l = loadMaps(); l.splice(i, 1); storeMaps(l); renderMaps();
    };
    row.append(name, load, del); box.appendChild(row);
  });
}
$("mapSave").onclick = () => {
  if (!mapCells.size) return;
  const list = loadMaps(), name = $("mapName").value.trim() || `Map ${list.length + 1}`;
  list.unshift({ name, at: Date.now(), cells: mapString() });
  if (storeMaps(list)) { $("mapName").value = ""; $("mapName").blur(); renderMaps(); log(`saved map "${name}"`); }
};
$("mapName").addEventListener("keydown", (e) => { if (e.key === "Enter") $("mapSave").click(); });
$("pathsBtn").onclick = () => { $("pathsPanel").classList.toggle("hidden"); renderSaved(); renderMaps(); };
$("pathsClose").onclick = () => $("pathsPanel").classList.add("hidden");
$("pathSave").onclick = () => {
  if (!waypoints.length) return;
  const list = loadSaved(), r = refPose();
  const name = $("pathName").value.trim() || `Path ${list.length + 1}`;
  const pts = []; for (const q of drawn) { const l = pts[pts.length - 1]; if (!l || Math.hypot(q[0] - l[0], q[1] - l[1]) >= 2) pts.push(q); }
  if (pts[pts.length - 1] !== drawn[drawn.length - 1]) pts.push(drawn[drawn.length - 1]);
  list.unshift({ name, at: Date.now(), len: Math.round(pathLen(waypoints)), pts: pts.map((q) => toRobot(q, r)) });
  storeSaved(list); $("pathName").value = ""; $("pathName").blur(); renderSaved();
  log(`saved path "${name}"`);
};
$("pathName").addEventListener("keydown", (e) => { if (e.key === "Enter") $("pathSave").click(); });
renderSaved();
$("drawStop").onclick = () => { sendCmd("stop"); endFollow("stopped by you"); };
$("drawClear").onclick = () => { drawn = []; waypoints = []; drawCenter = pose ? { x: pose.x, y: pose.y } : { x: 0, y: 0 }; drawInfo(); };

function renderDraw() {
  if (!drawOpen) return;
  const w = dcv.width = dcv.clientWidth * devicePixelRatio, h = dcv.height = dcv.clientHeight * devicePixelRatio;
  dcx.clearRect(0, 0, w, h);
  drawDraw(dcx, w, h);
  requestAnimationFrame(renderDraw);
}
function drawDraw(cx, w, h) {
  const k = drawK(w, h), dpr = devicePixelRatio;
  // grid: 10 cm .. 5 m, whatever keeps lines at least ~28 px apart
  const gridCm = [10, 25, 50, 100, 200, 500].find((g) => g * k >= 28 * dpr) || 1000;
  cx.strokeStyle = "#20262e"; cx.lineWidth = 1;
  const [ox, oy] = toScreen(0, 0, w, h), step = gridCm * k;
  for (let gx = ((ox % step) + step) % step; gx < w; gx += step) { cx.beginPath(); cx.moveTo(gx, 0); cx.lineTo(gx, h); cx.stroke(); }
  for (let gy = ((oy % step) + step) % step; gy < h; gy += step) { cx.beginPath(); cx.moveTo(0, gy); cx.lineTo(w, gy); cx.stroke(); }
  drawMap(cx, (x, y) => toScreen(x, y, w, h), k);
  cx.fillStyle = "#8b95a3"; cx.font = `${10 * dpr}px system-ui`; cx.fillText(`grid ${gridCm < 100 ? gridCm + " cm" : gridCm / 100 + " m"} · ${(drawSpan / 100).toFixed(drawSpan < 100 ? 1 : 0)} m across`, 6 * dpr, h - 6 * dpr);
  if (drawn.length > 1) {                                       // your line
    cx.strokeStyle = "rgba(242,179,61,.35)"; cx.lineWidth = 6 * dpr; cx.lineCap = "round"; cx.lineJoin = "round";
    cx.beginPath(); drawn.forEach(([x, y], i) => { const [px, py] = toScreen(x, y, w, h); i ? cx.lineTo(px, py) : cx.moveTo(px, py); }); cx.stroke();
  }
  if (waypoints.length) {                                       // what Rabot will drive
    cx.strokeStyle = "#f2b33d"; cx.lineWidth = 2 * dpr; cx.setLineDash([6 * dpr, 5 * dpr]);
    cx.beginPath(); if (pose && follow) cx.moveTo(...toScreen(pose.x, pose.y, w, h));
    waypoints.forEach(([x, y], i) => { const p = toScreen(x, y, w, h); (i || (pose && follow)) ? cx.lineTo(...p) : cx.moveTo(...p); });
    cx.stroke(); cx.setLineDash([]);
    waypoints.forEach(([x, y], i) => {
      cx.fillStyle = follow && i < follow.i ? "#3ccf7a" : "#f2b33d";
      cx.beginPath(); cx.arc(...toScreen(x, y, w, h), 3.5 * dpr, 0, 7); cx.fill();
    });
  }
  if (path.length > 1) {                                        // where it really went
    cx.strokeStyle = "#4fb3ff"; cx.lineWidth = 2 * dpr; cx.lineCap = "round";
    cx.beginPath(); path.forEach(([x, y], i) => { const p = toScreen(x, y, w, h); i ? cx.lineTo(...p) : cx.moveTo(...p); }); cx.stroke();
  }
  if (comeTarget) {                                             // you (Come here)
    const [px, py] = toScreen(...comeTarget, w, h);
    cx.strokeStyle = "#3ccf7a"; cx.lineWidth = 3 * dpr;
    cx.beginPath(); cx.arc(px, py, 9 * dpr, 0, 7); cx.stroke();
    cx.fillStyle = "#3ccf7a"; cx.beginPath(); cx.arc(px, py, 3 * dpr, 0, 7); cx.fill();
  }
  if (pose) robotArrow(cx, ...toScreen(pose.x, pose.y, w, h), pose.hd);
}
function robotArrow(cx, px, py, hdDeg) {
  const a = hdDeg * Math.PI / 180, r = 10 * devicePixelRatio;
  const dir = (ang, len) => [px - Math.sin(ang) * len, py - Math.cos(ang) * len];
  cx.fillStyle = "#e8ecf1";
  cx.beginPath(); cx.moveTo(...dir(a, r)); cx.lineTo(...dir(a + 2.5, r * 0.8)); cx.lineTo(...dir(a - 2.5, r * 0.8)); cx.closePath(); cx.fill();
}
$("tabTilt").onclick = () => setView("tilt");
$("tabPath").onclick = () => setView("path");
$("tabDraw").onclick = openDraw;

// Path: top-down track since the last Zero, robot = arrow. Start of the run is
// "up" on screen (x forward), left turns go left. Grid every 50 cm.
function drawPath(w, h) {
  const pts = path.slice();
  if (pose) pts.push([pose.x, pose.y]);
  let minX = 0, maxX = 0, minY = 0, maxY = 0;
  for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const mb = mapBounds();
  if (mb) { minX = Math.min(minX, mb.minX); maxX = Math.max(maxX, mb.maxX); minY = Math.min(minY, mb.minY); maxY = Math.max(maxY, mb.maxY); }
  const pad = 30;                                               // cm around the track
  const spanX = Math.max(100, maxX - minX + 2 * pad), spanY = Math.max(100, maxY - minY + 2 * pad);
  // screen: right = -y (robot's right), up = +x (forward at zero)
  const k = Math.min(w / spanY, h / spanX);
  const cxm = (minY + maxY) / 2, cym = (minX + maxX) / 2;
  const sx = (y) => w / 2 - (y - cxm) * k, sy = (x) => h / 2 - (x - cym) * k;
  const dpr = devicePixelRatio;
  cx.strokeStyle = "#20262e"; cx.lineWidth = 1;
  for (let g = Math.floor((cym - h / k) / 50) * 50; g < cym + h / k; g += 50) { cx.beginPath(); cx.moveTo(0, sy(g)); cx.lineTo(w, sy(g)); cx.stroke(); }
  for (let g = Math.floor((cxm - w / k) / 50) * 50; g < cxm + w / k; g += 50) { cx.beginPath(); cx.moveTo(sx(g), 0); cx.lineTo(sx(g), h); cx.stroke(); }
  drawMap(cx, (x, y) => [sx(y), sy(x)], k);
  cx.fillStyle = "#8b95a3"; cx.font = `${10 * dpr}px system-ui`; cx.fillText("grid 50 cm", 4 * dpr, h - 4 * dpr);
  cx.fillStyle = "#3ccf7a";                                     // start
  cx.beginPath(); cx.arc(sx(0), sy(0), 4 * dpr, 0, 7); cx.fill();
  cx.strokeStyle = "#4fb3ff"; cx.lineWidth = 2 * dpr;
  cx.beginPath();
  pts.forEach(([x, y], i) => (i ? cx.lineTo(sx(y), sy(x)) : cx.moveTo(sx(y), sy(x))));
  cx.stroke();
  if (pose) {                                                   // robot arrow
    const a = pose.hd * Math.PI / 180, r = 9 * dpr;
    const px = sx(pose.y), py = sy(pose.x);
    const dir = (ang, len) => [px - Math.sin(ang) * len, py - Math.cos(ang) * len];
    const tip = dir(a, r), l = dir(a + 2.5, r * 0.8), rr = dir(a - 2.5, r * 0.8);
    cx.fillStyle = "#e8ecf1";
    cx.beginPath(); cx.moveTo(...tip); cx.lineTo(...l); cx.lineTo(...rr); cx.closePath(); cx.fill();
  } else {
    cx.fillStyle = "#8b95a3"; cx.fillText("no position yet", w / 2 - 40 * dpr, h / 2);
  }
}

function drawChart() {
  const w = cv.width = cv.clientWidth * devicePixelRatio, h = cv.height = cv.clientHeight * devicePixelRatio;
  const now = Date.now();
  while (tiltHist.length && now - tiltHist[0][0] > 10000) tiltHist.shift();
  cx.clearRect(0, 0, w, h);
  if (view === "path") { drawPath(w, h); requestAnimationFrame(drawChart); return; }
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

// Precise moves: firmware line commands "!go 40\n", "!turn 90\n" (+ = left), ...
// Arrows / space / wander on the robot cancel them.
function sendCmd(c) { send("!" + c + "\n"); }
function dist() {
  const d = Math.round(parseFloat($("mvDist").value));
  return isFinite(d) ? Math.max(5, Math.min(300, d)) : 40;
}
document.querySelectorAll("[data-move]").forEach((b) => {
  b.addEventListener("click", () => {
    const m = b.dataset.move, d = dist();
    $("mvDist").value = d;
    if (m === "go") sendCmd("go " + d);
    else if (m === "back") sendCmd("go -" + d);
    else if (m === "left") sendCmd("turn 90");
    else if (m === "right") sendCmd("turn -90");
    else if (m === "square") sendCmd("square " + d);
    else if (m === "tri") sendCmd("poly 3 " + d);
    else if (m === "zero") { sendCmd("zero"); setView("path"); }
    if (m !== "zero" && m !== "left" && m !== "right") setView("path");
  });
});

// PC keyboard: arrows hold, letters like drive.py (not while typing a distance)
const ARROWS = { ArrowUp: "f", ArrowDown: "v", ArrowLeft: "g", ArrowRight: "h" };
window.addEventListener("keydown", (e) => {
  if (e.target && e.target.tagName === "INPUT") { if (e.key === "Enter") e.target.blur(); return; }
  if (ARROWS[e.key]) { e.preventDefault(); press(ARROWS[e.key], true); return; }
  if (e.repeat) return;
  const k = e.key.toLowerCase();
  if (k === " ") { e.preventDefault(); stopDriving(); send(" "); }
  else if ("xrcswu".includes(k) && k.length === 1) { if (k === "x") stopDriving(); send(k); }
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
  try {                                                         // the Draw window covers the log
    if (drawOpen) { drawMsg = t; drawMsgUntil = Date.now() + 4000; drawInfo(); setTimeout(drawInfo, 4100); }
  } catch { /* called before the draw code is set up */ }
}
log(transport ? "ready — press Connect" : "no Bluetooth serial support in this browser");
