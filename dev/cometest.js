// Come here sim: a wall between Rabot and you, robot answers every batch of moves
// with "moves done" at the exact simulated pose (look-around spins see no walls -> skipped).
(async () => {
  const sent = [];
  connected = true;
  transport.send = (t) => sent.push(t.trim());
  mapCells.clear(); setCorr({ dx: 0, dy: 0, dth: 0 }); lost = false;
  for (let y = -60; y <= 100; y += 5) mapCells.set(cellKey(100, y), L_MAX);     // wall across, open on the right (y < -60)
  for (let x = 0; x <= 250; x += 5) mapCells.set(cellKey(x, 150), L_MAX);       // room wall on the left
  const sim = { x: 0, y: 0, hd: 0 };
  const tele = () => handleLine(`tilt +0.5 gyro +0.0 vel +0.0 pos +0.0 lean +0.0 out +0.1 front 900 up -1 bat 7.80 x ${sim.x.toFixed(1)} y ${sim.y.toFixed(1)} hd ${sim.hd.toFixed(0)}`);
  tele();
  setView("draw");
  $("comeBtn").onclick();
  comeTo([200, 40]);
  let done = 0, guard = 0;
  while (follow && guard++ < 80) {
    await new Promise((r) => setTimeout(r, 200));
    if (sent.length === done) continue;
    for (; done < sent.length; done++) {
      const [c, v] = sent[done].replace(/^!/, "").split(" ");
      if (c === "turn" && Math.abs(+v) !== 360) sim.hd += +v;
      if (c === "go") { const a = sim.hd * Math.PI / 180; sim.x += Math.cos(a) * v; sim.y += Math.sin(a) * v; path.push([sim.x, sim.y]); }
    }
    tele();
    handleLine(`moves done: odo x ${sim.x.toFixed(1)} cm  y ${sim.y.toFixed(1)} cm  heading ${sim.hd.toFixed(1)} deg (gyro)`);
  }
  const wallHit = path.some(([x, y]) => Math.abs(x - 100) < 8 && y > -65 && y < 105);
  return `log:\n${$("log").textContent.split("\n").slice(-25).join("\n")}\nsent:\n${sent.join("\n")}\nend ${sim.x.toFixed(0)},${sim.y.toFixed(0)} (target 200,40, stop 30 before)\ncrossed wall: ${wallHit}\nfollow ended: ${follow === null}`;
})();
