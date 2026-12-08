// Simulated Rabot + a 30x30 cm box on a straight drawn line: the drawn path must go
// around it. Run: RABOT_TEST=dev/avoidtest.js RABOT_SHOT=out.png electron .
(async () => {
  const BOX = { x0: 60, x1: 90, y0: -15, y1: 15 };
  const sim = { x: 0, y: 0, hd: 0 }, q = [], out = [];
  let cur = null;
  const inBox = (x, y) => x > BOX.x0 && x < BOX.x1 && y > BOX.y0 && y < BOX.y1;
  const front = () => {                       // laser ray, cm -> mm, -1 = nothing within 2 m
    const a = sim.hd * Math.PI / 180;
    for (let d = 0; d < 200; d++) if (inBox(sim.x + Math.cos(a) * d, sim.y + Math.sin(a) * d)) return d * 10;
    return -1;
  };
  const say = (l) => handleLine(l);
  connected = true;
  transport.send = (t) => {
    const c = t.trim(); out.push(c);
    let m;
    if ((m = c.match(/^!go (-?\d+)/))) q.push({ go: +m[1] });
    else if ((m = c.match(/^!turn (-?\d+)/))) q.push({ turn: +m[1] });
    else if (c === "!stop") { q.length = 0; cur = null; setTimeout(() => say("moves stopped: asked"), 50); }
  };
  say("tilt +0.5 gyro +0.0 vel +0.0 pos +0.0 lean +0.0 out +0.1 front -1 up -1 bat 7.80 x 0.0 y 0.0 hd 0");
  setView("draw");
  drawn = []; for (let i = 0; i <= 150; i++) drawn.push([i, 0]);
  makeWaypoints(); drawInfo();
  startFollow();
  let ticks = 0, hit = false;
  while ((follow || cur || q.length) && ticks++ < 6000) {
    if (!cur && q.length) {
      cur = q.shift(); cur.done = 0;
      say(cur.go !== undefined ? `go ${cur.go} cm` : `turn ${cur.turn} deg`);
    }
    if (cur) {
      if (cur.turn !== undefined) {
        const st = Math.sign(cur.turn - cur.done) * Math.min(6, Math.abs(cur.turn - cur.done));
        sim.hd += st; cur.done += st;
        if (Math.abs(cur.turn - cur.done) < 0.01) cur.end = true;
      } else {
        const f = front();
        if (!(f > 0 && f < 250)) {             // firmware refuses closer than 25 cm
          const a = sim.hd * Math.PI / 180, st = Math.sign(cur.go) * Math.min(2, Math.abs(cur.go - cur.done));
          sim.x += Math.cos(a) * st; sim.y += Math.sin(a) * st; cur.done += st;
          if (inBox(sim.x, sim.y)) hit = true;
        }
        if (Math.abs(cur.go - cur.done) < 0.01) cur.end = true;
      }
      if (cur.end) {
        cur = null;
        if (!q.length) say(`moves done: odo x ${sim.x.toFixed(1)} cm  y ${sim.y.toFixed(1)} cm  heading ${sim.hd.toFixed(1)} deg (gyro)`);
      }
    }
    if (ticks % 4 === 0)
      say(`tilt +0.5 gyro +0.0 vel +0.0 pos +0.0 lean +0.0 out +0.1 front ${front()} up -1 bat 7.80 x ${sim.x.toFixed(1)} y ${sim.y.toFixed(1)} hd ${sim.hd.toFixed(1)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
  // draw the box in the Draw view for the screenshot
  const oldDraw = drawDraw;
  drawDraw = (w, h) => { oldDraw(w, h); const [ax, ay] = toScreen(BOX.x1, BOX.y0, w, h), [bx, by] = toScreen(BOX.x0, BOX.y1, w, h);
    cx.fillStyle = "rgba(255,90,90,.5)"; cx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)); };
  for (let k = 0; follow && k < 90; k++) await new Promise((r) => setTimeout(r, 1000));   // hidden test window throttles timers
  return "follow=" + JSON.stringify(follow) + " | " + `end pose x ${sim.x.toFixed(0)} y ${sim.y.toFixed(0)} hd ${sim.hd.toFixed(0)}  drove into box: ${hit}  follow ended: ${!follow}\n` + out.join("  ");
})();
