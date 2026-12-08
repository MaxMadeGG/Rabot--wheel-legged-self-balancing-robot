// Simulated robot for the Draw tab: fake pose, a drawn "L" + curve, follow it
// leg by leg, answering every leg with "moves done" at the exact target.
(async () => {
  const sent = [];
  connected = true;
  transport.send = (t) => sent.push(t.trim());
  handleLine("tilt +0.5 gyro +0.0 vel +0.0 pos +0.0 lean +0.0 out +0.1 front 900 up -1 bat 7.80 x 0.0 y 0.0 hd 0");
  setView("draw");
  // draw: 80 cm forward, then a curve to the left, raw points every ~1 cm with a bit of hand jitter
  drawn = [];
  for (let i = 0; i <= 80; i++) drawn.push([i, Math.sin(i) * 0.6]);
  for (let a = 0; a <= 90; a += 2) {
    const r = 40, rad = a * Math.PI / 180;
    drawn.push([80 + r * Math.sin(rad), r - r * Math.cos(rad)]);
  }
  makeWaypoints(); drawInfo();
  const wpCount = waypoints.length;
  startFollow();
  // robot answers each leg: lands on the target, heading = the bearing it drove
  let guard = 0;
  while (follow && guard++ < 60) {
    const turns = sent.filter((c) => c.startsWith("!turn")).length;
    const last = sent[sent.length - 1];
    const [tx, ty] = waypoints[follow.i];
    const hd = Math.atan2(ty - pose.y, tx - pose.x) * 180 / Math.PI;
    handleLine(`moves done: odo x ${tx.toFixed(1)} cm  y ${ty.toFixed(1)} cm  heading ${hd.toFixed(1)} deg (gyro)`);
    path.push([tx, ty]);
    await new Promise((r) => setTimeout(r, 330));
  }
  return `waypoints ${wpCount}\nsent:\n` + sent.join("\n") + `\nfollow ended: ${follow === null}`;
})();
