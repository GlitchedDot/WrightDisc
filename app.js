// WrightDisc — page logic.
// Drop audio -> decode (Web Audio, 44.1 kHz) -> arrange into
// groups -> encode each track with the atracdenc Wasm module ->
// author the ISO with the proven core -> download.
import { buildDisc } from "./core/author.js";
import { buildDiscParallel } from "./core/author-parallel.js";
import { initDesFast, desFastImpl } from "./core/desfast.js";
import { setDesImpl } from "./core/atrac.js";
import { parseAtracDisc } from "./core/isoread.js";
import { cleanMp3 } from "./core/tagclean.js";
import { makeZip } from "./core/zip.js";
import { writeNdb } from "./core/ndb.js";
import { isoSectorCount } from "./core/iso.js";
import { BLANKS, SESSION_OVERHEAD_SECTORS } from "./core/capacity.js";
import { plan as planFill, frameSizeOf, LADDER } from "./core/planner.js";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
function log(msg, cls) {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = msg;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}
function clearLog() { logEl.textContent = ""; }

// ---------------- the drive stage (v6 choreography) ----------------
const stageEl = $("stage");
const stageStatus = $("stageStatus");

// The disc is drawn on a CANVAS (see drawDisc below): five DOM
// builds of the spinning disc all grew a black bar on GlitchedDot's
// OCLP-patched 2014 MacBook's compositor, whatever CSS trick was
// used. One flat bitmap has nothing to split.
const discCanvas = $("discCanvas");
const dctx = discCanvas ? discCanvas.getContext("2d") : null;
const DISC_PX = 720;
let discLabel = "ATRAC CD";
let discFormat = "ATRAC3+"; // the disc's sub-line (bitrate removed at Lola's word, 2026-11-25 — a disc no longer wears one rate)
let burnFrac = 0;
let laserAngleDeg = 90;
let laserOn = false, laserLevel = 1;
let sheenAngle = 0;
let squashY = 0.94, squashYTarget = 0.94;

function setBurn(p) {
  // True CD tracking: the spiral packs a constant amount of data
  // per unit of AREA, so with fraction q of the data written, the
  // laser's radius is sqrt(rIn^2 + q * (rOut^2 - rIn^2)) -- it
  // moves quickly at first and ever more slowly toward the rim,
  // exactly like the real pickup. drawDisc() applies this.
  burnFrac = Math.max(0, Math.min(1, p));
}

// Laser position: 8 stops, 45 degrees apart, remembered per user
// (localStorage) across page loads.
const laserPosEl = $("laserPos");
(function initLaserPos() {
  let deg = 90;
  try {
    const saved = window.localStorage.getItem("atrac-laser-pos");
    if (saved !== null && saved !== "" && !isNaN(parseInt(saved, 10)))
      deg = parseInt(saved, 10);
  } catch (e) { /* storage unavailable: keep the default */ }
  laserAngleDeg = deg;
  if (laserPosEl) laserPosEl.value = String(deg);
  if (laserPosEl) laserPosEl.addEventListener("change", () => {
    laserAngleDeg = parseInt(laserPosEl.value, 10) || 0;
    try {
      window.localStorage.setItem("atrac-laser-pos", laserPosEl.value);
    } catch (e) { /* ignore */ }
    drawDisc();
  });
})();

// Subtle, fully random laser flicker (JS-driven: CSS keyframes are
// periodic, and she asked for random). On the canvas build the
// flicker just re-rolls the laser's alpha; a rAF loop turns the
// sheen and redraws while writing.
let flickerTimer = null;
let flickerDelay = null;
let burnAnim = 0, burnLast = 0;
function flickerStep() {
  if (!stageEl || !stageEl.classList.contains("burning")) {
    flickerTimer = null;
    return;
  }
  laserLevel = 0.88 + Math.random() * 0.12;
  flickerTimer = setTimeout(flickerStep, 50 + Math.random() * 160);
}
function burnStep(ts) {
  if (!burnAnim) return;
  if (burnLast) sheenAngle = (sheenAngle + (ts - burnLast) / 1000 * 150) % 360;
  burnLast = ts;
  drawDisc();
  burnAnim = requestAnimationFrame(burnStep);
}
function startFlicker() {
  laserOn = true;
  if (flickerTimer === null) flickerStep();
  if (!burnAnim) { burnLast = 0; burnAnim = requestAnimationFrame(burnStep); }
}
function stopFlicker() {
  laserOn = false;
  if (flickerDelay !== null) { clearTimeout(flickerDelay); flickerDelay = null; }
  if (flickerTimer !== null) { clearTimeout(flickerTimer); flickerTimer = null; }
  if (burnAnim) { cancelAnimationFrame(burnAnim); burnAnim = 0; }
  drawDisc();
}
// ---------------- stage choreography ----------------
const discYEl = $("discY");
const chipLayerEl = $("chipLayer");
const sceneEl = $("scene");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const discShadowEl = document.querySelector(".discShadow");
const dragLayerEl = $("dragLayer");
const dragShadowEl = $("dragShadow");
let spinAngle = 0, spinRaf = 0, spinLast = 0, spinning = false;
let lifted = false, liftX = 0, liftY = 0, liftSize = 0; // full-screen drag state (below)
let liftVX = 0, liftVY = 0, dragging = false, springRaf = 0, springLast = 0;
const SPIN_DEG_PER_SEC = 80; // one full turn per 4.5 s, as approved

// Paint the whole disc into the canvas: base, rainbow sheen, laser,
// hub and label on the front; plain silver on the back. The spin
// squash, the tilt squash, the hover bob and the spin shading are
// all applied to the drawing, never to the element -- the canvas
// itself is a single flat bitmap with no CSS transform at all.
function drawDisc() {
  if (!dctx || !stageEl) return;
  const S = DISC_PX, C = S / 2, R = S / 2 - 6;
  squashY += (squashYTarget - squashY) * 0.10;
  if (Math.abs(squashYTarget - squashY) < 0.001) squashY = squashYTarget;
  const bob = stageEl.classList.contains("idle")
    ? Math.sin(performance.now() / 2600 * Math.PI * 2) * S * 0.026 : 0;
  const c = Math.cos(spinAngle * Math.PI / 180), a = Math.abs(c);
  const back = c < 0;
  dctx.clearRect(0, 0, S, S);
  dctx.save();
  dctx.translate(C, C + bob);
  dctx.scale(Math.max(a, 0.02), squashY);
  const disc = (fill) => {
    dctx.beginPath(); dctx.arc(0, 0, R, 0, Math.PI * 2);
    dctx.fillStyle = fill; dctx.fill();
  };
  const g = dctx.createRadialGradient(0, 0, 0, 0, 0, R);
  if (back) {
    g.addColorStop(0, "#20242b"); g.addColorStop(0.07, "#20242b");
    g.addColorStop(0.075, "#3a3f49"); g.addColorStop(0.12, "#3a3f49");
    g.addColorStop(0.13, "#c8cedb"); g.addColorStop(0.55, "#dfe4ef");
    g.addColorStop(0.92, "#b9c0cf"); g.addColorStop(1, "#454c5c");
  } else {
    g.addColorStop(0, "#20242b"); g.addColorStop(0.17, "#20242b");
    g.addColorStop(0.175, "#2b3038"); g.addColorStop(0.21, "#2b3038");
    g.addColorStop(0.225, "rgba(215,222,240,0.20)");
    g.addColorStop(0.97, "rgba(215,222,240,0.20)");
    g.addColorStop(0.98, "#3a4150"); g.addColorStop(1, "#3a4150");
  }
  disc(g);
  try {
    const cg = dctx.createConicGradient(
      (back ? 200 : sheenAngle) * Math.PI / 180, 0, 0);
    if (back) {
      cg.addColorStop(0, "rgba(0,0,0,0)");
      cg.addColorStop(0.11, "rgba(255,120,120,0.13)");
      cg.addColorStop(0.31, "rgba(120,255,170,0.11)");
      cg.addColorStop(0.53, "rgba(120,170,255,0.13)");
      cg.addColorStop(0.72, "rgba(0,0,0,0)");
      cg.addColorStop(0.89, "rgba(255,255,255,0.10)");
      cg.addColorStop(1, "rgba(0,0,0,0)");
    } else {
      const stops = [
        [0, "rgba(0,0,0,0)"], [0.07, "rgba(255,90,90,0.20)"],
        [0.15, "rgba(255,200,80,0.20)"], [0.24, "rgba(120,255,140,0.18)"],
        [0.33, "rgba(80,180,255,0.22)"], [0.43, "rgba(190,120,255,0.20)"],
        [0.53, "rgba(0,0,0,0)"], [0.65, "rgba(255,255,255,0.10)"],
        [0.76, "rgba(0,0,0,0)"], [0.89, "rgba(120,220,255,0.14)"],
        [1, "rgba(0,0,0,0)"]];
      for (const [o, col] of stops) cg.addColorStop(o, col);
    }
    disc(cg);
  } catch (e) { /* no conic gradient support: sheen skipped */ }
  if (a < 0.999) disc(`rgba(0,0,0,${((1 - a) * 0.30).toFixed(3)})`);
  if (!back) {
    if (laserOn) {
      // Drawn under the hub, as the DOM original had it.
      const rIn = R * (31 / 111), rOut = R * (105 / 111);
      const rr = Math.sqrt(rIn * rIn + burnFrac * (rOut * rOut - rIn * rIn));
      const th = laserAngleDeg * Math.PI / 180;
      const lx = Math.cos(th) * rr, ly = Math.sin(th) * rr;
      const lr = R * 0.055;
      const lg = dctx.createRadialGradient(lx, ly, 0, lx, ly, lr);
      lg.addColorStop(0, "rgba(255,0,0,0.95)");
      lg.addColorStop(0.28, "rgba(255,64,64,0.90)");
      lg.addColorStop(0.47, "rgba(255,110,50,0.70)");
      lg.addColorStop(0.70, "rgba(255,150,110,0.35)");
      lg.addColorStop(1, "rgba(255,150,110,0)");
      dctx.save();
      dctx.globalAlpha = laserLevel;
      dctx.beginPath(); dctx.arc(lx, ly, lr, 0, Math.PI * 2);
      dctx.fillStyle = lg; dctx.fill();
      dctx.restore();
    }
    const hr = R * 0.387;
    const hg = dctx.createRadialGradient(-hr * 0.3, -hr * 0.4, hr * 0.1, 0, 0, hr);
    hg.addColorStop(0, "#2c313b"); hg.addColorStop(0.7, "#191d23");
    hg.addColorStop(1, "#191d23");
    dctx.beginPath(); dctx.arc(0, 0, hr, 0, Math.PI * 2);
    dctx.fillStyle = hg; dctx.fill();
    dctx.lineWidth = 2; dctx.strokeStyle = "rgba(255,255,255,0.14)";
    dctx.stroke();
    dctx.fillStyle = "#eef1ff";
    dctx.textAlign = "center"; dctx.textBaseline = "middle";
    const fs = S * 0.062;
    dctx.font = `700 ${fs}px system-ui, sans-serif`;
    const maxW = hr * 1.78;
    const words = String(discLabel || "ATRAC CD").split(/\s+/);
    const lines = [];
    let line = "";
    for (const w of words) {
      const t = line ? line + " " + w : w;
      if (dctx.measureText(t).width > maxW && line) { lines.push(line); line = w; }
      else line = t;
    }
    if (line) lines.push(line);
    const shown = lines.slice(0, 3);
    const lh = fs * 1.25, subFs = S * 0.047;
    const totalH = shown.length * lh + subFs * 1.5;
    let ty = -totalH / 2 + lh / 2;
    for (const ln of shown) { dctx.fillText(ln, 0, ty); ty += lh; }
    dctx.font = `${subFs}px system-ui, sans-serif`;
    dctx.fillStyle = "#aab3d6";
    dctx.fillText(discFormat, 0, ty + subFs * 0.4);
  }
  dctx.restore();
  if (discShadowEl)
    discShadowEl.style.transform =
      `translate(-50%, -50%) scaleX(${(0.35 + 0.65 * a).toFixed(3)})`;
  if (dragShadowEl && lifted) {
    // The roaming shadow: same geometry as the home shadow --
    // 0.78 of the disc wide, centered 0.66 of a disc below center,
    // narrowing as the disc turns edge-on.
    const swd = liftSize * 0.78;
    dragShadowEl.style.left =
      (liftX + liftSize / 2 - swd / 2).toFixed(1) + "px";
    dragShadowEl.style.top =
      (liftY + liftSize * 1.16 - liftSize * 0.052).toFixed(1) + "px";
    dragShadowEl.style.transform =
      `scaleX(${(0.35 + 0.65 * a).toFixed(3)})`;
  }
}

// Keep redrawing for a while after a phase change, so the tilt
// squash can glide to its new value while nothing else animates.
let kickUntil = 0, kickRunning = false;
function kickDraws(ms = 1300) {
  kickUntil = Math.max(kickUntil, performance.now() + ms);
  if (!kickRunning) { kickRunning = true; requestAnimationFrame(kickStep); }
}
function kickStep() {
  drawDisc();
  if (performance.now() < kickUntil) requestAnimationFrame(kickStep);
  else kickRunning = false;
}
function spinStep(ts) {
  if (!spinning) return;
  if (spinLast) spinAngle = (spinAngle + (ts - spinLast) / 1000 * SPIN_DEG_PER_SEC) % 360;
  spinLast = ts;
  drawDisc();
  spinRaf = requestAnimationFrame(spinStep);
}
function startIdleSpin() {
  if (spinning) return;
  spinning = true; spinLast = 0;
  spinRaf = requestAnimationFrame(spinStep);
}
function stopIdleSpin() {
  spinning = false;
  if (spinRaf) cancelAnimationFrame(spinRaf);
  spinLast = 0;
}
// ---------------- playful drag (GlitchedDot, 2026-11-05) ----------------
// At idle the disc is a toy: grab it and it LIFTS OUT of the scene
// into a full-screen fixed layer, so it can be dragged anywhere on
// the screen; let go and it SPRINGS home on an underdamped spring
// -- a boing, never a snap. The canvas stays one flat bitmap the
// whole time (it is reparented, never rebuilt), and its roaming
// shadow is a plain ellipse div in the same layer, positioned by
// drawDisc() with the home shadow's geometry. Idle only:
// stageLoad() calls resetDrag() so the build choreography always
// starts from an exact, docked home.
const reduceMotion =
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function homeRect() {
  // Where the canvas sits when docked, in viewport coordinates:
  // #discY is a 0x0 anchor and the canvas hangs off it by
  // -17.35cqw with a 34.7cqw width (1 cqw = 1% of scene width).
  const yr = discYEl.getBoundingClientRect();
  const sw = sceneEl.getBoundingClientRect().width;
  return { x: yr.left - sw * 0.1735, y: yr.top - sw * 0.1735, s: sw * 0.347 };
}
function applyLift() {
  discCanvas.style.left = liftX.toFixed(1) + "px";
  discCanvas.style.top = liftY.toFixed(1) + "px";
}
function liftDisc() {
  const r = discCanvas.getBoundingClientRect();
  lifted = true;
  liftX = r.left; liftY = r.top; liftSize = r.width;
  liftVX = liftVY = 0;
  dragLayerEl.appendChild(discCanvas);
  discCanvas.classList.add("lifted");
  discCanvas.style.width = r.width.toFixed(1) + "px";
  discCanvas.style.height = r.height.toFixed(1) + "px";
  applyLift();
  if (discShadowEl) discShadowEl.style.opacity = "0";
  if (dragShadowEl) {
    dragShadowEl.style.width = (liftSize * 0.78).toFixed(1) + "px";
    dragShadowEl.style.height = (liftSize * 0.104).toFixed(1) + "px";
    dragShadowEl.style.display = "block";
  }
  drawDisc();
}
function dockDisc() {
  if (!lifted) return;
  lifted = false;
  discYEl.appendChild(discCanvas);
  discCanvas.classList.remove("lifted");
  discCanvas.style.left = ""; discCanvas.style.top = "";
  discCanvas.style.width = ""; discCanvas.style.height = "";
  if (dragShadowEl) dragShadowEl.style.display = "none";
  if (discShadowEl) discShadowEl.style.opacity = "";
  drawDisc();
}
function springStep(ts) {
  if (dragging || !lifted) { springRaf = 0; springLast = 0; return; }
  if (!springLast) springLast = ts;
  const dt = Math.min((ts - springLast) / 1000, 0.05);
  springLast = ts;
  const home = homeRect();
  const K = 110; // spring stiffness
  const C = 2 * Math.sqrt(K) * (reduceMotion ? 1.0 : 0.24); // damping
  for (let i = 0; i < 2; i++) {
    const h = dt / 2;
    liftVX += (-K * (liftX - home.x) - C * liftVX) * h;
    liftVY += (-K * (liftY - home.y) - C * liftVY) * h;
    liftX += liftVX * h;
    liftY += liftVY * h;
  }
  applyLift();
  drawDisc();
  if (Math.abs(liftX - home.x) < 0.5 && Math.abs(liftY - home.y) < 0.5 &&
      Math.abs(liftVX) < 6 && Math.abs(liftVY) < 6) {
    springRaf = 0; springLast = 0;
    dockDisc();
    return;
  }
  springRaf = requestAnimationFrame(springStep);
}
function kickSpring() {
  if (!springRaf && !dragging && lifted) {
    springLast = 0;
    springRaf = requestAnimationFrame(springStep);
  }
}
function resetDrag() {
  dragging = false;
  liftVX = liftVY = 0;
  if (springRaf) { cancelAnimationFrame(springRaf); springRaf = 0; }
  springLast = 0;
  dockDisc();
}
if (discCanvas && discYEl && dragLayerEl) {
  let grabDX = 0, grabDY = 0;
  let lastMX = 0, lastMY = 0, lastMT = 0;
  discCanvas.addEventListener("pointerdown", (e) => {
    if (!stageEl || !stageEl.classList.contains("idle")) return;
    if (!lifted) liftDisc();
    dragging = true;
    if (springRaf) { cancelAnimationFrame(springRaf); springRaf = 0; }
    springLast = 0;
    liftVX = liftVY = 0;
    grabDX = e.clientX - liftX;
    grabDY = e.clientY - liftY;
    lastMX = e.clientX; lastMY = e.clientY;
    lastMT = performance.now();
    try { discCanvas.setPointerCapture(e.pointerId); } catch (err) {}
    discCanvas.style.cursor = "grabbing";
    e.preventDefault();
  });
  discCanvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    // Roam the whole screen; always keep a hand-hold of disc
    // on-screen so it can never be lost off an edge mid-drag.
    liftX = Math.max(-liftSize + 48,
      Math.min(window.innerWidth - 48, e.clientX - grabDX));
    liftY = Math.max(-liftSize + 48,
      Math.min(window.innerHeight - 48, e.clientY - grabDY));
    const now = performance.now();
    const dt = Math.max(now - lastMT, 1) / 1000;
    liftVX = liftVX * 0.3 + ((e.clientX - lastMX) / dt) * 0.7;
    liftVY = liftVY * 0.3 + ((e.clientY - lastMY) / dt) * 0.7;
    lastMX = e.clientX; lastMY = e.clientY; lastMT = now;
    applyLift();
    drawDisc();
  });
  const letGo = () => {
    if (!dragging) return;
    dragging = false;
    discCanvas.style.cursor = "";
    if (performance.now() - lastMT > 90) liftVX = liftVY = 0;
    const cap = 1400; // px/s: tame a wild fling
    liftVX = Math.max(-cap, Math.min(cap, liftVX));
    liftVY = Math.max(-cap, Math.min(cap, liftVY));
    kickSpring();
  };
  discCanvas.addEventListener("pointerup", letGo);
  discCanvas.addEventListener("pointercancel", letGo);
  window.addEventListener("resize", () => {
    if (lifted && !dragging) resetDrag();
  });
}
// Ease the spin to a stop, front-facing: keep turning FORWARD the
// rest of the current revolution, decelerating, like the previews.
function globeSettle() {
  return new Promise((resolve) => {
    stopIdleSpin();
    const mod = ((spinAngle % 360) + 360) % 360;
    const remain = (360 - mod) % 360;
    if (remain < 1) { spinAngle = 0; drawDisc(); return resolve(); }
    const dur = Math.max(450, Math.min(1400, 450 + remain / 360 * 950));
    const start = spinAngle, t0 = performance.now();
    (function tick(now) {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - t, 3);
      spinAngle = start + remain * e;
      drawDisc();
      if (t < 1) requestAnimationFrame(tick);
      else { spinAngle = 0; drawDisc(); resolve(); }
    })(t0);
  });
}

// Start the idle globe spin (unless the user prefers reduced motion).
if (!window.matchMedia || !matchMedia("(prefers-reduced-motion: reduce)").matches)
  startIdleSpin();
else
  drawDisc();

let writingStarted = false;
function stageStartWriting() {
  if (writingStarted || !stageEl) return;
  writingStarted = true;
  stageEl.classList.add("burning");
  startFlicker();
}

// One Comic Sans title chip per track: flies in from the right and
// is sucked into the drive as the track is buffered, like a real
// drive loading its write buffer. WAAPI on transform/opacity, so it
// stays smooth even while the encoder blocks the main thread.
function stageChip(title, no) {
  stageStartWriting();
  if (!chipLayerEl || !sceneEl) return;
  const chip = document.createElement("div");
  chip.className = "chip";
  chip.textContent = `${String(no).padStart(2, "0")} - ${title}`;
  chipLayerEl.appendChild(chip);
  const W = sceneEl.clientWidth;
  const startX = W * 1.03;
  const dx = W * 0.604 - startX;
  chip.style.left = startX + "px";
  const anim = chip.animate([
    { transform: "translateY(-50%) translateX(0) scale(1)", opacity: 1 },
    { transform: `translateY(-50%) translateX(${(dx * 0.55).toFixed(1)}px) scale(1)`, opacity: 1, offset: 0.6 },
    { transform: `translateY(-50%) translateX(${dx.toFixed(1)}px) scale(0.3)`, opacity: 0 },
  ], { duration: 900, easing: "cubic-bezier(.4,.05,.6,.5)" });
  anim.onfinish = () => chip.remove();
}

async function stageLoad() {
  if (!stageEl) return;
  resetDrag(); // the toy homes itself before the choreography
  writingStarted = false;
  stageEl.classList.remove("done", "driveout", "casein", "casecenter",
    "caseclosed", "incased", "lidclosed", "seated", "burning", "idle");
  discLabel = restingDiscLabel();
  if (stageStatus) stageStatus.textContent = "Loading disc…";
  setBurn(0);
  kickDraws(3600);
  const settle = globeSettle();
  stageEl.classList.add("drivein");
  await settle;
  squashYTarget = 0.80;
  stageEl.classList.add("seated");
  await sleep(1080);
  stageEl.classList.add("lidclosed");
  await sleep(780);
}

async function stageFinish(ok) {
  if (!stageEl) return;
  stopFlicker();
  stageEl.classList.remove("burning");
  if (!ok) {
    stageEl.classList.remove("seated", "lidclosed", "drivein");
    squashYTarget = 0.94;
    spinAngle = 0;
    drawDisc();
    startIdleSpin();
    stageEl.classList.add("idle");
    return;
  }
  kickDraws(4200);
  stageEl.classList.remove("lidclosed");
  await sleep(820);                    // the drive's lid swings open
  stageEl.classList.add("casein");
  await sleep(520);                    // the jewel case slides in
  squashYTarget = 0.97;
  stageEl.classList.remove("seated");
  stageEl.classList.add("incased");
  await sleep(1120);                   // the disc glides into the case
  stageEl.classList.add("caseclosed");
  await sleep(1150);                   // the case lid swings shut
  stageEl.classList.add("driveout");
  stageEl.classList.add("casecenter");
  stageEl.classList.add("done");
}

// ---------------- tags ----------------
const latin1 = (bytes) =>
  [...bytes].map((b) => String.fromCharCode(b)).join("").replace(/[\0 ]+$/, "").trim();

function parseV1(bytes) {
  if (bytes.length < 128) return null;
  const t = bytes.subarray(bytes.length - 128);
  if (String.fromCharCode(t[0], t[1], t[2]) !== "TAG") return null;
  return {
    title: latin1(t.subarray(3, 33)),
    artist: latin1(t.subarray(33, 63)),
    album: latin1(t.subarray(63, 93)),
  };
}

function parseV2(bytes) {
  if (bytes.length < 10 || String.fromCharCode(bytes[0], bytes[1], bytes[2]) !== "ID3")
    return null;
  const ver = bytes[3];
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) |
    ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  const out = {};
  const dec = (enc, body) => {
    const names = { 0: "iso-8859-1", 1: "utf-16", 2: "utf-16be", 3: "utf-8" };
    try {
      return new TextDecoder(names[enc] ?? "utf-8").decode(body).replace(/\0+$/, "").trim();
    } catch { return ""; }
  };
  let pos = 10;
  const end = Math.min(bytes.length, 10 + size);
  while (pos + 10 <= end) {
    const id = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const raw = bytes.subarray(pos + 4, pos + 8);
    const fsize = ver === 4
      ? ((raw[0] & 0x7f) << 21) | ((raw[1] & 0x7f) << 14) | ((raw[2] & 0x7f) << 7) | (raw[3] & 0x7f)
      : (raw[0] << 24) | (raw[1] << 16) | (raw[2] << 8) | raw[3];
    const body = bytes.subarray(pos + 10, pos + 10 + fsize);
    if (body.length > 1 && ["TIT2", "TPE1", "TALB"].includes(id)) {
      const key = { TIT2: "title", TPE1: "artist", TALB: "album" }[id];
      out[key] = dec(body[0], body.subarray(1));
    }
    pos += 10 + fsize;
  }
  return out.title !== undefined ? out : null;
}

function tagsFor(bytes, fileName) {
  const tags = parseV2(bytes) ?? parseV1(bytes) ?? {};
  if (!tags.title)
    tags.title = fileName.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim();
  tags.artist ??= "";
  tags.album ??= "";
  return tags;
}

// ---------------- state ----------------
let nextId = 1;
const state = { groups: [], imported: null };
// True while a build runs (set in the build handler, cleared in
// its finally): settings changes must not fight the stage
// choreography's per-track disc label mid-build.
let building = false;

function allTracks() {
  return state.groups.flatMap((g) => g.tracks);
}

// ---------------- encoder settings & the fill planner ----------------
// Settings live in the Settings window and persist in
// localStorage. Modes (core/planner.js, the verified prototype
// planner): "default" = one bitrate for all tracks (planner
// "fixed"), "uniform" = highest single rung that fits, "mixed" =
// tracks climb round-robin between the min and max rungs, with
// per-track controls (track.bitrate: auto / target / floor /
// ceiling / pin — a pin is absolute, over the disc range too).
// ---------------- extras: pure helpers ----------------
// Aero glass tint: a chosen color re-anchors each glass
// gradient stop's lightness to the lightness of the stop it
// replaces (0.79 / 0.66 for the plain glass, 0.85 / 0.68 for
// the backdrop-filter variant — measured off the historical
// stops), keeping the choice's own hue and saturation. Stops
// are "r,g,b" triplets for the --glass-* CSS variables; the
// variables' :root defaults are the historical values, so no
// tint (aeroColor null) renders exactly the original glass.
// Extras round 2: the color intensity (0–100, default 100)
// blends each tinted stop toward its neutral form — the
// greyscale stop at the same lightness anchor — so 100% is
// exactly the derivation above, 0% is the neutral "Clear"
// glass (Win7's Frost), and Clear itself is that neutral
// form at every intensity.
// Extras round 3: Default (aeroColor null) blends too — its
// "full color" stops are the historical :root literals
// themselves (AERO_DEFAULT_STOPS), so the slider fades the
// original glass toward Clear like any other choice. At
// 100% Default still derives null stops — no inline
// properties, the :root literals rule — so the untouched
// default renders exactly as it always has.
function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16 & 255) / 255, g = (n >> 8 & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const l = (mx + mn) / 2;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  const s = d ? d / (1 - Math.abs(2 * l - 1) || 1) : 0;
  return { h, s, l };
}
function hslTriplet(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb;
  if (h < 60) rgb = [c, x, 0]; else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x]; else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c]; else rgb = [c, 0, x];
  return rgb.map((v) => Math.round((v + m) * 255)).join(",");
}
// The neutral (Clear / Frost) stops: greyscale — equal RGB
// channels — at the same four lightness anchors the tinted
// derivation uses.
function aeroNeutralStops() {
  return {
    hi: hslTriplet(0, 0, 0.79), lo: hslTriplet(0, 0, 0.66),
    hiB: hslTriplet(0, 0, 0.85), loB: hslTriplet(0, 0, 0.68),
  };
}
// Per-channel blend of two "r,g,b" triplets: t = 0 gives a,
// t = 1 gives b, exactly (small-integer arithmetic).
function blendTriplet(a, b, t) {
  const A = a.split(",").map(Number), B = b.split(",").map(Number);
  return A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(",");
}
function blendAeroStops(from, to, t) {
  return {
    hi: blendTriplet(from.hi, to.hi, t), lo: blendTriplet(from.lo, to.lo, t),
    hiB: blendTriplet(from.hiB, to.hiB, t), loB: blendTriplet(from.loB, to.loB, t),
  };
}
// The Default glass's own stops — the historical :root
// literals in index.html (--glass-hi / --glass-lo /
// --glass-hi-b / --glass-lo-b). For the Default choice these
// are the "full color" stops the intensity blend fades from.
const AERO_DEFAULT_STOPS = {
  hi: "160,205,245", lo: "110,165,225",
  hiB: "180,220,255", loB: "110,170,235",
};
// The glass stops for a glass choice at an intensity — the
// one derivation every path (load, setAeroColor,
// setAeroIntensity) goes through. hex is "#rrggbb", "clear",
// or null (the Default choice); intensity is 0–100 (default
// 100 — the Extras round's full-strength derivation). Each
// choice blends between the neutral (Clear) stops and its
// own full-color stops: a color's full stops are the Extras
// derivation, Default's are AERO_DEFAULT_STOPS. At 100%
// Default returns null — no inline properties, the :root
// literals rule, exactly as it has always rendered. Returns
// null for anything that isn't a valid choice.
function aeroStopsFor(hex, intensity) {
  if (hex === "clear") return aeroNeutralStops();
  let full;
  if (hex === null) full = AERO_DEFAULT_STOPS;
  else if (typeof hex === "string" && /^#[0-9a-f]{6}$/i.test(hex)) {
    const { h, s } = hexToHsl(hex);
    full = {
      hi: hslTriplet(h, s, 0.79), lo: hslTriplet(h, s, 0.66),
      hiB: hslTriplet(h, s, 0.85), loB: hslTriplet(h, s, 0.68),
    };
  } else return null;
  let t = (typeof intensity === "number" && isFinite(intensity)) ? intensity / 100 : 1;
  t = Math.max(0, Math.min(1, t));
  if (t >= 1) return hex === null ? null : full;
  return blendAeroStops(aeroNeutralStops(), full, t);
}
// Worker counts (Settings → Performance). Lola's definition:
// Auto = All − 1 — every core but one — and a manual count is
// capped at All − 1 too. With no readable core count, Auto
// is 4 and 4 is also the manual cap.
function workerCap(hc) {
  return (typeof hc === "number" && isFinite(hc) && hc > 0)
    ? Math.max(1, Math.floor(hc) - 1) : 4;
}
function resolveWorkerCount(setting, hc) {
  const cap = workerCap(hc);
  if (setting === "auto" || setting == null) return cap;
  const n = Math.floor(Number(setting));
  if (!isFinite(n)) return cap;
  return Math.max(1, Math.min(n, cap));
}
// The blank model is sectors throughout (capacity.js); the
// Custom blank is entered in MB, using the app's own MB
// convention (sectors × 2048 / 1e6, as the capacity meter
// displays).
function sectorsForMB(mb) {
  return Math.round(mb * 1e6 / 2048);
}

const LADDER_KBPS = LADDER.map(([kbps]) => kbps);
const SETTINGS_KEY = "wrightdisc-settings-v1";
const settings = {
  mode: "default",
  defaultKbps: 64,
  minKbps: 64,
  maxKbps: 352,
  patternOn: false,
  pattern: "",
  // The extras (2026-11-24). Every default is today's behavior:
  // no glass tint, Auto workers, the 80 min blank, "Group N"
  // names, no disc name.
  aeroColor: null,      // "#rrggbb", "clear", or null for the default glass
  aeroIntensity: 100,   // glass color intensity, 0–100 (100 = full color)
  aeroStops: null,      // derived --glass-* stops for aeroColor + aeroIntensity
  encodeWorkers: "auto",
  authorWorkers: "auto",
  blankChoice: "360000", // a BLANKS sector count, as a string, or "custom"
  blankCustomMB: null,   // Custom blank size, in MB
  groupBase: "Group",
  discName: "",
};
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
  if (saved && typeof saved === "object") {
    if (["default", "uniform", "mixed"].includes(saved.mode)) settings.mode = saved.mode;
    for (const k of ["defaultKbps", "minKbps", "maxKbps"])
      if (LADDER_KBPS.includes(saved[k])) settings[k] = saved[k];
    settings.patternOn = !!saved.patternOn;
    if (typeof saved.pattern === "string") settings.pattern = saved.pattern;
    if (saved.aeroColor === "clear") settings.aeroColor = "clear";
    else if (typeof saved.aeroColor === "string" && /^#[0-9a-f]{6}$/i.test(saved.aeroColor))
      settings.aeroColor = saved.aeroColor.toLowerCase();
    if (typeof saved.aeroIntensity === "number" && isFinite(saved.aeroIntensity))
      settings.aeroIntensity = Math.max(0, Math.min(100, Math.round(saved.aeroIntensity)));
    settings.aeroStops = aeroStopsFor(settings.aeroColor, settings.aeroIntensity);
    for (const k of ["encodeWorkers", "authorWorkers"]) {
      if (saved[k] === "auto") settings[k] = "auto";
      else if (Number.isInteger(saved[k]) && saved[k] >= 1 && saved[k] <= 64)
        settings[k] = saved[k];
    }
    if (typeof saved.blankChoice === "string" &&
        (saved.blankChoice === "custom" || [...BLANKS.keys()].includes(Number(saved.blankChoice))))
      settings.blankChoice = saved.blankChoice;
    if (typeof saved.blankCustomMB === "number" && isFinite(saved.blankCustomMB) && saved.blankCustomMB > 0)
      settings.blankCustomMB = saved.blankCustomMB;
    if (typeof saved.groupBase === "string") settings.groupBase = saved.groupBase.slice(0, 60);
    if (typeof saved.discName === "string") settings.discName = saved.discName.slice(0, 60);
  }
} catch { /* storage unavailable: defaults stand */ }
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}

// Naming helpers: the group-name base and the disc name.
function groupBase() { return settings.groupBase.trim() || "Group"; }
function groupNameFor(n) { return `${groupBase()} ${n}`; }
function discNameDefault() { return settings.discName.trim(); }
function restingDiscLabel() { return discNameDefault() || "ATRAC CD"; }
// The one blank-sectors read every consumer (planner, meter,
// refusal, build) shares: a preset's value IS its sector count;
// the Custom… option resolves through the MB size setting, and
// an empty/invalid size falls back to the 80 min blank rather
// than breaking anything.
function blankSectors() {
  if ($("blank").value === "custom") {
    const mb = Number(settings.blankCustomMB);
    return (isFinite(mb) && mb > 0) ? Math.max(1, sectorsForMB(mb)) : 360000;
  }
  return Number($("blank").value) || 360000;
}

let lastPlan = null;
function computePlan() {
  const tracks = allTracks();
  const samplesList = tracks.map((t) => t.samples || 0);
  const titles = tracks.map((t, i) => t.title || `Track ${i + 1}`);
  const perTrack = tracks.map((t) => t.bitrate ?? { mode: "auto" });
  const blank = blankSectors();
  const opts = settings.mode === "default"
    ? { mode: "fixed", fixedKbps: settings.defaultKbps, perTrack }
    : settings.mode === "uniform"
      ? { mode: "uniform", perTrack }
      : { mode: "mixed", minKbps: settings.minKbps, maxKbps: settings.maxKbps, perTrack };
  lastPlan = planFill(samplesList, blank, opts, titles);
  tracks.forEach((t, i) => { t._planKbps = lastPlan.assignments[i]; });
  return lastPlan;
}

function updatePlanLabels() {
  if (!lastPlan) return;
  const byId = new Map(allTracks().map((t, i) => [t.id, lastPlan.assignments[i]]));
  // A disabled rung select (Auto) displays the bitrate the plan
  // will actually use, and tracks the plan as it changes. Enabled
  // selects (Exactly / Target / At least / At most) keep the
  // user's own value — it is their parameter, not a readout.
  document.querySelectorAll("#groups .brrung, #groupsMain .brrung").forEach((el) => {
    if (!el.disabled) return;
    const kbps = byId.get(Number(el.dataset.tid));
    if (kbps) el.value = String(kbps);
  });
}

function modeSummary() {
  if (settings.mode === "uniform") return "Fill (highest bitrate that fits)";
  if (settings.mode === "mixed") return `Mixed fill ${settings.minKbps}–${settings.maxKbps} kbps`;
  return `${settings.defaultKbps} kbps`;
}

function applySettingsToChrome() {
  // At rest the disc wears the disc-name default; mid-build the
  // stage owns the label (it shows the track being written).
  if (!building) discLabel = restingDiscLabel();
  discFormat = "ATRAC3+";
  if (enc) $("buildNote").innerHTML =
    `<small>Encoder ready: ATRAC3+ · ${modeSummary()}.</small>`;
  drawDisc();
}

// The output filename: the historical default unless the pattern
// setting is On. Tokens: {title} = the first non-empty group's
// name, falling back to the disc-name setting (Naming), then to
// "disc"; {date} = build date (YYYY-MM-DD). ".iso" is appended
// when the pattern doesn't end with it.
function outputFilename() {
  if (!settings.patternOn || !settings.pattern.trim()) return "atrac-disc.iso";
  const firstGroup = state.groups.find((g) => g.tracks.length > 0);
  const title = ((firstGroup && firstGroup.name) || discNameDefault() || "disc")
    .replace(/[\\/:*?"<>|]+/g, "_").trim() || "disc";
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  let name = settings.pattern.replaceAll("{title}", title).replaceAll("{date}", date).trim();
  if (!name) return "atrac-disc.iso";
  if (!/\.iso$/i.test(name)) name += ".iso";
  return name;
}

// ---------------- build progress (work units, never time) ----------------
// Encoding progress is frames encoded / total frames; authoring
// progress is payload bytes encrypted / total payload bytes. A
// track's ROW fills with Windows 7 green while it encodes, then
// Windows 7 blue while it authors; the thin line above the
// playlist window's bottom edge totals the current phase.
const ENC_GREEN = "rgba(110,182,64,0.50)";
const AUTH_BLUE = "rgba(64,132,214,0.50)";
const rowProgress = new Map(); // trackId -> {frac, color}
// A track has one row per library view (the main page's pane and
// the Playlist window's) — progress paints in both.
function rowElsFor(id) {
  return document.querySelectorAll(`tr[data-tid="${id}"]`);
}
function paintRow(tr, frac, color) {
  const rowRect = tr.getBoundingClientRect();
  if (!rowRect.width) return; // window hidden: state is kept, repainted on open
  for (const td of tr.children) {
    const r = td.getBoundingClientRect();
    if (!r.width) { td.style.background = ""; continue; }
    const a = (r.left - rowRect.left) / rowRect.width;
    const b = (r.right - rowRect.left) / rowRect.width;
    const local = Math.max(0, Math.min(1, (frac - a) / Math.max(b - a, 1e-6)));
    td.style.background = local > 0
      ? `linear-gradient(90deg, ${color} ${(local * 100).toFixed(1)}%, rgba(0,0,0,0) ${(local * 100).toFixed(1)}%)`
      : "";
  }
}
function setRowProgress(track, frac, color) {
  rowProgress.set(track.id, { frac, color });
  rowElsFor(track.id).forEach((tr) => paintRow(tr, frac, color));
}
function clearRowProgress(track, done) {
  rowProgress.delete(track.id);
  rowElsFor(track.id).forEach((tr) => {
    for (const td of tr.children) td.style.background = "";
    if (done) tr.classList.add("done");
  });
}
function repaintAllRows() {
  for (const [id, st] of rowProgress) {
    rowElsFor(id).forEach((tr) => paintRow(tr, st.frac, st.color));
  }
}

const phaseProgress = { totals: new Map(), done: new Map(), active: false };
function progressPhaseBegin(kind, totalsById) {
  phaseProgress.totals = new Map(totalsById);
  phaseProgress.done = new Map([...phaseProgress.totals.keys()].map((k) => [k, 0]));
  phaseProgress.active = true;
  const bar = $("overallProgress");
  if (bar) bar.dataset.phase = kind;
  drawOverall();
}
function progressPhaseTrack(id, doneUnits) {
  if (!phaseProgress.active) return;
  phaseProgress.done.set(id, doneUnits);
  drawOverall();
}
function drawOverall() {
  const fill = $("overallFill");
  if (!fill) return;
  let tot = 0, done = 0;
  for (const [id, t] of phaseProgress.totals) {
    tot += t;
    done += Math.min(phaseProgress.done.get(id) || 0, t);
  }
  fill.style.width = tot ? (100 * done / tot).toFixed(2) + "%" : "0%";
}
function progressPhaseEnd() {
  phaseProgress.active = false;
  const fill = $("overallFill");
  if (fill) fill.style.width = "0%";
}

// ---------------- encoder ----------------
const FRAME_SIZE = 376; // default rung: 64 kbps ATRAC3+ frame
let enc = null;
let desInitTried = false;

// Create an encoder context at a bitrate rung's frame size. The
// parameterized module (atrac3p_create2) is used when present;
// the historical create() covers the default rung on older
// modules. A non-default size on an old module is a hard error —
// never a silent 64 kbps encode.
function createEncodeContext(frameSize) {
  const fs = frameSize ?? FRAME_SIZE;
  if (enc._atrac3p_create2) {
    const ctx = enc._atrac3p_create2(2, fs);
    if (!ctx) throw new Error("encoder create failed (frame size " + fs + ")");
    return ctx;
  }
  if (fs !== FRAME_SIZE)
    throw new Error("encoder module cannot do frame size " + fs);
  const ctx = enc._atrac3p_create(2);
  if (!ctx) throw new Error("encoder create failed");
  return ctx;
}
window.Atrac3p({ locateFile: (p) => "encoder/" + p }).then((mod) => {
  enc = mod;
  $("buildNote").innerHTML = "<small>Encoder ready: 64 kbps ATRAC3+.</small>";
  refresh();
  applySettingsToChrome();
}).catch((e) => {
  $("buildNote").innerHTML = `<small class="err">Encoder failed to load: ${e.message}</small>`;
});

// Encode one track on the main thread. The PCM is fed in
// frame-aligned blocks and the encode is driven one 2048-sample
// step at a time (atrac3p_process), reporting frames encoded /
// total frames through onProgress — the stepped driver runs the
// exact engine-call sequence the whole-file flush runs, so the
// output is byte-identical (verified at every rung; see
// web-app-ui-results.md). On a module without the stepped API
// the historical whole-file call runs, with progress reported
// once at completion. Yields periodically so the page can
// repaint the progress it is reporting.
async function encodeTrack(pcm, perChannel, frameSize, onProgress) {
  const ctx = createEncodeContext(frameSize);
  const buf = enc._malloc(pcm.length * 2);
  try {
    enc.HEAP16.set(pcm, buf / 2);
    const FEED_BLOCK = 16384; // samples per channel per feed call
    for (let fed = 0; fed < perChannel; fed += FEED_BLOCK) {
      const n = Math.min(FEED_BLOCK, perChannel - fed);
      if (enc._atrac3p_encode(ctx, buf + fed * 4, n) !== 0)
        throw new Error("encode failed");
    }
    const framesTotal = Math.floor(perChannel / 2048) + 1;
    if (typeof enc._atrac3p_process === "function") {
      let steps = 0;
      for (;;) {
        const rc = enc._atrac3p_process(ctx);
        if (rc < 0) throw new Error("encode failed");
        if (onProgress) onProgress(enc._atrac3p_frames_ready(ctx), framesTotal);
        if (rc === 0) break;
        if (++steps % 48 === 0) await new Promise((r) => setTimeout(r, 0));
      }
    }
    const outLen = enc._atrac3p_flush(ctx);
    if (outLen < 0) throw new Error("encode failed");
    const frames = new Uint8Array(enc.HEAPU8.buffer, enc._atrac3p_output(ctx), outLen).slice();
    if (onProgress) {
      const actual = frames.length / (frameSize ?? FRAME_SIZE);
      onProgress(actual, actual);
    }
    return frames;
  } finally {
    enc._atrac3p_destroy(ctx);
    enc._free(buf);
  }
}

// ---------------- parallel encoding ----------------
// The build used to decode and encode strictly one track at a
// time on the main thread (GlitchedDot: "Make it use more than just one
// core", 2026-11-04). Now the encodes run in a pool of Web
// Workers -- one Wasm encoder instance each -- sized from the
// machine's thread count (navigator.hardwareConcurrency), and
// decodes run a few at a time (decodeAudioData does its work on
// the browser's own threads). Results are slotted back by track
// index, so the disc that gets authored is the same no matter
// how the work interleaves. If Workers or Wasm-in-a-worker fail
// for any reason, everything falls back to the serial path.
const MAX_DECODE_AHEAD = 2;   // extra runners beyond the workers
const MAX_DECODE_AT_ONCE = 3; // float PCM is the memory spike; cap it
// Pool size comes from Settings → Performance (Auto = all
// cores − 1; see resolveWorkerCount). The old fixed MAX_WORKERS
// ceiling is gone — Lola's Auto definition replaces it; the
// decode caps above stay as they were.
function poolSize() {
  return resolveWorkerCount(settings.encodeWorkers, navigator.hardwareConcurrency);
}
function makePool(n) {
  const pool = {
    workers: [], idle: [], queue: [], pending: new Map(),
    nextId: 1, dead: false, readyCount: 0,
  };
  pool.ready = new Promise((resolve, reject) => {
    pool._readyResolve = resolve; pool._readyReject = reject;
  });
  for (let i = 0; i < n; i++) {
    const w = new Worker("encoder/encode-worker.js");
    w.onmessage = (e) => {
      const d = e.data;
      if (d && d.type === "ready") {
        pool.readyCount++;
        if (pool.readyCount === n) pool._readyResolve();
        return;
      }
      if (d && d.type === "initError") {
        pool.dead = true;
        pool._readyReject(new Error(d.error || "encoder worker failed to start"));
        return;
      }
      if (d && d.type === "progress") {
        const p = pool.pending.get(d.id);
        if (p && p.onProgress) {
          try { p.onProgress(d.framesDone, d.framesTotal); } catch { /* display only */ }
        }
        return;
      }
      const p = pool.pending.get(d.id);
      if (!p) return;
      pool.pending.delete(d.id);
      pool.idle.push(w);
      if (d.ok) p.resolve(new Uint8Array(d.frames));
      else p.reject(new Error(d.error || "encode failed"));
      pumpPool(pool);
    };
    w.onerror = () => {
      if (pool.dead) return;
      pool.dead = true;
      pool._readyReject(new Error("encoder worker crashed"));
      for (const [, p] of pool.pending) p.reject(new Error("encoder worker crashed"));
      pool.pending.clear();
      for (const job of pool.queue.splice(0)) job.reject(new Error("encoder worker crashed"));
    };
    pool.workers.push(w);
    pool.idle.push(w);
  }
  return pool;
}
function pumpPool(pool) {
  while (pool.idle.length && pool.queue.length) {
    const w = pool.idle.pop();
    const job = pool.queue.shift();
    const id = pool.nextId++;
    pool.pending.set(id, job);
    // The PCM buffer is COPIED to the worker, not transferred, so
    // the main thread still holds it if the job has to fall back.
    w.postMessage({ id, pcm: job.pcmBuf, perChannel: job.perChannel, frameSize: job.frameSize });
  }
}
function poolEncode(pool, pcmBuf, perChannel, frameSize, onProgress) {
  return new Promise((resolve, reject) => {
    pool.queue.push({ pcmBuf, perChannel, frameSize, resolve, reject, onProgress });
    pumpPool(pool);
  });
}
async function encodeAll(jobs, discTracks, onDone, onProgress) {
  let pool = null;
  if (jobs.length > 1 && typeof Worker !== "undefined") {
    try {
      pool = makePool(poolSize());
      await Promise.race([
        pool.ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 15000)),
      ]);
      log(`Encoding in parallel: ${pool.workers.length} workers across ${navigator.hardwareConcurrency || "?"} threads.`);
    } catch (e) {
      if (pool) for (const w of pool.workers) w.terminate();
      pool = null;
      log("Parallel encoding unavailable — encoding on the main thread instead.");
    }
  }
  // A small semaphore keeps concurrent decodes (the memory spike)
  // bounded, however many runners there are.
  let decodeSlots = MAX_DECODE_AT_ONCE;
  const decodeWaiters = [];
  const acquireDecode = () => new Promise((res) => {
    if (decodeSlots > 0) { decodeSlots--; res(); }
    else decodeWaiters.push(res);
  });
  const releaseDecode = () => {
    const next = decodeWaiters.shift();
    if (next) next(); else decodeSlots++;
  };
  const encodeOne = async (track) => {
    await acquireDecode();
    let pcm;
    try {
      const tbytes = new Uint8Array(await track.file.arrayBuffer());
      let tbuf;
      try {
        tbuf = await actx.decodeAudioData(tbytes.buffer.slice(0));
      } catch (e2) {
        throw new Error(`Could not decode "${track.title || track.name}"`);
      }
      track.samples = tbuf.length;
      pcm = toInt16(tbuf);
    } finally {
      releaseDecode();
    }
    const frameSize = track.frameSize ?? FRAME_SIZE;
    const report = onProgress
      ? (framesDone, framesTotal) => onProgress(track, framesDone, framesTotal)
      : undefined;
    if (pool && !pool.dead) {
      try { return await poolEncode(pool, pcm.buffer, track.samples, frameSize, report); }
      catch (e) { /* fall through: encode this one on the main thread */ }
    }
    return encodeTrack(pcm, track.samples, frameSize, report);
  };
  const limit = pool ? pool.workers.length + MAX_DECODE_AHEAD : 1;
  let idx = 0;
  const run = async () => {
    while (true) {
      const i = idx++;
      if (i >= jobs.length) return;
      const track = jobs[i];
      log(`Encoding “${track.title || track.name}”…`);
      discLabel = track.title || track.name;
      drawDisc();
      stageChip(track.title || track.name, i + 1);
      const frames = await encodeOne(track);
      discTracks[i] = {
        frames, title: track.title, artist: track.artist, album: track.album,
        frameSize: track.frameSize ?? FRAME_SIZE,
      };
      onDone(track, frames);
    }
  };
  try {
    await Promise.all(
      Array.from({ length: Math.min(limit, jobs.length) }, run));
  } finally {
    if (pool) for (const w of pool.workers) w.terminate();
  }
}

// ---------------- audio ----------------
const actx = new OfflineAudioContext(2, 44100, 44100);

// Duration from the media metadata alone -- no PCM decode. The
// build only needs samples for its capacity estimate at this
// point; the real sample count is known when the track is decoded
// during the build itself.
function fileDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const a = new Audio();
    a.preload = "metadata";
    a.onloadedmetadata = () => {
      const d = a.duration;
      URL.revokeObjectURL(url);
      resolve(isFinite(d) ? d : 0);
    };
    a.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
    a.src = url;
  });
}

async function addFile(file, group) {
  if (!group) {
    // Bare files land in the last group — or, in a fresh app with
    // no groups yet, their arrival creates the first one (named
    // from the Naming base). No group exists before music does.
    group = state.groups[state.groups.length - 1];
    if (!group) {
      group = { name: groupNameFor(state.groups.length + 1), tracks: [] };
      state.groups.push(group);
    }
  }
  const track = {
    id: nextId++, name: file.name, title: "", artist: "", album: "",
    file, samples: 0, error: null,
  };
  group.tracks.push(track);
  render();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    Object.assign(track, tagsFor(bytes, file.name));
    // Do NOT decode the audio here. Decoding a whole folder up
    // front keeps every track's PCM in memory at once -- a 200 MB
    // folder of MP3s is ~2.4 GB of float PCM -- and Safari kills
    // the tab (GlitchedDot's crash report, 2026-11-04). The File handle
    // is nearly free: the bytes stay out of the heap until the
    // build decodes one track at a time.
    const dur = await fileDuration(file);
    if (dur > 0) {
      track.samples = Math.round(dur * 44100);
    } else {
      // No metadata duration (odd format): decode once just to
      // count the samples, then let the PCM go.
      const buf = await actx.decodeAudioData(bytes.buffer.slice(0));
      track.samples = buf.length;
    }
  } catch (e) {
    track.error = "could not decode this file";
  }
  render();
  refresh();
}

function toInt16(buffer) {
  const n = buffer.length;
  const L = buffer.getChannelData(0);
  const R = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : L;
  const out = new Int16Array(n * 2);
  const clamp = (v) => Math.max(-32768, Math.min(32767, v));
  for (let i = 0; i < n; i++) {
    out[2 * i] = clamp(Math.round(L[i] * 32768));
    out[2 * i + 1] = clamp(Math.round(R[i] * 32768));
  }
  return out;
}

// ---------------- rendering ----------------
let dragSrc = null; // {gi, ti} of the track row being dragged
// Column widths for Title/Artist/Album, in percent of the table
// (GlitchedDot, 2026-11-05: adjustable columns). Shared by every group
// table and remembered between visits.
let colFrac = [36, 25, 21];
try {
  const s = JSON.parse(localStorage.getItem("atrac-col-widths"));
  if (Array.isArray(s) && s.length === 3 && s.every((n) => n > 0)) colFrac = s;
} catch {}
function startColResize(e, fi, table) {
  e.preventDefault();
  const startX = e.clientX;
  const startFrac = colFrac[fi];
  const tw = table.clientWidth || 1;
  const move = (ev) => {
    const nf = Math.max(8, Math.min(70, startFrac + (ev.clientX - startX) / tw * 100));
    colFrac[fi] = nf;
    document.querySelectorAll("#groups table, #groupsMain table").forEach((t) => {
      const col = t.querySelectorAll("col")[fi + 1];
      if (col) col.style.width = nf + "%";
    });
  };
  const up = () => {
    document.removeEventListener("mousemove", move);
    document.removeEventListener("mouseup", up);
    try { localStorage.setItem("atrac-col-widths", JSON.stringify(colFrac)); } catch {}
  };
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
}
function fmtDur(samples) {
  if (!samples) return "…";
  const s = Math.round(samples / 44100);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// The library renders into TWO live views of the same
// state.groups model: the main page's pane (#groupsMain) and the
// Playlist window's (#groups). One renderer, two targets — every
// handler below closes over the shared state objects, so an edit,
// drag, or plan change made in either view is rendered into both
// by the render()/refresh() that follows it.
//
// Corrections round 2: the views must MIRROR, and round 1 left
// three handlers that wrote state and called only refresh() —
// which repaints plan labels and the meter in both views but
// never rebuilds the controls, so the OTHER view's selects and
// fields kept showing their pre-edit values (Lola's screenshot:
// main pane "Auto", Playlist window "Exactly", same tracks).
// The rule now: state first, then a full dual render — except
// for the text fields, where a re-render on commit would
// destroy the field mid-gesture (a click landing during the
// blur would hit a rebuilt row and be swallowed). Those write
// state on every keystroke and mirror the value into the twin
// field directly, which is the same end state by construction.
function twinEls(el) {
  if (el.dataset.gname !== undefined)
    return document.querySelectorAll(`input[data-gname="${el.dataset.gname}"]`);
  if (el.dataset.tfield !== undefined)
    return document.querySelectorAll(
      `input[data-tfield="${el.dataset.tfield}"][data-tid="${el.dataset.tid}"]`);
  return [el];
}
function mirrorField(el) {
  twinEls(el).forEach((t) => { if (t !== el) t.value = el.value; });
}
function render() {
  renderInto($("groups"));
  const main = $("groupsMain");
  if (main) renderInto(main);
  repaintAllRows();
}

function renderInto(wrap) {
  wrap.innerHTML = "";
  state.groups.forEach((group, gi) => {
    const div = document.createElement("div");
    div.className = "group";
    const h = document.createElement("h3");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.value = group.name;
    nameInput.dataset.gname = gi;
    nameInput.addEventListener("input", () => { group.name = nameInput.value; mirrorField(nameInput); });
    nameInput.addEventListener("change", () => { group.name = nameInput.value; mirrorField(nameInput); refresh(); });
    if (group.imported) nameInput.disabled = true;
    h.append("Group: ", nameInput);
    if (state.groups.length > 1 && !group.imported) {
      const del = document.createElement("button");
      del.textContent = "Remove group";
      del.addEventListener("click", () => {
        const dest = state.groups[gi === 0 ? 1 : gi - 1];
        dest.tracks.push(...group.tracks);
        state.groups.splice(gi, 1);
        render(); refresh();
      });
      h.append(" ", del);
    }
    div.appendChild(h);

    const table = document.createElement("table");
    const colgroup = document.createElement("colgroup");
    ["26px", colFrac[0] + "%", colFrac[1] + "%", colFrac[2] + "%", "54px", "178px", "auto"]
      .forEach((w) => {
        const c = document.createElement("col");
        c.style.width = w;
        colgroup.appendChild(c);
      });
    table.appendChild(colgroup);
    const head = document.createElement("tr");
    head.innerHTML = "<th></th><th>Title</th><th>Artist</th><th>Album</th><th></th><th>Bitrate</th><th></th>";
    table.appendChild(head);
    head.querySelectorAll("th").forEach((th, ci) => {
      if (ci < 1 || ci > 3) return; // Title/Artist/Album only
      const grip = document.createElement("span");
      grip.className = "colgrip";
      grip.title = "Drag to resize the column";
      grip.addEventListener("mousedown", (e) => startColResize(e, ci - 1, table));
      th.appendChild(grip);
    });
    group.tracks.forEach((track, ti) => {
      const tr = document.createElement("tr");
      tr.dataset.tid = track.id;
      const grip = document.createElement("td");
      grip.className = "grip";
      grip.textContent = track.imported ? "" : "⠿";
      grip.title = track.imported ? "" : "Drag to rearrange";
      tr.appendChild(grip);
      for (const key of ["title", "artist", "album"]) {
        const td = document.createElement("td");
        const input = document.createElement("input");
        input.type = "text";
        input.value = track[key];
        input.dataset.tid = track.id;
        input.dataset.tfield = key;
        if (track.imported) input.disabled = true;
        input.addEventListener("input", () => { track[key] = input.value; mirrorField(input); });
        input.addEventListener("change", () => { track[key] = input.value; mirrorField(input); refresh(); });
        td.appendChild(input);
        tr.appendChild(td);
      }
      const dur = document.createElement("td");
      dur.className = "dur";
      dur.textContent = track.error ? "⚠ " + track.error : fmtDur(track.samples);
      tr.appendChild(dur);
      // Per-track bitrate control (fill design): Auto rides the
      // disc; Target / At least / At most refine a Mixed fill;
      // Exactly pins the rung, over the disc range too. In the
      // Default and Uniform modes only Auto and Exactly apply,
      // so those are the options offered there (a stored Target /
      // Floor / Ceiling is kept and returns in Mixed mode).
      const br = document.createElement("td");
      br.className = "brcell";
      if (!track.imported) {
        const cur = track.bitrate ?? { mode: "auto" };
        const modeSel = document.createElement("select");
        modeSel.className = "brmode";
        const modeOptions = settings.mode === "mixed"
          ? [["auto", "Auto"], ["target", "Target"], ["floor", "At least"],
             ["ceiling", "At most"], ["pin", "Exactly"]]
          : [["auto", "Auto"], ["pin", "Exactly"]];
        for (const [v, label] of modeOptions) {
          const o = document.createElement("option");
          o.value = v; o.textContent = label;
          modeSel.appendChild(o);
        }
        modeSel.value = modeOptions.some(([v]) => v === cur.mode) ? cur.mode : "auto";
        modeSel.title = "Bitrate control for this track";
        const rungSel = document.createElement("select");
        rungSel.className = "brrung";
        for (const kbps of LADDER_KBPS) {
          const o = document.createElement("option");
          o.value = kbps; o.textContent = kbps + "k";
          rungSel.appendChild(o);
        }
        rungSel.dataset.tid = track.id;
        rungSel.disabled = modeSel.value === "auto";
        // On Auto the greyed select is a readout: it shows the
        // planned bitrate (updatePlanLabels keeps it current).
        // Anything else shows the track's own stored rung.
        if (rungSel.disabled && lastPlan) {
          const idx = allTracks().indexOf(track);
          rungSel.value = String((idx >= 0 && lastPlan.assignments[idx]) || cur.kbps || 192);
        } else {
          rungSel.value = String(cur.kbps ?? 192);
        }
        rungSel.title = "Bitrate rung";
        const applyBr = () => {
          track.bitrate = { mode: modeSel.value, kbps: Number(rungSel.value) };
          // Full dual render: both views' mode/rung selects and
          // rung disabled flags are rebuilt from state. (Round 1
          // set the disabled flag only on the touched view's
          // select and refreshed labels — the twin kept its old
          // mode. That was the visible non-sync.)
          render(); refresh();
        };
        modeSel.addEventListener("change", applyBr);
        rungSel.addEventListener("change", applyBr);
        const meta = document.createElement("div");
        meta.className = "brmeta";
        const doneMark = document.createElement("span");
        doneMark.className = "donemark";
        doneMark.textContent = "✓";
        meta.append(doneMark);
        br.append(modeSel, rungSel, meta);
      }
      tr.appendChild(br);
      const ctl = document.createElement("td");
      ctl.className = "trackbtns";
      const mkBtn = (label, title, fn) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.title = title;
        b.addEventListener("click", fn);
        return b;
      };
      ctl.append(
        mkBtn("↑", "Move up", () => { if (ti > 0) { [group.tracks[ti - 1], group.tracks[ti]] = [group.tracks[ti], group.tracks[ti - 1]]; render(); refresh(); } }),
        mkBtn("↓", "Move down", () => { if (ti < group.tracks.length - 1) { [group.tracks[ti + 1], group.tracks[ti]] = [group.tracks[ti], group.tracks[ti + 1]]; render(); refresh(); } }),
      );
      // Moving between groups is drag-and-drop now (below) —
      // the old move-via-dropdown is gone, per the window spec.
      ctl.append(mkBtn("✕", "Remove track", () => { group.tracks.splice(ti, 1); render(); refresh(); }));
      if (track.imported) ctl.innerHTML = ""; // read-only row: no buttons
      tr.appendChild(ctl);
      // Drag to rearrange within the group (GlitchedDot, 2026-11-05).
      // Only the grip arms dragging, so the text fields stay
      // selectable the rest of the time.
      grip.addEventListener("mousedown", () => { if (!track.imported) tr.draggable = true; });
      tr.addEventListener("dragstart", (e) => {
        dragSrc = { gi, ti };
        tr.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", "track"); } catch {}
      });
      tr.addEventListener("dragend", () => {
        tr.draggable = false;
        dragSrc = null;
        document.querySelectorAll(".dragging, .drop-before, .drop-after, .drop-end")
          .forEach((r) => r.classList.remove("dragging", "drop-before", "drop-after", "drop-end"));
      });
      // Drag to rearrange within the group OR move to another
      // group: dropping on a row inserts before/after it in that
      // row's group, whichever group that is.
      tr.addEventListener("dragover", (e) => {
        if (!dragSrc || (dragSrc.gi === gi && dragSrc.ti === ti)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const r = tr.getBoundingClientRect();
        const after = (e.clientY - r.top) > r.height / 2;
        tr.classList.toggle("drop-after", after);
        tr.classList.toggle("drop-before", !after);
      });
      tr.addEventListener("dragleave", () =>
        tr.classList.remove("drop-before", "drop-after"));
      tr.addEventListener("drop", (e) => {
        if (!dragSrc) return;
        e.preventDefault();
        e.stopPropagation();
        const r = tr.getBoundingClientRect();
        const after = (e.clientY - r.top) > r.height / 2;
        const srcGroup = state.groups[dragSrc.gi];
        const [moved] = srcGroup.tracks.splice(dragSrc.ti, 1);
        let to = ti + (after ? 1 : 0);
        if (srcGroup === group && dragSrc.ti < to) to--;
        group.tracks.splice(to, 0, moved);
        dragSrc = null;
        render(); refresh();
      });
      table.appendChild(tr);
    });
    div.appendChild(table);
    // Dropping on a group away from its rows (its header, its
    // empty table, the space below the last track) appends the
    // track to that group — how a track lands in an empty group.
    div.addEventListener("dragover", (e) => {
      if (!dragSrc || group.imported) return;
      if (e.target.closest("tr")) { div.classList.remove("drop-end"); return; }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      div.classList.add("drop-end");
    });
    div.addEventListener("dragleave", (e) => {
      if (!div.contains(e.relatedTarget)) div.classList.remove("drop-end");
    });
    div.addEventListener("drop", (e) => {
      if (!dragSrc || e.target.closest("tr")) return;
      e.preventDefault();
      const srcGroup = state.groups[dragSrc.gi];
      const [moved] = srcGroup.tracks.splice(dragSrc.ti, 1);
      group.tracks.push(moved);
      dragSrc = null;
      div.classList.remove("drop-end");
      render(); refresh();
    });
    wrap.appendChild(div);
  });
}

// ---------------- capacity meter ----------------
function estimatedSizes() {
  const sizes = new Map();
  const tracks = allTracks();
  const p = lastPlan ?? computePlan();
  tracks.forEach((t, i) => {
    const frames = t.samples ? Math.floor(t.samples / 2048) + 1 : 0;
    sizes.set(`/HIFI/TRK${(i + 1).toString(16).toUpperCase().padStart(5, "0")}.ATP`,
      frames * frameSizeOf(p.assignments[i] ?? 64) + 1120);
  });
  sizes.set("/TRACK.NDB", writeNdb(tracks.map((t) => t.title)).length);
  sizes.set("/ALBUM.NDB", writeNdb(tracks.map((t) => t.album)).length);
  sizes.set("/ARTIST.NDB", writeNdb(tracks.map((t) => t.artist)).length);
  sizes.set("/GROUP.NDB", writeNdb(state.groups.filter((g) => g.tracks.length).map((g) => g.name)).length);
  sizes.set("/PLLIST.NDB", 256);
  sizes.set("/TOC00000.STI", 0x900 + 16 * tracks.length);
  sizes.set("/TOC00001.STI", 2176);
  sizes.set("/0001000E.STK", 172);
  return sizes;
}

// ---------------- cleaned-tag export ----------------
// (GlitchedDot, 2026-11-05) One click downloads a .zip of COPIES of the
// current tracks: each MP3 with every trace of ID3v2 removed --
// all frames, album art included -- and a fresh ID3v1.1 tag
// written from the fields as they stand in the app, edits
// included. Files land in folders named for their group. A web
// page cannot modify the originals, and never would: copies only.
$("cleanExport").addEventListener("click", async () => {
  const btn = $("cleanExport");
  btn.disabled = true;
  try {
    const entries = [];
    const usedNames = new Set();
    let cleaned = 0, artGone = 0, passed = 0;
    for (const g of state.groups) {
      const folder = (g.name || "Group").replace(/[\\/:*?"<>|]/g, "_");
      let n = 0;
      for (const t of g.tracks) {
        n++;
        if (!t.file) continue;
        const bytes = new Uint8Array(await t.file.arrayBuffer());
        let data = bytes;
        if (/\.mp3$/i.test(t.name)) {
          const r = cleanMp3(bytes, {
            title: t.title, artist: t.artist, album: t.album, track: n,
          });
          data = r.data;
          cleaned++;
          if (r.hadArt) artGone++;
          log(`${t.name}: ${r.stripped
            ? "ID3v2 stripped" + (r.hadArt ? " (album art removed)" : "")
            : "no ID3v2 found"} — ID3v1.1 written.`);
        } else {
          passed++;
          log(`${t.name}: not an MP3 — copied unchanged.`);
        }
        let arc = `${folder}/${t.name}`;
        if (usedNames.has(arc.toLowerCase()))
          arc = `${folder}/${n}-${t.name}`;
        usedNames.add(arc.toLowerCase());
        entries.push({ name: arc, data });
      }
    }
    const blob = new Blob([makeZip(entries)], { type: "application/zip" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "cleaned-tags.zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    log(`Cleaned export done: ${cleaned} MP3${cleaned === 1 ? "" : "s"} retagged to ID3v1.1 only` +
      (artGone ? `, album art removed from ${artGone}` : "") +
      (passed ? `, ${passed} file${passed === 1 ? "" : "s"} copied unchanged` : "") +
      `. Your originals were not touched.`);
  } catch (err) {
    log(`Cleaned export failed: ${err.message}`);
  } finally {
    refresh();
  }
});

// ---------------- import ISO ----------------
// (GlitchedDot, 2026-11-05 — “gravely important”) Open an ISO made
// earlier — by WrightDisc or by SonicStage — and see exactly what
// is on it: its groups and tracks, with the names the player
// shows. An authored disc is finished, so the tracks come in
// read-only: no renaming, no rearranging, no removing. In the
// native apps this same import feeds the burner; here it is how
// you check a disc before it ever meets a blank.
$("importIso").addEventListener("click", () => $("isoPicker").click());
$("isoPicker").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const disc = parseAtracDisc(bytes);
    state.groups = disc.groups.map((g) => ({
      name: g.name,
      imported: true,
      tracks: g.tracks.map((t) => ({
        id: nextId++,
        name: t.title || "Track",
        title: t.title, artist: t.artist, album: t.album,
        file: null, samples: t.seconds * 44100, error: null,
        imported: true, size: t.size,
      })),
    }));
    state.imported = { name: file.name, size: file.size };
    render();
    refresh();
    log(`Imported “${file.name}”: ${disc.trackCount} track${disc.trackCount === 1 ? "" : "s"} ` +
      `in ${disc.groups.length} group${disc.groups.length === 1 ? "" : "s"}, ` +
      `${(file.size / 1e6).toFixed(0)} MB.`);
    log("This disc is already authored — its tracks are read-only. " +
      "Clear the imported disc to start a new one.");
  } catch (err) {
    log(`Import failed: ${err.message}`);
  }
});
$("clearImport").addEventListener("click", () => {
  state.imported = null;
  state.groups = [];
  render();
  refresh();
  log("Imported disc cleared.");
});

function refresh() {
  computePlan();
  updatePlanLabels();
  const tracks = allTracks();
  const blank = blankSectors();
  let sectors = 0;
  try { sectors = isoSectorCount(estimatedSizes()); } catch { sectors = 0; }
  const used = sectors + SESSION_OVERHEAD_SECTORS;
  const pct = Math.min(100, (used / blank) * 100);
  $("meter").style.width = pct + "%";
  $("meter").className = used > blank ? "full" : "";
  $("meterText").textContent =
    `${tracks.length} track${tracks.length === 1 ? "" : "s"} · ` +
    `${(used * 2048 / 1e6).toFixed(0)} MB of ${(blank * 2048 / 1e6).toFixed(0)} MB` +
    (used > blank ? " — over capacity!" : "");
  // With a disc imported, the big button means "burn THIS ISO" —
  // possible only where a burn bridge exists (the native apps).
  // In a browser it stays greyed: a browser cannot burn.
  const burnBridge = !!(window.webkit && window.webkit.messageHandlers &&
                        window.webkit.messageHandlers.burnIso);
  $("build").disabled = state.imported
    ? !burnBridge
    : (!enc || tracks.length === 0 || tracks.some((t) => t.error || !t.file));
  const ce = $("cleanExport");
  if (ce) ce.disabled = tracks.length === 0 || tracks.some((t) => t.error || !t.file);
  const nowInfo = $("nowInfo");
  if (nowInfo) {
    if (tracks.length === 0) {
      nowInfo.textContent = "WrightDisc";
    } else {
      const secs = Math.round(tracks.reduce((a, t) => a + t.samples, 0) / 44100);
      const hh = String(Math.floor(secs / 3600)).padStart(2, "0");
      const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, "0");
      const ss = String(secs % 60).padStart(2, "0");
      nowInfo.textContent =
        `${tracks.length} Track${tracks.length === 1 ? "" : "s"} / ${hh}:${mm}:${ss}`;
    }
  }
  const gCount = state.groups.filter((x) => x.tracks.length > 0).length;
  const libText = tracks.length ? `${gCount} group${gCount === 1 ? "" : "s"}` : "";
  for (const id of ["libInfo", "libInfoMain"]) {
    const el = $(id);
    if (el) el.textContent = libText;
  }
  const ci = $("clearImport");
  if (ci) ci.hidden = !state.imported;
  if (state.imported) {
    $("meter").style.width = "100%";
    $("meter").className = "";
    $("meterText").textContent =
      `Imported disc “${state.imported.name}” — ${tracks.length} track${tracks.length === 1 ? "" : "s"} · ` +
      `${(state.imported.size / 1e6).toFixed(0)} MB (the ISO itself)`;
  }
}

// ---------------- build checkpoints (interrupted-build resume) ----------------
// A build's expensive half is the encoding: minutes of Wasm work
// whose only product is the per-track frames, held in page memory.
// If the tab dies at the encode→author transition — the memory
// peak, all frames held plus the ISO assembly — the whole run
// used to be lost (it happened to Lola on 2026-11-25, 27 tracks
// in). So a build now checkpoints itself into IndexedDB as it
// goes: a meta record at build start (everything authoring needs
// except the original files), then each track's frames the
// moment that track finishes encoding. On the next load a
// complete checkpoint is offered as a resume: only the authoring
// half runs, from the stored frames, with a fresh discId/IVs as
// any attempt gets. Checkpointing is strictly best-effort: any
// IndexedDB failure (quota, private mode, blocked) logs one line
// and the build carries on exactly as before — it can never
// break a build, and the only cost is the structured clone
// IndexedDB itself makes of each track's frames on write.
const CKPT_DB_NAME = "wrightdisc-checkpoints";
const CKPT_STORE = "builds";
const CKPT_MAX_AGE_MS = 24 * 3600 * 1000;
let ckptDb = null;
let ckptDbDead = false;
let ckptWarned = false;

function ckptOpenDb() {
  if (ckptDb) return Promise.resolve(ckptDb);
  if (ckptDbDead || typeof indexedDB === "undefined")
    return Promise.resolve(null);
  return new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(CKPT_DB_NAME, 1);
    } catch (e) {
      ckptDbDead = true;
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(CKPT_STORE))
        req.result.createObjectStore(CKPT_STORE);
    };
    req.onsuccess = () => { ckptDb = req.result; resolve(ckptDb); };
    req.onerror = () => { ckptDbDead = true; resolve(null); };
  });
}

async function ckptRun(mode, fn) {
  const db = await ckptOpenDb();
  if (!db) throw new Error("IndexedDB unavailable");
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(CKPT_STORE, mode);
    } catch (e) {
      reject(e);
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("checkpoint write failed"));
    tx.onabort = () => reject(tx.error || new Error("checkpoint write aborted"));
    fn(tx.objectStore(CKPT_STORE));
  });
}

function ckptWarn(e) {
  if (ckptWarned) return;
  ckptWarned = true;
  log(`Note: build checkpointing is unavailable (${(e && e.message) || e}) — ` +
    `if this page is interrupted, the build can't be resumed.`);
}

// Build start: replace any older checkpoint with this build's
// meta record. Fire-and-forget.
function ckptBegin(meta) {
  ckptRun("readwrite", (store) => {
    store.clear();
    store.put(meta, "meta");
  }).catch(ckptWarn);
}

// One track's frames, the moment it finishes encoding. The same
// buffer the build itself holds — no copy beyond the structured
// clone IndexedDB inherently makes. Fire-and-forget.
function ckptSaveTrack(index, frames) {
  ckptRun("readwrite", (store) => {
    store.put(frames, "track:" + index);
  }).catch(ckptWarn);
}

async function ckptLoad() {
  const db = await ckptOpenDb();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(CKPT_STORE, "readonly");
    } catch (e) {
      reject(e);
      return;
    }
    const store = tx.objectStore(CKPT_STORE);
    const keysReq = store.getAllKeys();
    const valsReq = store.getAll();
    tx.oncomplete = () => {
      const byKey = new Map();
      keysReq.result.forEach((k, i) => byKey.set(k, valsReq.result[i]));
      const meta = byKey.get("meta");
      if (!meta) { resolve(null); return; }
      const frames = [];
      for (let i = 0; i < (meta.totalTracks || 0); i++) {
        const f = byKey.get("track:" + i);
        frames.push(f instanceof Uint8Array ? f : null);
      }
      resolve({ meta, frames });
    };
    tx.onerror = () => reject(tx.error || new Error("checkpoint read failed"));
    tx.onabort = () => reject(tx.error || new Error("checkpoint read aborted"));
  });
}

// Never throws: clearing is housekeeping, not build logic.
async function ckptClear() {
  try {
    await ckptRun("readwrite", (store) => { store.clear(); });
  } catch (e) { /* best-effort */ }
}

// ---------------- authoring (shared by build and resume) ----------------
// The authoring half of a build, from "Authoring the disc…"
// through the download and the Done logging. Used by the Build
// ISO handler (discTracks fresh from the encoder, jobs = the
// library tracks they came from) and by checkpoint resume
// (discTracks rebuilt from stored frames, jobs = null: there are
// no library rows on a fresh page, so row progress is skipped
// and the overall line is fed with positional ids instead).
// Inputs are identical either way, so the ISO is the same disc
// the uninterrupted build would have made — discId/IVs are
// freshly random per attempt, as they always were.
async function authorAndDownload(discTracks, groupRanges, capacitySectors, jobs, filename) {
  if (stageStatus) stageStatus.textContent = "Finishing the disc…";
  setBurn(0.99);
  log("Authoring the disc…");
  await new Promise((r) => setTimeout(r, 10));
  const discId = crypto.getRandomValues(new Uint8Array(16));
  const ivs = discTracks.map(() => crypto.getRandomValues(new Uint8Array(8)));
  const discOpts = {
    tracks: discTracks,
    groups: groupRanges,
    discId,
    ivs,
    capacitySectors,
    timestamp: { ms: Date.now(), tzOffsetMinutes: -new Date().getTimezoneOffset() },
  };
  // Authoring progress: payload bytes encrypted per track,
  // reported by the chunked encryption in both the worker pool
  // and the serial fallback (byte-identical either way). A
  // track whose authoring completes returns to a normal row
  // with a done mark.
  progressPhaseBegin("auth",
    discTracks.map((dt, i) => [jobs ? jobs[i].id : -(i + 1), dt.frames.length]));
  discOpts.onTrackProgress = (i, done, total) => {
    const t = jobs ? jobs[i] : null;
    if (t) {
      setRowProgress(t, total ? done / total : 0, AUTH_BLUE);
      progressPhaseTrack(t.id, done);
      if (done >= total) clearRowProgress(t, true);
    } else {
      progressPhaseTrack(-(i + 1), done);
      if (stageStatus)
        stageStatus.textContent = `Authoring — track ${i + 1} of ${discTracks.length}…`;
    }
  };
  // Author in parallel when possible: the per-track encryption
  // runs in a worker pool (byte-identical output), and any
  // worker failure falls back to the serial buildDisc.
  let disc;
  try {
    const authorWorkers = Math.min(
      resolveWorkerCount(settings.authorWorkers, navigator.hardwareConcurrency),
      discTracks.length);
    disc = await buildDiscParallel(discOpts, {
      workers: authorWorkers,
      onProgress: (i, done, total) => discOpts.onTrackProgress(i, done, total),
    });
  } catch (e) {
    if (!e || !e.workerFailure) throw e;
    log("Parallel authoring unavailable — authoring on the main thread instead.");
    disc = buildDisc(discOpts);
  }
  const { iso, stats } = disc;
  const blob = new Blob([iso], { type: "application/octet-stream" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  log(`Done: ${stats.trackCount} tracks, ${(stats.isoBytes / 1e6).toFixed(1)} MB ISO downloaded.`);
  log("Burn the ISO as a plain single-session disc image.");
  setBurn(1);
  if (stageStatus) stageStatus.textContent = "Your disc is ready — the ISO has downloaded. 💿";
  stageFinish(true);
}

// ---------------- interrupted-build offer ----------------
function hideResumeOffer() {
  const row = $("resumeRow");
  if (row) row.hidden = true;
}

// At load: if a checkpoint survived, offer it. A complete one
// (every track's frames present) can resume; a partial one can
// only be discarded — re-encoding the missing tracks is out of
// scope. Checkpoints older than 24h, and malformed ones, are
// deleted silently.
async function checkCheckpointOffer() {
  let loaded = null;
  try {
    loaded = await ckptLoad();
  } catch (e) {
    return; // unreadable checkpoint store: nothing to offer
  }
  if (!loaded) return;
  const { meta, frames } = loaded;
  const valid = meta && typeof meta.startedAt === "number" &&
    Array.isArray(meta.tracks) && meta.tracks.length > 0 &&
    meta.tracks.length === meta.totalTracks &&
    Array.isArray(meta.groups) && typeof meta.capacitySectors === "number";
  if (!valid) { await ckptClear(); return; }
  if (Date.now() - meta.startedAt > CKPT_MAX_AGE_MS) {
    await ckptClear();
    return;
  }
  const row = $("resumeRow");
  const resumeBtn = $("resumeBuild");
  const discardBtn = $("discardBuild");
  if (!row || !resumeBtn || !discardBtn) return;
  const present = frames.filter(Boolean).length;
  const when = new Date(meta.startedAt).toLocaleString();
  if (present === meta.totalTracks) {
    log(`An interrupted build was found — ${meta.totalTracks} tracks, encoded and ready ` +
      `(started ${when}). Resume it to author and download the ISO; nothing needs re-encoding.`);
    resumeBtn.textContent =
      `Resume interrupted build (${meta.totalTracks} tracks, encoded and ready)`;
    resumeBtn.hidden = false;
  } else {
    log(`An interrupted build was found (started ${when}), but only ${present} of ` +
      `${meta.totalTracks} tracks finished encoding — it can't be resumed without ` +
      `re-encoding the rest. You can discard it below.`);
    resumeBtn.hidden = true;
  }
  discardBtn.hidden = false;
  row.hidden = false;
}

async function resumeCheckpoint() {
  let loaded = null;
  try {
    loaded = await ckptLoad();
  } catch (e) { /* handled as incomplete below */ }
  if (!loaded || loaded.frames.some((f) => !f)) {
    log("That checkpoint is no longer complete — it can't be resumed.", "err");
    checkCheckpointOffer();
    return;
  }
  const { meta, frames } = loaded;
  hideResumeOffer();
  clearLog();
  log(`Resuming the interrupted build — authoring ${meta.totalTracks} tracks ` +
    `from the checkpoint, no re-encoding.`);
  $("build").disabled = true;
  building = true;
  try {
    await stageLoad();
    // The same one-time Wasm DES install the build path performs.
    if (!desInitTried) {
      desInitTried = true;
      if (await initDesFast()) {
        setDesImpl(desFastImpl);
        log("Fast cipher ready (Wasm DES).");
      }
    }
    const discTracks = meta.tracks.map((m, i) => ({
      frames: frames[i], title: m.title, artist: m.artist, album: m.album,
      frameSize: m.frameSize,
    }));
    await authorAndDownload(discTracks, meta.groups, meta.capacitySectors,
      null, meta.outputName || outputFilename());
    await ckptClear();
  } catch (e) {
    log("Resume failed: " + e.message, "err");
    if (stageStatus) stageStatus.textContent = "Something went wrong — see the log below.";
    stageFinish(false);
    checkCheckpointOffer(); // the checkpoint is kept — offer it again
  } finally {
    building = false;
    progressPhaseEnd();
    refresh();
  }
}
$("resumeBuild").addEventListener("click", resumeCheckpoint);
$("discardBuild").addEventListener("click", async () => {
  hideResumeOffer();
  await ckptClear();
  log("Interrupted build discarded.");
});

// ---------------- build ----------------
$("build").addEventListener("click", async () => {
  if (state.imported) {
    // Burn Disc with an imported ISO: burn THAT file. The shell
    // holds its path (it ran the picker); the page just asks.
    if (window.webkit && window.webkit.messageHandlers &&
        window.webkit.messageHandlers.burnIso) {
      window.webkit.messageHandlers.burnIso.postMessage({ action: "burnImported" });
      log("Burning the imported ISO — the app handles the burn from here.");
    }
    return;
  }
  clearLog();
  hideResumeOffer();
  $("build").disabled = true;
  building = true;
  try {
    // Capacity gate, up front: if the planner can't fit this
    // playlist on the blank even at its lowest settings, refuse
    // before any encoding work happens.
    const planNow = computePlan();
    if (!planNow.fits) {
      log(`Even at the lowest settings this playlist needs ` +
        `${planNow.usedSectors.toLocaleString("en-US")} sectors, but the blank ` +
        `holds ${blankSectors().toLocaleString("en-US")}. ` +
        `Remove tracks or pick a bigger blank.`, "err");
      if (stageStatus) stageStatus.textContent = "That playlist doesn't fit on this blank.";
      return;
    }
    await stageLoad();
    // One-time: install the Wasm DES engine for authoring if it
    // loads (byte-identical to the JS cipher, ~80x faster). If it
    // doesn't, the JS cipher simply stays in place.
    if (!desInitTried) {
      desInitTried = true;
      if (await initDesFast()) {
        setDesImpl(desFastImpl);
        log("Fast cipher ready (Wasm DES).");
      }
    }
    const groups = state.groups.filter((g) => g.tracks.length > 0);
    if (groups.length < state.groups.length)
      log("Note: empty groups are left off the disc.");
    const totalTracks = groups.reduce((a, g) => a + g.tracks.length, 0);
    const totalEstFrames = groups.reduce(
      (a, g) => a + g.tracks.reduce(
        (b, t) => b + (Math.floor(t.samples / 2048) + 1), 0), 0);
    const discTracks = [];
    const groupRanges = [];
    let cursor = 1;
    for (const group of groups) {
      groupRanges.push({ name: group.name || "Group", first: cursor, last: cursor + group.tracks.length - 1 });
      cursor += group.tracks.length;
    }
    const jobs = groups.flatMap((g) => g.tracks);
    // The plan's per-track rungs become the encode frame sizes
    // (jobs are in allTracks() order — the order the plan was
    // computed over).
    jobs.forEach((t, i) => { t.frameSize = frameSizeOf(planNow.assignments[i]); });
    // Checkpoint this build before the first encode: the meta
    // record alone (plus whatever frames land as encoding
    // proceeds) is what a later page load needs to offer a
    // resume. Replaces any older checkpoint.
    ckptBegin({
      buildId: [...crypto.getRandomValues(new Uint8Array(8))]
        .map((b) => b.toString(16).padStart(2, "0")).join(""),
      startedAt: Date.now(),
      tracks: jobs.map((t) => ({
        title: t.title, artist: t.artist, album: t.album,
        frameSize: t.frameSize ?? FRAME_SIZE,
      })),
      groups: groupRanges,
      capacitySectors: blankSectors(),
      totalTracks,
      outputName: outputFilename(),
    });
    document.querySelectorAll("#groups tr.done, #groupsMain tr.done")
      .forEach((tr) => tr.classList.remove("done"));
    progressPhaseBegin("enc",
      jobs.map((t) => [t.id, Math.floor((t.samples || 0) / 2048) + 1]));
    let doneFrames = 0, doneCount = 0;
    await encodeAll(jobs, discTracks, (track, frames) => {
      doneCount++;
      doneFrames += frames.length / (track.frameSize ?? FRAME_SIZE);
      setBurn(totalEstFrames ? (doneFrames / totalEstFrames) * 0.97 : 0);
      setRowProgress(track, 1, ENC_GREEN);
      progressPhaseTrack(track.id, frames.length / (track.frameSize ?? FRAME_SIZE));
      log(`  ${frames.length / (track.frameSize ?? FRAME_SIZE)} frames — “${track.title || track.name}” (${doneCount} of ${totalTracks})`);
      if (stageStatus)
        stageStatus.textContent = `Writing — ${doneCount} of ${totalTracks} tracks encoded`;
      const ckptIndex = jobs.indexOf(track);
      if (ckptIndex >= 0) ckptSaveTrack(ckptIndex, frames);
    }, (track, framesDone, framesTotal) => {
      setRowProgress(track, framesTotal ? framesDone / framesTotal : 0, ENC_GREEN);
      progressPhaseTrack(track.id, framesDone);
    });
    await authorAndDownload(discTracks, groupRanges, blankSectors(),
      jobs, outputFilename());
    // The ISO is downloaded: the checkpoint has done its job.
    // (On a build error the catch below keeps it — a later load
    // offers whatever resume/discard applies.)
    ckptClear();
  } catch (e) {
    for (const t of allTracks()) clearRowProgress(t, false);
    log("Build failed: " + e.message, "err");
    if (stageStatus) stageStatus.textContent = "Something went wrong — see the log below.";
    stageFinish(false);
  } finally {
    building = false;
    progressPhaseEnd();
    refresh();
  }
});

// ---------------- wiring ----------------
const blankSel = $("blank");
for (const [sectors, label] of BLANKS) {
  const o = document.createElement("option");
  o.value = sectors;
  o.textContent = label;
  blankSel.appendChild(o);
}
const blankCustomOpt = document.createElement("option");
blankCustomOpt.value = "custom";
blankCustomOpt.textContent = "Custom…";
blankSel.appendChild(blankCustomOpt);
// Restore the saved choice (a preset, or Custom with its MB
// size). Anything unrecognized leaves the 80 min default.
blankSel.value = settings.blankChoice;
if (!blankSel.value) blankSel.value = "360000";
function syncBlankCustomRow() {
  const custom = blankSel.value === "custom";
  $("blankCustomRow").hidden = !custom;
  const inp = $("blankCustomMB");
  if (document.activeElement !== inp)
    inp.value = settings.blankCustomMB ?? "";
  const mb = Number(settings.blankCustomMB);
  $("blankCustomInfo").textContent = !custom ? ""
    : (isFinite(mb) && mb > 0)
      ? `= ${blankSectors().toLocaleString("en-US")} sectors`
      : "= invalid size — the 80 min blank (360,000 sectors) is used";
}
syncBlankCustomRow();
blankSel.addEventListener("change", () => {
  settings.blankChoice = blankSel.value;
  saveSettings();
  syncBlankCustomRow();
  refresh();
});
$("blankCustomMB").addEventListener("input", (e) => {
  const v = parseFloat(e.target.value);
  settings.blankCustomMB = isFinite(v) ? v : null;
  saveSettings();
  syncBlankCustomRow();
  refresh();
});

function addGroupClicked() {
  if (intakeBlocked()) return;
  state.groups.push({ name: groupNameFor(state.groups.length + 1), tracks: [] });
  render(); refresh();
}
$("addGroup").addEventListener("click", addGroupClicked);
const addGroupMainBtn = $("addGroupMain");
if (addGroupMainBtn) addGroupMainBtn.addEventListener("click", addGroupClicked);

// While a disc is imported the list is that disc, read-only:
// starting a new one means clearing the import first.
function intakeBlocked() {
  if (!state.imported) return false;
  log("A disc is imported — clear it (✕ Clear imported disc) before starting a new one.");
  return true;
}

// Folder intake: audio files are collected recursively, up to 2
// folders deep (the folder itself, its subfolders, and theirs).
// Used by the folder picker and by drag-and-drop, which can carry
// whole folders too. Collected tracks land in path order.
const AUDIO_EXTS = ["mp3", "m4a", "wav", "flac", "ogg", "aif", "aiff"];
function isAudioFile(f) {
  const dot = f.name.lastIndexOf(".");
  const ext = dot >= 0 ? f.name.slice(dot + 1).toLowerCase() : "";
  return AUDIO_EXTS.includes(ext) || (f.type && f.type.startsWith("audio/"));
}
// After an intake, an empty first group is an eyesore and an
// extra click (Lola, 2026-11-24): once real content exists in a
// later group, an empty group left at the front (one added by
// hand and never filled) goes away on its own. Only ever the
// first group, only when it holds no tracks, and never the
// only group.
function dropEmptyFirstGroup() {
  if (state.groups.length > 1 && state.groups[0].tracks.length === 0) {
    state.groups.shift();
    render(); refresh();
  }
}
async function addFilesSerial(files) {
  if (intakeBlocked()) return;
  for (const f of files) await addFile(f);
  dropEmptyFirstGroup();
}
async function addCollected(collected, skipped) {
  if (intakeBlocked()) return;
  collected.sort((x, y) => x.path.localeCompare(y.path));
  // One at a time: a folder's files are added (and their bytes
  // read) sequentially, so intake memory stays at one file's
  // worth no matter how big the folder is.
  // A dropped/picked FOLDER becomes a group named after it
  // (GlitchedDot, 2026-11-05): tracks whose path starts with a folder
  // land in that folder's group -- created on first sight, or
  // reused if a group with that name already exists. Bare files
  // (no folder in their path) keep the usual behaviour.
  const folderGroups = new Map();
  const groupFor = (path) => {
    const segs = path.split("/").filter(Boolean);
    if (segs.length < 2) return null;
    const name = segs[0];
    let g = state.groups.find((x) => x.name === name);
    if (!g) {
      g = { name, tracks: [] };
      state.groups.push(g);
    }
    if (!folderGroups.has(name)) folderGroups.set(name, g);
    return g;
  };
  for (const { file, path } of collected)
    await addFile(file, groupFor(path) || undefined);
  if (collected.length || skipped)
    log(`Folder scan: added ${collected.length} audio file${collected.length === 1 ? "" : "s"}` +
      (skipped ? `, skipped ${skipped} (not audio, or deeper than 2 folders)` : "") + ".");
  for (const [name, g] of folderGroups)
    log(`Folder “${name}” became a group (${g.tracks.length} track${g.tracks.length === 1 ? "" : "s"}).`);
  dropEmptyFirstGroup();
}
function readAllEntries(dirEntry) {
  return new Promise((resolve, reject) => {
    const reader = dirEntry.createReader();
    const all = [];
    (function next() {
      reader.readEntries((batch) => {
        if (!batch.length) return resolve(all);
        all.push(...batch);
        next();
      }, reject);
    })();
  });
}
function entryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}
async function walkEntry(entry, depth, out, stats) {
  if (entry.isFile) {
    const f = await entryFile(entry).catch(() => null);
    if (!f) return;
    if (isAudioFile(f)) out.push({ file: f, path: entry.fullPath || f.name });
    else stats.skipped++;
  } else if (entry.isDirectory) {
    const children = await readAllEntries(entry).catch(() => []);
    for (const child of children) {
      if (child.isDirectory && depth >= 2) { stats.skipped++; continue; }
      await walkEntry(child, depth + 1, out, stats);
    }
  }
}

// One intake wiring for both library views (the Playlist
// window's drop zone and the main page's): same handlers, same
// shared state — only the elements differ.
function wireIntake(dropEl, pickerEl, folderPickerEl) {
  if (!dropEl) return;
  dropEl.addEventListener("dragover", (e) => { e.preventDefault(); dropEl.classList.add("over"); });
  dropEl.addEventListener("dragleave", () => dropEl.classList.remove("over"));
  dropEl.addEventListener("drop", async (e) => {
    e.preventDefault();
    dropEl.classList.remove("over");
    const items = e.dataTransfer.items;
    let usedEntries = false;
    if (items && items.length && typeof items[0].webkitGetAsEntry === "function") {
      const entries = [...items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
      if (entries.some((en) => en.isDirectory)) {
        usedEntries = true;
        const collected = [], stats = { skipped: 0 };
        for (const en of entries) await walkEntry(en, 0, collected, stats);
        addCollected(collected, stats.skipped);
      }
    }
    if (!usedEntries) await addFilesSerial([...e.dataTransfer.files]);
  });
  if (pickerEl) pickerEl.addEventListener("change", (e) => {
    addFilesSerial([...e.target.files]);
    e.target.value = "";
  });
  if (folderPickerEl) folderPickerEl.addEventListener("change", async (e) => {
    const collected = [];
    let skipped = 0;
    for (const f of e.target.files) {
      const rel = f.webkitRelativePath || f.name;
      const depth = rel.split("/").length - 2;
      if (depth <= 2 && isAudioFile(f)) collected.push({ file: f, path: rel });
      else skipped++;
    }
    await addCollected(collected, skipped);
    e.target.value = "";
  });
}
wireIntake($("drop"), $("picker"), $("folderPicker"));
wireIntake($("dropMain"), $("pickerMain"), $("folderPickerMain"));

// One "Add music…" button per drop zone (Corrections round 2):
// the two native file inputs are hidden and only ever triggered
// from here. The button opens a small Win7-styled menu with the
// two destinations — Files… and Folder… — so there is exactly
// one visible control, in the app's own chrome.
function closeAddMenus() {
  document.querySelectorAll(".addmenu:not([hidden])").forEach((m) => {
    m.hidden = true;
    const b = m.closest(".addwrap")?.querySelector(".addmusic");
    if (b) b.setAttribute("aria-expanded", "false");
  });
}
function wireAddButton(btn, menu, pickerEl, folderPickerEl) {
  if (!btn || !menu) return;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = menu.hidden;
    closeAddMenus();
    if (opening) {
      menu.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    }
  });
  menu.addEventListener("click", (e) => {
    const item = e.target.closest("[data-add]");
    if (!item) return;
    closeAddMenus();
    if (item.dataset.add === "files") { if (pickerEl) pickerEl.click(); }
    else if (item.dataset.add === "folder") { if (folderPickerEl) folderPickerEl.click(); }
  });
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeAddMenus(); btn.focus(); }
  });
}
wireAddButton($("addBtn"), $("addMenu"), $("picker"), $("folderPicker"));
wireAddButton($("addBtnMain"), $("addMenuMain"), $("pickerMain"), $("folderPickerMain"));
document.addEventListener("click", (e) => {
  if (!e.target.closest(".addwrap")) closeAddMenus();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAddMenus();
});

render();
refresh();

// ---------------- the main window: buttons, drag, resize ----------------
// The main window gets the same frame treatment as the Playlist
// and Settings windows: draggable by its title bar and resizable
// from every edge and corner, through the shared attach*
// machinery. It starts CSS-centered at its natural size; the
// first drag or resize switches it to explicit geometry at the
// rect it already occupies (no visual jump), and that rect
// persists in localStorage — clamped back into the viewport on
// load, so a window parked on a bigger screen is never lost.
// Maximize and roll-up keep working as before: entering either
// suspends the explicit geometry and leaving restores it.
const winEl = $("win");
if (winEl) {
  const bMin = $("bMin"), bMax = $("bMax"), bClose = $("bClose");
  const MAINWIN_KEY = "wrightdisc-mainwin-v1";
  let maxedSaved = null;   // inline geometry suspended while .maxed
  let rolledSavedH = null; // inline height suspended while .rolled

  function winGeometry() {
    const s = winEl.style;
    return { left: s.left, top: s.top, width: s.width, height: s.height,
             transform: s.transform, maxHeight: s.maxHeight };
  }
  function applyWinGeometry(g) {
    const s = winEl.style;
    s.left = g.left; s.top = g.top; s.width = g.width; s.height = g.height;
    s.transform = g.transform; s.maxHeight = g.maxHeight;
  }
  function clampWinRect(r) {
    const width = Math.max(320, Math.min(r.width, window.innerWidth));
    const height = Math.max(180, Math.min(r.height, window.innerHeight));
    return {
      width, height,
      left: Math.max(-width + 120, Math.min(window.innerWidth - 120, r.left)),
      top: Math.max(0, Math.min(window.innerHeight - 48, r.top)),
    };
  }
  function materializeWin() {
    if (winEl.classList.contains("maxed") || winEl.style.left) return;
    const r = winEl.getBoundingClientRect();
    const s = winEl.style;
    s.left = r.left + "px";
    s.top = r.top + "px";
    s.width = r.width + "px";
    // While rolled up, the height belongs to the roll state —
    // leave it CSS-driven.
    if (!winEl.classList.contains("rolled")) s.height = r.height + "px";
    s.transform = "none";
    s.maxHeight = "none";
  }
  function saveWinRect() {
    const s = winEl.style;
    if (!s.left || !s.height) return; // no full explicit rect yet
    try {
      localStorage.setItem(MAINWIN_KEY, JSON.stringify({
        left: s.left, top: s.top, width: s.width, height: s.height,
      }));
    } catch { /* storage unavailable */ }
  }
  function unroll() {
    if (!winEl.classList.contains("rolled")) return;
    winEl.classList.remove("rolled");
    winEl.style.height = rolledSavedH !== null ? rolledSavedH : "";
    rolledSavedH = null;
  }
  function toggleMax() {
    unroll();
    if (winEl.classList.contains("maxed")) {
      winEl.classList.remove("maxed");
      if (maxedSaved) { applyWinGeometry(maxedSaved); maxedSaved = null; }
    } else {
      maxedSaved = winGeometry();
      applyWinGeometry({ left: "", top: "", width: "", height: "",
                         transform: "", maxHeight: "" });
      winEl.classList.add("maxed");
    }
  }
  function toggleRoll() {
    if (winEl.classList.contains("maxed")) toggleMax();
    if (winEl.classList.contains("rolled")) { unroll(); return; }
    if (winEl.style.height) {
      rolledSavedH = winEl.style.height;
      winEl.style.height = "";
    }
    winEl.classList.add("rolled");
  }
  if (bMax) bMax.addEventListener("click", toggleMax);
  if (bMin) bMin.addEventListener("click", toggleRoll);
  if (bClose) bClose.addEventListener("click", () => {
    unroll();
    log("Close is disabled in this demo. 😉");
  });
  const tb = winEl.querySelector(".titlebar");
  if (tb) tb.addEventListener("dblclick", (e) => {
    if (!e.target.closest(".wbtn") && bMax) bMax.click();
  });
  // Restore a persisted rect, clamped into this viewport.
  try {
    const saved = JSON.parse(localStorage.getItem(MAINWIN_KEY) || "null");
    if (saved) {
      const r = { left: parseFloat(saved.left), top: parseFloat(saved.top),
                  width: parseFloat(saved.width), height: parseFloat(saved.height) };
      if ([r.left, r.top, r.width, r.height].every(Number.isFinite)) {
        const c = clampWinRect(r);
        const s = winEl.style;
        s.left = c.left + "px"; s.top = c.top + "px";
        s.width = c.width + "px"; s.height = c.height + "px";
        s.transform = "none"; s.maxHeight = "none";
      }
    }
  } catch { /* no usable saved rect: the CSS-centered default stands */ }
  // Dragging out of the maximized state restores the window
  // first (the Windows 7 gesture); resizing is vetoed while
  // maxed or rolled, when the handles are hidden anyway.
  attachTitlebarDrag(winEl, {
    clampGrab: true,
    onStart: () => {
      if (winEl.classList.contains("maxed")) toggleMax();
      materializeWin();
      return true;
    },
    onDone: saveWinRect,
  });
  attachResizeHandles(winEl, {
    onStart: () => {
      if (winEl.classList.contains("maxed") ||
          winEl.classList.contains("rolled")) return false;
      materializeWin();
      return true;
    },
    onDone: saveWinRect,
  });
  // If the browser window shrinks, keep the main window reachable.
  window.addEventListener("resize", () => {
    if (winEl.classList.contains("maxed") || !winEl.style.left) return;
    const r = winEl.getBoundingClientRect();
    const c = clampWinRect({ left: r.left, top: r.top, width: r.width, height: r.height });
    if (Math.abs(c.left - r.left) > 0.5) winEl.style.left = c.left + "px";
    if (Math.abs(c.top - r.top) > 0.5) winEl.style.top = c.top + "px";
  });
}

// ---------------- Claude's generated wallpapers (from burn-aero) ----------------
const rng = seed => { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; };
const PALETTES = [
  { name: 'Blue Ribbons',  seed: 7,  bg: ['#031a4d', '#0a56b8', '#4fc3f0'], glow: '#9fe6ff', rib: ['#7fd4ff', '#2a8cf0', '#ffffff', '#1457c4'] },
  { name: 'Emerald Flow',  seed: 21, bg: ['#022b1f', '#0a7a4a', '#8be28f'], glow: '#d4ffb0', rib: ['#b6ff9a', '#2fcf7a', '#ffffff', '#0b8f55'] },
  { name: 'Sunset Waves',  seed: 33, bg: ['#2a0845', '#b02a6b', '#ffa14a'], glow: '#ffe0a0', rib: ['#ffd27a', '#ff6b8a', '#ffffff', '#7a2fbf'] },
  { name: 'Violet Streams', seed: 48, bg: ['#12063a', '#4b2aa8', '#b78cff'], glow: '#e6d4ff', rib: ['#d9b8ff', '#7a5cff', '#ffffff', '#3a1fa0'] },
  { name: 'Graphite Lines', seed: 59, bg: ['#0d1015', '#2b3440', '#7b8a9c'], glow: '#dbe6f5', rib: ['#c0cddd', '#5f7189', '#ffffff', '#2b3a4e'] },
  { name: 'Golden Beams',   seed: 64, mode: 'beams',   bg: ['#2b1500', '#9a4a08', '#ffc65a'], glow: '#fff0b8', rib: ['#ffe08a', '#ff9a3c', '#ffffff', '#b8530a'] },
  { name: 'Teal Silk',      seed: 71, mode: 'waves',   bg: ['#031f2b', '#0a6a7a', '#6fe0d0'], glow: '#c9fff4', rib: ['#8ff0e0', '#1fb3b8', '#ffffff', '#0b7482'] },
  { name: 'Rose Bokeh',     seed: 82, mode: 'bokeh',   bg: ['#3a0a2a', '#c23a78', '#ffb3c8'], glow: '#ffe3ec', rib: ['#ffc2d6', '#ff6fa0', '#ffffff', '#8a1f58'] },
  { name: 'Twilight Twist', seed: 93, mode: 'swirl',   bg: ['#0a0d33', '#2c3fb0', '#9aa8ff'], glow: '#dfe5ff', rib: ['#c8d2ff', '#6578ff', '#ffffff', '#1c2a8a'] },
  { name: 'Aurora Green',   seed: 17, mode: 'aurora',  bg: ['#02131a', '#0b5a52', '#58e0a8'], glow: '#b8ffe0', rib: ['#9affd0', '#2ed6a0', '#ffffff', '#10806a'] }
];
const f1 = n => n.toFixed(1);
const dots = (r, W, H, n) => {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `<circle cx='${(r() * W).toFixed(0)}' cy='${(r() * H).toFixed(0)}' r='${(2 + r() * 9).toFixed(1)}' fill='#fff' fill-opacity='${(0.05 + r() * 0.2).toFixed(2)}'/>`;
  }
  return s;
};
const MODES = {
  beams(p, r, W, H) {
    const ox = 1300, oy = -120;
    const defs = `<radialGradient id='bm' cx='${ox}' cy='${oy}' r='1700' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#fff' stop-opacity='.7'/><stop offset='.6' stop-color='${p.glow}' stop-opacity='.25'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient>`;
    let body = '';
    for (let i = 0; i < 16; i++) {
      const a = 1.7 + i * 0.075 + r() * 0.04, w = 0.012 + r() * 0.05;
      const x1 = ox + 2200 * Math.cos(a - w), y1 = oy + 2200 * Math.sin(a - w);
      const x2 = ox + 2200 * Math.cos(a + w), y2 = oy + 2200 * Math.sin(a + w);
      body += `<polygon points='${ox},${oy} ${f1(x1)},${f1(y1)} ${f1(x2)},${f1(y2)}' fill='url(#bm)' opacity='${(0.25 + r() * 0.6).toFixed(2)}'/>`;
    }
    for (let i = 0; i < 9; i++) {
      const y = 520 + i * 38, a = 60 + r() * 120;
      body += `<path d='M-50 ${y} C 450 ${y - a}, 1000 ${y + a}, 1650 ${y - a * 1.5}' fill='none' stroke='${p.rib[i % 4]}' stroke-opacity='${(0.2 + r() * 0.3).toFixed(2)}' stroke-width='${(0.8 + r() * 1.6).toFixed(1)}'/>`;
    }
    return { defs, body };
  },
  waves(p, r, W, H) {
    let defs = '', body = '';
    for (let k = 0; k < 6; k++) {
      const c = p.rib[k % p.rib.length];
      const y0 = 300 + k * 100, amp = 70 + r() * 100, amp2 = 50 + r() * 90;
      defs += `<linearGradient id='w${k}' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='${c}' stop-opacity='.6'/><stop offset='1' stop-color='${c}' stop-opacity='.04'/></linearGradient>`;
      const top = `M-50 ${y0} C 350 ${f1(y0 - amp)}, 700 ${f1(y0 + amp)}, 1000 ${y0} S 1450 ${f1(y0 - amp2)}, 1700 ${f1(y0 + amp2 * 0.4)}`;
      body += `<path d='${top} L 1700 950 L -50 950 Z' fill='url(#w${k})'/>`;
      body += `<path d='${top}' fill='none' stroke='#fff' stroke-opacity='.4' stroke-width='1.4'/>`;
    }
    return { defs, body };
  },
  bokeh(p, r, W, H) {
    const defs = `<radialGradient id='bkA'><stop offset='0' stop-color='${p.glow}' stop-opacity='.9'/><stop offset='.7' stop-color='${p.glow}' stop-opacity='.35'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient><radialGradient id='bkB'><stop offset='0' stop-color='${p.rib[0]}' stop-opacity='.8'/><stop offset='1' stop-color='${p.rib[1]}' stop-opacity='0'/></radialGradient>`;
    let body = '', over = '';
    for (let i = 0; i < 26; i++) {
      const cx = r() * W, cy = r() * H, rad = 40 + r() * 150;
      over += `<circle cx='${cx.toFixed(0)}' cy='${cy.toFixed(0)}' r='${rad.toFixed(0)}' fill='url(#${i % 3 ? 'bkA' : 'bkB'})' opacity='${(0.18 + r() * 0.4).toFixed(2)}'/>`;
      if (i % 4 === 0) over += `<circle cx='${cx.toFixed(0)}' cy='${cy.toFixed(0)}' r='${(rad * 0.55).toFixed(0)}' fill='none' stroke='#fff' stroke-opacity='${(0.15 + r() * 0.2).toFixed(2)}' stroke-width='1.2'/>`;
    }
    for (let i = 0; i < 12; i++) {
      const y = 100 + i * 60, a = 70 + r() * 150;
      body += `<path d='M-50 ${y} C 450 ${y + a}, 1000 ${y - a}, 1650 ${y + a / 2}' fill='none' stroke='#fff' stroke-opacity='${(0.06 + r() * 0.12).toFixed(2)}' stroke-width='1'/>`;
    }
    return { defs, body, over };
  },
  swirl(p, r, W, H) {
    let body = '';
    for (let i = 0; i < 46; i++) {
      const t = i / 45, op = (0.08 + 0.34 * Math.sin(Math.PI * t)).toFixed(2);
      body += `<path d='M-60 700 C 480 ${f1(780 - 760 * t)}, 1080 ${f1(60 + 760 * t)}, 1660 160' fill='none' stroke='${p.rib[i % 4]}' stroke-opacity='${op}' stroke-width='${(0.7 + r() * 0.8).toFixed(1)}'/>`;
    }
    for (let i = 0; i < 30; i++) {
      const t = i / 29, op = (0.06 + 0.26 * Math.sin(Math.PI * t)).toFixed(2);
      body += `<path d='M-60 840 C 520 ${f1(900 - 500 * t)}, 1100 ${f1(480 + 380 * t)}, 1660 560' fill='none' stroke='${p.rib[(i + 1) % 4]}' stroke-opacity='${op}' stroke-width='${(0.6 + r() * 0.7).toFixed(1)}'/>`;
    }
    return { defs: '', body };
  },
  aurora(p, r, W, H) {
    let defs = `<filter id='bl' x='-20%' y='-20%' width='140%' height='140%'><feGaussianBlur stdDeviation='22'/></filter>`;
    let body = `<g filter='url(#bl)'>`;
    for (let k = 0; k < 7; k++) {
      const c = p.rib[k % p.rib.length];
      defs += `<linearGradient id='au${k}' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='${c}' stop-opacity='0'/><stop offset='.5' stop-color='${c}' stop-opacity='.65'/><stop offset='1' stop-color='${c}' stop-opacity='0'/></linearGradient>`;
      const x0 = -100 + k * 240 + r() * 120, w = 90 + r() * 170, a = 80 + r() * 220, b = 80 + r() * 220, dd = 60 + r() * 200;
      body += `<path d='M${f1(x0)} -60 C ${f1(x0 + a)} 260, ${f1(x0 - b)} 560, ${f1(x0 + dd)} 980 L ${f1(x0 + dd + w)} 980 C ${f1(x0 - b + w)} 560, ${f1(x0 + a + w)} 260, ${f1(x0 + w)} -60 Z' fill='url(#au${k})'/>`;
    }
    body += '</g>';
    for (let i = 0; i < 14; i++) {
      const x = 40 + i * 115 + r() * 40, a = 60 + r() * 160;
      body += `<path d='M${f1(x)} -20 C ${f1(x + a)} 280, ${f1(x - a)} 600, ${f1(x + a / 2)} 940' fill='none' stroke='#fff' stroke-opacity='${(0.06 + r() * 0.14).toFixed(2)}' stroke-width='1'/>`;
    }
    return { defs, body };
  }
};
function wallpaperSVG(p, aspect = 16 / 9) {
  if (p.gen === 2) return claudeWallpaperSVG(p, aspect);
  const r = rng(p.seed);
  const DW = 1600, H = 900;
  const W = Math.round(H * Math.min(3.6, Math.max(0.45, aspect)));
  const sx = W / DW;
  let defs = `<linearGradient id='bg' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='${p.bg[0]}'/><stop offset='.55' stop-color='${p.bg[1]}'/><stop offset='1' stop-color='${p.bg[2]}'/></linearGradient>`;
  defs += `<radialGradient id='g1'><stop offset='0' stop-color='${p.glow}' stop-opacity='.85'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient>`;
  let body = `<rect width='${W}' height='${H}' fill='url(#bg)'/>`;
  body += `<circle cx='${f1(1150 * sx)}' cy='260' r='620' fill='url(#g1)'/><circle cx='${f1(260 * sx)}' cy='760' r='420' fill='url(#g1)' opacity='.5'/>`;
  body += `<g transform='scale(${sx.toFixed(4)} 1)'>`;
  if (p.mode) {
    const m = MODES[p.mode](p, r, W, H, DW);
    return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' preserveAspectRatio='xMidYMid slice'><defs>${defs}${m.defs}</defs>${body}${m.body}</g>${m.over || ''}${dots(r, W, H, 22)}</svg>`;
  }
  for (let i = 0; i < 34; i++) {
    const y = 60 + i * 26, a = 80 + r() * 160, b = 60 + r() * 200;
    body += `<path d='M-50 ${y} C 400 ${y - a}, 950 ${y + b}, 1650 ${y - a / 2}' fill='none' stroke='#fff' stroke-opacity='${(0.05 + r() * 0.14).toFixed(2)}' stroke-width='${(0.6 + r() * 1.1).toFixed(1)}'/>`;
  }
  for (let k = 0; k < 6; k++) {
    const c1 = p.rib[k % p.rib.length], c2 = p.rib[(k + 1) % p.rib.length];
    defs += `<linearGradient id='r${k}' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='${c1}' stop-opacity='0'/><stop offset='.35' stop-color='${c1}' stop-opacity='.55'/><stop offset='.75' stop-color='${c2}' stop-opacity='.45'/><stop offset='1' stop-color='${c2}' stop-opacity='0'/></linearGradient>`;
    const y = 120 + r() * 620, a1 = 120 + r() * 260, a2 = 120 + r() * 260, a3 = 80 + r() * 220;
    const h1 = 26 + r() * 70, h2 = 26 + r() * 110;
    body += `<path d='M-100 ${y} C 420 ${y - a1}, 960 ${y + a2}, 1700 ${y - a3} L 1700 ${y - a3 + h2} C 960 ${y + a2 + h1}, 420 ${y - a1 + h1}, -100 ${y + h2} Z' fill='url(#r${k})'/>`;
    body += `<path d='M-100 ${y} C 420 ${y - a1}, 960 ${y + a2}, 1700 ${y - a3}' fill='none' stroke='#fff' stroke-opacity='.35' stroke-width='1.2'/>`;
  }
  body += '</g>';
  for (let i = 0; i < 28; i++) {
    body += `<circle cx='${(r() * W).toFixed(0)}' cy='${(r() * H).toFixed(0)}' r='${(2 + r() * 9).toFixed(1)}' fill='#fff' fill-opacity='${(0.05 + r() * 0.2).toFixed(2)}'/>`;
  }
  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${H}' preserveAspectRatio='xMidYMid slice'><defs>${defs}</defs>${body}</svg>`;
}

// ---------------- Wallpaper pack: Claude's autoscale set ----------------
// Twenty-seven more palettes, from Claude's standalone wallpaper pages
// (the more-wallpapers-autoscale set). Those palettes were designed
// against his own generator — a mulberry32 RNG, mode implementations
// that differ in detail from the burn-aero set above (randomized beam
// origins, variable layer counts), and a shell that randomizes the
// background gradient direction, the glow placement, and a mirror
// flip. Rendering them through the code above would silently change
// the art, so they render through a faithful port of HIS generator
// (mulberry32 + CLAUDE_MODES + claudeWallpaperSVG below), selected by
// gen: 2. The original ten palettes have no gen flag and keep the
// exact code path they always had. The new palettes are APPENDED to
// PALETTES, so a stored wallMode index of 0-9 keeps its meaning.
PALETTES.push(
  { name: 'Ruby Ribbons',   gen: 2, mode: 'ribbons', seed: 101, bg: ['#2a0208', '#a30f2a', '#ff7a8a'], glow: '#ffd0d6', rib: ['#ff9aa8', '#e0304f', '#ffffff', '#8a0a22'] },
  { name: 'Ice Ribbons',    gen: 2, mode: 'ribbons', seed: 112, bg: ['#06243a', '#2a86c8', '#c8f0ff'], glow: '#ffffff', rib: ['#d8f6ff', '#6cc4f0', '#ffffff', '#1d6ea8'] },
  { name: 'Amber Ribbons',  gen: 2, mode: 'ribbons', seed: 123, bg: ['#2a1000', '#b4560c', '#ffd27a'], glow: '#fff2c0', rib: ['#ffe3a0', '#ff9a2e', '#ffffff', '#a84a08'] },
  { name: 'Fuchsia Beams',  gen: 2, mode: 'beams',   seed: 134, bg: ['#2a0430', '#a01c9a', '#ffb0f0'], glow: '#ffe0fa', rib: ['#ffc0f4', '#ff5fd8', '#ffffff', '#7a1a80'] },
  { name: 'Sky Beams',      gen: 2, mode: 'beams',   seed: 145, bg: ['#0a2f6a', '#3a8fe0', '#d8f0ff'], glow: '#ffffff', rib: ['#e8f6ff', '#7fc0ff', '#ffffff', '#2d6fc0'] },
  { name: 'Emerald Beams',  gen: 2, mode: 'beams',   seed: 156, bg: ['#021c14', '#0e7a52', '#b8ffd8'], glow: '#eaffd8', rib: ['#c8ffe0', '#40e090', '#ffffff', '#0a7050'] },
  { name: 'Lime Silk',      gen: 2, mode: 'waves',   seed: 167, bg: ['#0e2a02', '#4a9a10', '#d8ff7a'], glow: '#f4ffc0', rib: ['#e0ff90', '#8ae030', '#ffffff', '#3a7a0a'] },
  { name: 'Crimson Silk',   gen: 2, mode: 'waves',   seed: 178, bg: ['#2a0a10', '#b02a3a', '#ffb0a0'], glow: '#ffe4d8', rib: ['#ffc0b0', '#ff6a60', '#ffffff', '#8a1a2a'] },
  { name: 'Midnight Silk',  gen: 2, mode: 'waves',   seed: 189, bg: ['#02061a', '#14308a', '#7a9aff'], glow: '#c8d8ff', rib: ['#a8c0ff', '#4a6aff', '#ffffff', '#12288a'] },
  { name: 'Peach Bokeh',    gen: 2, mode: 'bokeh',   seed: 190, bg: ['#4a1a0a', '#e0703a', '#ffd8b8'], glow: '#fff0e0', rib: ['#ffd8b8', '#ff9a6a', '#ffffff', '#a8441a'] },
  { name: 'Mint Bokeh',     gen: 2, mode: 'bokeh',   seed: 201, bg: ['#04302a', '#1aa890', '#c0fff0'], glow: '#f0fffa', rib: ['#c8fff0', '#50e0c8', '#ffffff', '#0a7a68'] },
  { name: 'Lilac Bokeh',    gen: 2, mode: 'bokeh',   seed: 212, bg: ['#2a1048', '#8a50d0', '#e8d0ff'], glow: '#faf0ff', rib: ['#ecd8ff', '#b080f0', '#ffffff', '#5a2a98'] },
  { name: 'Cobalt Twist',   gen: 2, mode: 'swirl',   seed: 223, bg: ['#020a2a', '#0a40c0', '#70c0ff'], glow: '#c0e4ff', rib: ['#a0d4ff', '#2a80ff', '#ffffff', '#0a2a90'] },
  { name: 'Magenta Twist',  gen: 2, mode: 'swirl',   seed: 234, bg: ['#240230', '#a0189a', '#ff90e0'], glow: '#ffd0f4', rib: ['#ffb0ec', '#ff4ad0', '#ffffff', '#701070'] },
  { name: 'Copper Twist',   gen: 2, mode: 'swirl',   seed: 245, bg: ['#1a0c04', '#8a4a18', '#f0b878'], glow: '#ffe4c0', rib: ['#ffd0a0', '#d88a40', '#ffffff', '#6a3410'] },
  { name: 'Arctic Aurora',  gen: 2, mode: 'aurora',  seed: 256, bg: ['#020e22', '#1a5aa8', '#a0e8ff'], glow: '#d8f6ff', rib: ['#b0f0ff', '#5ac8f8', '#ffffff', '#1a64a8'] },
  { name: 'Violet Aurora',  gen: 2, mode: 'aurora',  seed: 267, bg: ['#0e0430', '#5a2ab0', '#e0a8ff'], glow: '#f0d8ff', rib: ['#e0b8ff', '#a060ff', '#ffffff', '#4a1a98'] },
  { name: 'Dawn Aurora',    gen: 2, mode: 'aurora',  seed: 278, bg: ['#1a0a2a', '#c04a7a', '#ffd8a0'], glow: '#fff0c8', rib: ['#ffd0b0', '#ff7a90', '#ffffff', '#8a2a6a'] },
  { name: 'Sonar Ripples',  gen: 2, mode: 'ripples', seed: 289, bg: ['#02181e', '#0a7a8a', '#80f0f0'], glow: '#d0ffff', rib: ['#a0ffff', '#30c8d8', '#ffffff', '#0a6a7a'] },
  { name: 'Ink Ripples',    gen: 2, mode: 'ripples', seed: 290, bg: ['#05050f', '#2a2a7a', '#8a8aff'], glow: '#d0d0ff', rib: ['#b8b8ff', '#6a6aff', '#ffffff', '#2a2a90'] },
  { name: 'Ember Ripples',  gen: 2, mode: 'ripples', seed: 301, bg: ['#240400', '#c02a0a', '#ffa060'], glow: '#ffe0b0', rib: ['#ffc080', '#ff6a30', '#ffffff', '#8a1a08'] },
  { name: 'Azure Orbs',     gen: 2, mode: 'orbs',    seed: 312, bg: ['#031a4d', '#1a68d0', '#a0e0ff'], glow: '#e0f6ff', rib: ['#a8e4ff', '#4aa8ff', '#ffffff', '#1a5ab8'] },
  { name: 'Jade Orbs',      gen: 2, mode: 'orbs',    seed: 323, bg: ['#032a1a', '#18a060', '#b0ffc8'], glow: '#e8fff0', rib: ['#b8ffd0', '#40d890', '#ffffff', '#0a7a48'] },
  { name: 'Orchid Orbs',    gen: 2, mode: 'orbs',    seed: 334, bg: ['#2a0a3a', '#9a3ab8', '#ffc0f0'], glow: '#fff0fc', rib: ['#ffd0f4', '#e070e8', '#ffffff', '#6a1a88'] },
  { name: 'Silver Stripes', gen: 2, mode: 'stripes', seed: 345, bg: ['#10141a', '#4a5a6e', '#dfe8f4'], glow: '#ffffff', rib: ['#e8f0fa', '#9aaac0', '#ffffff', '#3a4a60'] },
  { name: 'Teal Stripes',   gen: 2, mode: 'stripes', seed: 356, bg: ['#021a22', '#0a7a8e', '#a8f4f0'], glow: '#e0ffff', rib: ['#b8fff8', '#30c8c8', '#ffffff', '#0a6a78'] },
  { name: 'Orange Stripes', gen: 2, mode: 'stripes', seed: 367, bg: ['#240800', '#d0501a', '#ffd090'], glow: '#fff0d0', rib: ['#ffe0a8', '#ff8a3a', '#ffffff', '#9a3a0a'] }
);
// Claude's generator, ported faithfully: mulberry32 RNG, his nine
// mode implementations, and his build() shell. His design canvas is
// 1600x900 (CLAUDE_DW x CLAUDE_H); body art is drawn on it and
// stretched sideways, "over" art is drawn at true size and angle.
// The only adaptations are namespacing (CLAUDE_* / claude* so nothing
// collides with the burn-aero generator above) and passing the
// canvas constants in place of his globals.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const CLAUDE_DW = 1600, CLAUDE_H = 900;
const claudeDots = (r, W, n) => {
  let s = '';
  for (let i = 0; i < n; i++) {
    s += `<circle cx='${(r() * W).toFixed(0)}' cy='${(r() * CLAUDE_H).toFixed(0)}' r='${(2 + r() * 9).toFixed(1)}' fill='#fff' fill-opacity='${(0.05 + r() * 0.2).toFixed(2)}'/>`;
  }
  return s;
};
const CLAUDE_MODES = {};
CLAUDE_MODES.ribbons = (p, r, W) => {
  let defs = '', body = '';
  const nLines = 30 + Math.floor(r() * 10);
  for (let i = 0; i < nLines; i++) {
    const y = 40 + i * (880 / nLines), a = 80 + r() * 160, b = 60 + r() * 200;
    body += `<path d='M-50 ${f1(y)} C 400 ${f1(y - a)}, 950 ${f1(y + b)}, 1650 ${f1(y - a / 2)}' fill='none' stroke='#fff' stroke-opacity='${(0.05 + r() * 0.14).toFixed(2)}' stroke-width='${(0.6 + r() * 1.1).toFixed(1)}'/>`;
  }
  const nRib = 6 + Math.floor(r() * 2);
  for (let k = 0; k < nRib; k++) {
    const c1 = p.rib[k % 4], c2 = p.rib[(k + 1) % 4];
    defs += `<linearGradient id='r${k}' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='${c1}' stop-opacity='0'/><stop offset='.35' stop-color='${c1}' stop-opacity='.55'/><stop offset='.75' stop-color='${c2}' stop-opacity='.45'/><stop offset='1' stop-color='${c2}' stop-opacity='0'/></linearGradient>`;
    const y = 120 + r() * 620, a1 = 120 + r() * 260, a2 = 120 + r() * 260, a3 = 80 + r() * 220;
    const h1 = 26 + r() * 70, h2 = 26 + r() * 110;
    body += `<path d='M-100 ${f1(y)} C 420 ${f1(y - a1)}, 960 ${f1(y + a2)}, 1700 ${f1(y - a3)} L 1700 ${f1(y - a3 + h2)} C 960 ${f1(y + a2 + h1)}, 420 ${f1(y - a1 + h1)}, -100 ${f1(y + h2)} Z' fill='url(#r${k})'/>`;
    body += `<path d='M-100 ${f1(y)} C 420 ${f1(y - a1)}, 960 ${f1(y + a2)}, 1700 ${f1(y - a3)}' fill='none' stroke='#fff' stroke-opacity='.35' stroke-width='1.2'/>`;
  }
  return { defs, body, over: '' };
};
CLAUDE_MODES.beams = (p, r, W) => {
  const ox = 1000 + r() * 500, oy = -140 - r() * 60;
  const defs = `<radialGradient id='bm' cx='${f1(ox)}' cy='${f1(oy)}' r='1700' gradientUnits='userSpaceOnUse'><stop offset='0' stop-color='#fff' stop-opacity='.7'/><stop offset='.6' stop-color='${p.glow}' stop-opacity='.25'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient>`;
  let body = '';
  const n = 14 + Math.floor(r() * 6), base = 1.62 + r() * 0.2, step = 0.058 + r() * 0.02;
  for (let i = 0; i < n; i++) {
    const a = base + i * step + r() * 0.04, w = 0.012 + r() * 0.05;
    const x1 = ox + 2200 * Math.cos(a - w), y1 = oy + 2200 * Math.sin(a - w);
    const x2 = ox + 2200 * Math.cos(a + w), y2 = oy + 2200 * Math.sin(a + w);
    body += `<polygon points='${f1(ox)},${f1(oy)} ${f1(x1)},${f1(y1)} ${f1(x2)},${f1(y2)}' fill='url(#bm)' opacity='${(0.25 + r() * 0.6).toFixed(2)}'/>`;
  }
  const y0 = 480 + r() * 80;
  for (let i = 0; i < 9; i++) {
    const y = y0 + i * 38, a = 60 + r() * 120;
    body += `<path d='M-50 ${f1(y)} C 450 ${f1(y - a)}, 1000 ${f1(y + a)}, 1650 ${f1(y - a * 1.5)}' fill='none' stroke='${p.rib[i % 4]}' stroke-opacity='${(0.2 + r() * 0.3).toFixed(2)}' stroke-width='${(0.8 + r() * 1.6).toFixed(1)}'/>`;
  }
  return { defs, body, over: '' };
};
CLAUDE_MODES.waves = (p, r, W) => {
  let defs = '', body = '';
  const layers = 5 + Math.floor(r() * 3), yStart = 240 + r() * 140, gap = 85 + r() * 35;
  for (let k = 0; k < layers; k++) {
    const c = p.rib[k % 4];
    const y0 = yStart + k * gap, amp = 60 + r() * 110, amp2 = 50 + r() * 90, mid = 900 + r() * 200;
    defs += `<linearGradient id='w${k}' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='${c}' stop-opacity='.6'/><stop offset='1' stop-color='${c}' stop-opacity='.04'/></linearGradient>`;
    const top = `M-50 ${f1(y0)} C ${f1(250 + r() * 150)} ${f1(y0 - amp)}, ${f1(600 + r() * 200)} ${f1(y0 + amp)}, ${f1(mid)} ${f1(y0)} S 1450 ${f1(y0 - amp2)}, 1700 ${f1(y0 + amp2 * 0.4)}`;
    body += `<path d='${top} L 1700 950 L -50 950 Z' fill='url(#w${k})'/>`;
    body += `<path d='${top}' fill='none' stroke='#fff' stroke-opacity='.4' stroke-width='1.4'/>`;
  }
  return { defs, body, over: '' };
};
CLAUDE_MODES.bokeh = (p, r, W) => {
  const defs = `<radialGradient id='bkA'><stop offset='0' stop-color='${p.glow}' stop-opacity='.9'/><stop offset='.7' stop-color='${p.glow}' stop-opacity='.35'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient><radialGradient id='bkB'><stop offset='0' stop-color='${p.rib[0]}' stop-opacity='.8'/><stop offset='1' stop-color='${p.rib[1]}' stop-opacity='0'/></radialGradient>`;
  let body = '', over = '';
  const n = 22 + Math.floor(r() * 8);
  for (let i = 0; i < n; i++) {
    const cx = r() * W, cy = r() * CLAUDE_H, rad = 40 + r() * 150;
    over += `<circle cx='${cx.toFixed(0)}' cy='${cy.toFixed(0)}' r='${rad.toFixed(0)}' fill='url(#${i % 3 ? 'bkA' : 'bkB'})' opacity='${(0.18 + r() * 0.4).toFixed(2)}'/>`;
    if (i % 4 === 0) over += `<circle cx='${cx.toFixed(0)}' cy='${cy.toFixed(0)}' r='${(rad * 0.55).toFixed(0)}' fill='none' stroke='#fff' stroke-opacity='${(0.15 + r() * 0.2).toFixed(2)}' stroke-width='1.2'/>`;
  }
  for (let i = 0; i < 12; i++) {
    const y = 100 + i * 60, a = 70 + r() * 150;
    body += `<path d='M-50 ${y} C 450 ${f1(y + a)}, 1000 ${f1(y - a)}, 1650 ${f1(y + a / 2)}' fill='none' stroke='#fff' stroke-opacity='${(0.06 + r() * 0.12).toFixed(2)}' stroke-width='1'/>`;
  }
  return { defs, body, over };
};
CLAUDE_MODES.swirl = (p, r, W) => {
  let body = '';
  for (let b = 0; b < 2; b++) {
    const y1 = b ? 780 + r() * 100 : 560 + r() * 240;
    const y2 = b ? 400 + r() * 240 : 90 + r() * 200;
    const c1 = b ? 880 : 780, k1 = 520 + r() * 380, c2 = b ? 440 : 60, k2 = 520 + r() * 380;
    const n = b ? 30 : 46, peak = b ? 0.26 : 0.34;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1), op = (0.07 + peak * Math.sin(Math.PI * t)).toFixed(2);
      body += `<path d='M-60 ${f1(y1)} C 480 ${f1(c1 - k1 * t)}, 1080 ${f1(c2 + k2 * t)}, 1660 ${f1(y2)}' fill='none' stroke='${p.rib[(i + b) % 4]}' stroke-opacity='${op}' stroke-width='${(0.6 + r() * 0.8).toFixed(1)}'/>`;
    }
  }
  return { defs: '', body, over: '' };
};
CLAUDE_MODES.aurora = (p, r, W) => {
  let defs = `<filter id='bl' x='-20%' y='-20%' width='140%' height='140%'><feGaussianBlur stdDeviation='22'/></filter>`;
  let body = `<g filter='url(#bl)'>`;
  for (let k = 0; k < 7; k++) {
    const c = p.rib[k % 4];
    defs += `<linearGradient id='au${k}' x1='0' y1='0' x2='0' y2='1'><stop offset='0' stop-color='${c}' stop-opacity='0'/><stop offset='.5' stop-color='${c}' stop-opacity='.65'/><stop offset='1' stop-color='${c}' stop-opacity='0'/></linearGradient>`;
    const x0 = -100 + k * 240 + r() * 120, w = 90 + r() * 170, a = 80 + r() * 220, b = 80 + r() * 220, d = 60 + r() * 200;
    body += `<path d='M${f1(x0)} -60 C ${f1(x0 + a)} 260, ${f1(x0 - b)} 560, ${f1(x0 + d)} 980 L ${f1(x0 + d + w)} 980 C ${f1(x0 - b + w)} 560, ${f1(x0 + a + w)} 260, ${f1(x0 + w)} -60 Z' fill='url(#au${k})'/>`;
  }
  body += '</g>';
  for (let i = 0; i < 14; i++) {
    const x = 40 + i * 115 + r() * 40, a = 60 + r() * 160;
    body += `<path d='M${f1(x)} -20 C ${f1(x + a)} 280, ${f1(x - a)} 600, ${f1(x + a / 2)} 940' fill='none' stroke='#fff' stroke-opacity='${(0.06 + r() * 0.14).toFixed(2)}' stroke-width='1'/>`;
  }
  return { defs, body, over: '' };
};
CLAUDE_MODES.ripples = (p, r, W) => {
  const defs = `<radialGradient id='rc'><stop offset='0' stop-color='#fff' stop-opacity='.9'/><stop offset='.3' stop-color='${p.glow}' stop-opacity='.4'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient>`;
  let body = '', over = '';
  const squash = 0.3 + r() * 0.2;
  const rings = (fx, fy, n, maxR, strength) => {
    let s = `<ellipse cx='${f1(fx)}' cy='${f1(fy)}' rx='${f1(maxR * 0.2)}' ry='${f1(maxR * 0.2 * squash * 1.6)}' fill='url(#rc)' opacity='${strength.toFixed(2)}'/>`;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1), rad = 22 + maxR * Math.pow(t, 1.45);
      const op = (strength * (0.62 * Math.pow(1 - t, 1.2) + 0.05)).toFixed(2);
      const sw = (0.8 + 2.6 * (1 - t)).toFixed(1);
      const col = i % 5 === 2 ? '#fff' : p.rib[i % 2];
      s += `<ellipse cx='${f1(fx)}' cy='${f1(fy)}' rx='${f1(rad)}' ry='${f1(rad * squash)}' fill='none' stroke='${col}' stroke-opacity='${op}' stroke-width='${sw}'/>`;
      if (i % 6 === 0) s += `<ellipse cx='${f1(fx)}' cy='${f1(fy)}' rx='${f1(rad)}' ry='${f1(rad * squash)}' fill='none' stroke='${p.glow}' stroke-opacity='${(strength * 0.08).toFixed(2)}' stroke-width='16'/>`;
    }
    return s;
  };
  const fx = W * (0.3 + 0.4 * r()), fy = CLAUDE_H * (0.42 + 0.28 * r());
  over += rings(fx, fy, 36 + Math.floor(r() * 8), Math.max(1400, W * 0.9), 1);
  const fx2 = W - fx + (r() - 0.5) * 300, fy2 = CLAUDE_H * (0.2 + 0.5 * r());
  over += rings(fx2, fy2, 18, 620, 0.55);
  for (let i = 0; i < 10; i++) {
    const y = 80 + i * 80 + r() * 30, a = 60 + r() * 140;
    body += `<path d='M-50 ${f1(y)} C 450 ${f1(y - a)}, 1000 ${f1(y + a)}, 1650 ${f1(y - a / 2)}' fill='none' stroke='#fff' stroke-opacity='${(0.05 + r() * 0.1).toFixed(2)}' stroke-width='1'/>`;
  }
  return { defs, body, over };
};
CLAUDE_MODES.orbs = (p, r, W) => {
  let defs = `<radialGradient id='ob' cx='.5' cy='.5' r='.5'><stop offset='0' stop-color='${p.rib[1]}' stop-opacity='.06'/><stop offset='.62' stop-color='${p.rib[0]}' stop-opacity='.16'/><stop offset='.9' stop-color='#fff' stop-opacity='.42'/><stop offset='1' stop-color='#fff' stop-opacity='0'/></radialGradient>`;
  defs += `<radialGradient id='obB' cx='.66' cy='.86' r='.5'><stop offset='0' stop-color='${p.rib[0]}' stop-opacity='.5'/><stop offset='1' stop-color='${p.rib[0]}' stop-opacity='0'/></radialGradient>`;
  defs += `<linearGradient id='obH' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#fff' stop-opacity='.75'/><stop offset='1' stop-color='#fff' stop-opacity='0'/></linearGradient>`;
  defs += `<filter id='obF' x='-30%' y='-30%' width='160%' height='160%'><feGaussianBlur stdDeviation='9'/></filter>`;
  let body = '', over = '';
  for (let i = 0; i < 9; i++) {
    const y = 60 + i * 95 + r() * 40, a = 60 + r() * 140;
    body += `<path d='M-50 ${f1(y)} C 450 ${f1(y - a)}, 1000 ${f1(y + a)}, 1650 ${f1(y - a / 2)}' fill='none' stroke='#fff' stroke-opacity='${(0.05 + r() * 0.1).toFixed(2)}' stroke-width='1'/>`;
  }
  over += `<g filter='url(#obF)'>`;
  const nFar = Math.max(7, Math.round(7 * W / CLAUDE_DW));
  for (let i = 0; i < nFar; i++) {
    const cx = r() * W, cy = r() * CLAUDE_H, rad = 110 + r() * 150;
    over += `<circle cx='${f1(cx)}' cy='${f1(cy)}' r='${f1(rad)}' fill='url(#ob)' opacity='${(0.55 + r() * 0.3).toFixed(2)}'/>`;
  }
  over += '</g>';
  const n = Math.max(10, Math.round((13 + Math.floor(r() * 6)) * W / CLAUDE_DW));
  for (let i = 0; i < n; i++) {
    const cx = r() * W, cy = r() * CLAUDE_H, rad = 22 + Math.pow(r(), 1.8) * 120;
    const o = (0.7 + r() * 0.3).toFixed(2);
    over += `<circle cx='${f1(cx)}' cy='${f1(cy)}' r='${f1(rad)}' fill='url(#ob)' opacity='${o}'/>`;
    over += `<circle cx='${f1(cx)}' cy='${f1(cy)}' r='${f1(rad)}' fill='url(#obB)' opacity='${o}'/>`;
    over += `<circle cx='${f1(cx)}' cy='${f1(cy)}' r='${f1(rad)}' fill='none' stroke='#fff' stroke-opacity='.28' stroke-width='1.2'/>`;
    const hx = cx - rad * 0.3, hy = cy - rad * 0.46;
    over += `<ellipse cx='${f1(hx)}' cy='${f1(hy)}' rx='${f1(rad * 0.42)}' ry='${f1(rad * 0.2)}' transform='rotate(-32 ${f1(hx)} ${f1(hy)})' fill='url(#obH)'/>`;
  }
  return { defs, body, over };
};
CLAUDE_MODES.stripes = (p, r, W) => {
  let defs = '', over = '';
  for (let k = 0; k < 4; k++) {
    defs += `<linearGradient id='st${k}' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='${p.rib[k]}' stop-opacity='0'/><stop offset='${(0.25 + r() * 0.1).toFixed(2)}' stop-color='${p.rib[k]}' stop-opacity='.75'/><stop offset='${(0.5 + r() * 0.1).toFixed(2)}' stop-color='${p.rib[k]}' stop-opacity='.2'/><stop offset='${(0.7 + r() * 0.08).toFixed(2)}' stop-color='${p.rib[k]}' stop-opacity='.65'/><stop offset='1' stop-color='${p.rib[k]}' stop-opacity='0'/></linearGradient>`;
  }
  const hd = Math.hypot(W / 2, CLAUDE_H / 2) + 60, ang = -(16 + r() * 18);
  over += `<g transform='rotate(${f1(ang)} ${f1(W / 2)} ${f1(CLAUDE_H / 2)})'>`;
  let y = CLAUDE_H / 2 - hd, k = 0;
  while (y < CLAUDE_H / 2 + hd) {
    const h = 14 + r() * 120, gap = 20 + r() * 70;
    over += `<rect x='${f1(W / 2 - hd - 100)}' y='${f1(y)}' width='${f1(2 * hd + 200)}' height='${f1(h)}' fill='url(#st${k % 4})' opacity='${(0.18 + r() * 0.5).toFixed(2)}'/>`;
    over += `<rect x='${f1(W / 2 - hd - 100)}' y='${f1(y)}' width='${f1(2 * hd + 200)}' height='1.2' fill='#fff' opacity='.35'/>`;
    y += h + gap; k++;
  }
  over += '</g>';
  return { defs, body: '', over };
};
// Claude's build(): draws one wallpaper as an SVG string, sized to
// the exact aspect ratio of the screen.
function claudeWallpaperSVG(p, aspect = 16 / 9) {
  const a = Math.min(3.6, Math.max(0.45, aspect || 16 / 9));
  const W = Math.round(CLAUDE_H * a), sx = W / CLAUDE_DW;
  const r = mulberry32(p.seed);
  for (let i = 0; i < 6; i++) r();
  const flip = r() < 0.5;
  const dirs = [[0, 0, 1, 1], [1, 0, 0, 1], [0, 1, 1, 0], [0.15, 0, 0.85, 1], [0, 0.25, 1, 0.75]];
  const d = dirs[Math.floor(r() * dirs.length)];
  let defs = `<linearGradient id='bg' x1='${d[0]}' y1='${d[1]}' x2='${d[2]}' y2='${d[3]}'><stop offset='0' stop-color='${p.bg[0]}'/><stop offset='.55' stop-color='${p.bg[1]}'/><stop offset='1' stop-color='${p.bg[2]}'/></linearGradient>`;
  defs += `<radialGradient id='g1'><stop offset='0' stop-color='${p.glow}' stop-opacity='.85'/><stop offset='1' stop-color='${p.glow}' stop-opacity='0'/></radialGradient>`;
  const g1x = W * (0.5 + 0.4 * r()), g1y = CLAUDE_H * (0.08 + 0.4 * r()), g1r = 560 + r() * 160;
  const g2x = W * (0.05 + 0.35 * r()), g2y = CLAUDE_H * (0.62 + 0.33 * r()), g2r = 360 + r() * 140;
  let body = `<rect width='${W}' height='${CLAUDE_H}' fill='url(#bg)'/>`;
  body += `<circle cx='${f1(g1x)}' cy='${f1(g1y)}' r='${f1(g1r)}' fill='url(#g1)'/>`;
  body += `<circle cx='${f1(g2x)}' cy='${f1(g2y)}' r='${f1(g2r)}' fill='url(#g1)' opacity='.5'/>`;
  const m = CLAUDE_MODES[p.mode](p, r, W);
  defs += m.defs;
  body += `<g transform='scale(${sx.toFixed(4)} 1)'>${m.body}</g>${m.over}${claudeDots(r, W, 24)}`;
  const inner = flip ? `<g transform='translate(${W} 0) scale(-1 1)'>${body}</g>` : body;
  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${W} ${CLAUDE_H}' preserveAspectRatio='xMidYMid slice'><defs>${defs}</defs>${inner}</svg>`;
}

// Wiring: Random by default; the menu can pin one wallpaper, and the
// pin (or Random) is remembered. "Your own picture" works like his.
// The one wallpaper control is the Settings window's picker (the
// old footer picker is gone) — wallSel points at it, and the
// hidden #wallFile input lives beside it in the Settings window.
const wallSel = $("setWall");
let wallMode = "random";       // "random" | palette index | "custom"
let curWall = 0, lastAspect = 0, customURL = null;
try {
  wallMode = window.localStorage.getItem("atracWallpaperMode") || "random";
  customURL = window.localStorage.getItem("atracWallpaperCustom") || null;
} catch (e) { /* storage unavailable */ }
if (wallSel) {
  wallSel.add(new Option("Random (surprise me)", "random"));
  PALETTES.forEach((p, i) => wallSel.add(new Option(p.name, i)));
  const customOpt = new Option(customURL ? "Your picture (change…)" : "Your own picture…", "custom");
  customOpt.id = "wallCustomOpt";
  wallSel.add(customOpt);
}
function saveWallMode() {
  try { window.localStorage.setItem("atracWallpaperMode", String(wallMode)); } catch (e) { /* ignore */ }
}
function setWall(i) {
  curWall = i;
  lastAspect = window.innerWidth / Math.max(1, window.innerHeight);
  const svg = wallpaperSVG(PALETTES[i], lastAspect);
  document.body.style.background = `url("data:image/svg+xml,${encodeURIComponent(svg)}") center / cover no-repeat`;
}
function setCustomWall(url) {
  customURL = url;
  document.body.style.background = `url("${url}") center / cover no-repeat`;
  const o = $("wallCustomOpt");
  if (o) o.textContent = "Your picture (change…)";
  const sw = $("setWall");
  if (sw) sw.value = "custom";
  try { window.localStorage.setItem("atracWallpaperCustom", url); } catch (e) { /* too big: session only */ }
}
function applyWallpaper() {
  if (wallMode === "custom" && customURL) { setCustomWall(customURL); return; }
  if (wallMode === "random" || isNaN(parseInt(wallMode, 10))) {
    setWall(Math.floor(Math.random() * PALETTES.length));
    return;
  }
  const wi = parseInt(wallMode, 10);
  // Guard: a stored index outside the current palette list (e.g. from
  // an older build) falls back to a random wallpaper, never a crash.
  setWall(wi >= 0 && wi < PALETTES.length ? wi : Math.floor(Math.random() * PALETTES.length));
}
if (wallSel) {
  wallSel.value = (wallMode === "custom" && !customURL) ? "random" : String(wallMode);
  applyWallpaper();
  wallSel.addEventListener("change", () => {
    if (wallSel.value === "custom") { const f = $("wallFile"); if (f) f.click(); return; }
    wallMode = wallSel.value;
    saveWallMode();
    applyWallpaper();
    syncSetWallSelect();
  });
}
const wallFileEl = $("wallFile");
if (wallFileEl) wallFileEl.addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) { if (wallSel) wallSel.value = String(wallMode); return; }
  const rd = new FileReader();
  rd.onload = () => {
    wallMode = "custom";
    saveWallMode();
    if (wallSel) wallSel.value = "custom";
    setCustomWall(rd.result);
  };
  rd.readAsDataURL(file);
});
let wallTimer;
window.addEventListener("resize", () => {
  if (wallMode === "custom") return;
  clearTimeout(wallTimer);
  wallTimer = setTimeout(() => {
    const a = window.innerWidth / Math.max(1, window.innerHeight);
    if (lastAspect && Math.abs(a - lastAspect) / lastAspect > 0.01) setWall(curWall);
  }, 150);
});

// ---------------- in-page windows: Playlist & Settings ----------------
// Windows 7 Aero windows that live in the page (never browser
// popups): glass frame, title-bar drag, edge/corner resize, and
// a zoom open/close animation out of / back into the button that
// opened them (skipped under prefers-reduced-motion).
function syncSetWallSelect() {
  const sw = $("setWall");
  if (sw && wallSel) sw.value = wallSel.value;
}

const windowZ = { next: 130 };
// Shared window machinery — title-bar dragging and edge/corner
// resizing — used by the in-page windows AND by the main window.
// hooks.onStart(e) runs before any geometry is read and may
// return false to veto the gesture (the main window uses it to
// leave its maximized state and to switch from CSS-centered to
// explicit geometry); hooks.onDone() runs when the gesture ends;
// hooks.clampGrab keeps the grab offset inside the window (the
// main window again, after a restore-from-maximized).
function attachTitlebarDrag(win, hooks = {}) {
  const tb = win.querySelector(".titlebar");
  if (!tb) return;
  tb.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".wbtn")) return;
    if (hooks.onStart && hooks.onStart(e) === false) return;
    const r = win.getBoundingClientRect();
    let gx = e.clientX - r.left, gy = e.clientY - r.top;
    if (hooks.clampGrab) {
      gx = Math.max(0, Math.min(r.width, gx));
      gy = Math.max(0, Math.min(r.height, gy));
    }
    const move = (ev) => {
      win.style.left = Math.max(-r.width + 80,
        Math.min(window.innerWidth - 80, ev.clientX - gx)) + "px";
      win.style.top = Math.max(0,
        Math.min(window.innerHeight - 30, ev.clientY - gy)) + "px";
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      if (hooks.onDone) hooks.onDone();
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  });
}
function attachResizeHandles(win, hooks = {}) {
  for (const dir of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
    const h = document.createElement("div");
    h.className = "wdwin-rz rz-" + dir;
    win.appendChild(h);
    h.addEventListener("pointerdown", (e) => {
      if (hooks.onStart && hooks.onStart(e) === false) return;
      e.preventDefault();
      const r0 = win.getBoundingClientRect();
      const x0 = e.clientX, y0 = e.clientY;
      const move = (ev) => {
        const dx = ev.clientX - x0, dy = ev.clientY - y0;
        let left = r0.left, top = r0.top, width = r0.width, height = r0.height;
        if (dir.includes("e")) width = Math.max(320, r0.width + dx);
        if (dir.includes("s")) height = Math.max(180, r0.height + dy);
        if (dir.includes("w")) { width = Math.max(320, r0.width - dx); left = r0.left + (r0.width - width); }
        if (dir.includes("n")) { height = Math.max(180, r0.height - dy); top = r0.top + (r0.height - height); }
        win.style.left = left + "px"; win.style.top = top + "px";
        win.style.width = width + "px"; win.style.height = height + "px";
      };
      const up = () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        if (hooks.onDone) hooks.onDone();
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
    });
  }
}
function setupWindow(win, openBtn, defaultRect) {
  function place() {
    const r = defaultRect();
    win.style.left = r.left + "px";
    win.style.top = r.top + "px";
    win.style.width = r.width + "px";
    if (r.height) win.style.height = r.height + "px";
    win.dataset.placed = "1";
  }
  function zoomAnim(fromBtn, opening) {
    if (reduceMotion) return;
    const br = fromBtn.getBoundingClientRect();
    const wr = win.getBoundingClientRect();
    if (!wr.width) return;
    const dx = (br.left + br.width / 2) - (wr.left + wr.width / 2);
    const dy = (br.top + br.height / 2) - (wr.top + wr.height / 2);
    const sx = Math.max(br.width / wr.width, 0.02);
    const sy = Math.max(br.height / wr.height, 0.02);
    const shrunk = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
    const full = "translate(0px, 0px) scale(1, 1)";
    win.animate(
      opening
        ? [{ transform: shrunk, opacity: 0.3 }, { transform: full, opacity: 1 }]
        : [{ transform: full, opacity: 1 }, { transform: shrunk, opacity: 0.3 }],
      { duration: opening ? 500 : 430, easing: "cubic-bezier(.3,.7,.3,1)" });
  }
  function show() {
    if (!win.dataset.placed) place();
    win.hidden = false;
    win.style.zIndex = ++windowZ.next;
    repaintAllRows();
    zoomAnim(openBtn, true);
  }
  function hide() {
    if (win.hidden) return;
    zoomAnim(openBtn, false);
    if (reduceMotion) { win.hidden = true; return; }
    // Hide when the zoom finishes; a timer guards engines where
    // animation events are scarce.
    let hid = false;
    const doHide = () => { if (!hid) { hid = true; win.hidden = true; } };
    const anims = win.getAnimations();
    if (anims.length) anims[anims.length - 1].finished.then(doHide, doHide);
    setTimeout(doHide, 500);
  }
  openBtn.addEventListener("click", () => { win.hidden ? show() : hide(); });
  const closeBtn = win.querySelector(".wdwin-close");
  if (closeBtn) closeBtn.addEventListener("click", hide);
  win.addEventListener("pointerdown", () => { win.style.zIndex = ++windowZ.next; });
  // Drag by the title bar, resize from every edge and corner —
  // the shared window machinery (also used by the main window).
  attachTitlebarDrag(win);
  attachResizeHandles(win);
  return { show, hide };
}

const playlistWinCtl = setupWindow($("playlistWin"), $("openPlaylist"), () => {
  const w = Math.min(940, window.innerWidth - 32);
  const h = Math.min(620, window.innerHeight - 48);
  return { left: (window.innerWidth - w) / 2, top: (window.innerHeight - h) / 2, width: w, height: h };
});
const settingsWinCtl = setupWindow($("settingsWin"), $("openSettings"), () => {
  // Default size 396×432 — the size Lola settled on (2026-11-24).
  const w = Math.min(396, window.innerWidth - 32);
  const h = Math.min(432, window.innerHeight - 48);
  return { left: Math.max(8, (window.innerWidth - w) / 2 + 70), top: 84, width: w, height: h };
});

// ---------------- Settings window wiring ----------------
for (const id of ["setDefaultRung", "setMinRung", "setMaxRung"]) {
  const sel = $(id);
  for (const kbps of LADDER_KBPS) {
    const o = document.createElement("option");
    o.value = kbps;
    o.textContent = kbps + " kbps";
    sel.appendChild(o);
  }
}
// ---------------- Window glass (Aero color) ----------------
const AERO_SWATCHES = [
  { name: "Default", hex: null },
  { name: "Clear", hex: "clear" },
  { name: "Red", hex: "#c23b2e" },
  { name: "Orange", hex: "#e07b28" },
  { name: "Amber", hex: "#e3a81c" },
  { name: "Green", hex: "#5da332" },
  { name: "Teal", hex: "#1f9e93" },
  { name: "Cyan", hex: "#2f9fd8" },
  { name: "Purple", hex: "#7a4fd0" },
  { name: "Pink", hex: "#e06fa8" },
  { name: "Graphite", hex: "#62686e" },
];
function applyAeroColor() {
  const st = settings.aeroStops;
  const root = document.documentElement.style;
  for (const [prop, key] of [["--glass-hi", "hi"], ["--glass-lo", "lo"],
                             ["--glass-hi-b", "hiB"], ["--glass-lo-b", "loB"]]) {
    if (st) root.setProperty(prop, st[key]);
    else root.removeProperty(prop); // back to the :root defaults
  }
}
const aeroSwatchWrap = $("aeroSwatches");
for (const sw of AERO_SWATCHES) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "swatch";
  b.title = sw.name;
  b.setAttribute("aria-label", `Glass color: ${sw.name}`);
  if (sw.hex) {
    const st = aeroStopsFor(sw.hex);
    b.style.background = `linear-gradient(180deg, rgb(${st.hi}), rgb(${st.lo}))`;
    b.dataset.hex = sw.hex;
  } else {
    b.style.background = "linear-gradient(180deg, rgb(180,220,255), rgb(110,170,235))";
    b.dataset.hex = "";
  }
  b.addEventListener("click", () => setAeroColor(sw.hex));
  aeroSwatchWrap.appendChild(b);
}
function syncAeroUI() {
  aeroSwatchWrap.querySelectorAll(".swatch").forEach((b) => {
    const hex = b.dataset.hex || null;
    b.classList.toggle("sel", hex === settings.aeroColor);
    b.setAttribute("aria-pressed", String(hex === settings.aeroColor));
  });
  if (typeof settings.aeroColor === "string" && settings.aeroColor.startsWith("#"))
    $("aeroCustom").value = settings.aeroColor;
  const slider = $("aeroIntensity");
  if (document.activeElement !== slider) slider.value = String(settings.aeroIntensity);
  $("aeroIntensityVal").textContent = `${settings.aeroIntensity}%`;
}
function setAeroColor(hex) {
  settings.aeroColor = hex;
  settings.aeroStops = aeroStopsFor(hex, settings.aeroIntensity);
  applyAeroColor();
  saveSettings();
  syncAeroUI();
}
function setAeroIntensity(n) {
  settings.aeroIntensity = Math.max(0, Math.min(100, Math.round(Number(n) || 0)));
  settings.aeroStops = aeroStopsFor(settings.aeroColor, settings.aeroIntensity);
  applyAeroColor();
  saveSettings();
  syncAeroUI();
}
$("aeroCustom").addEventListener("input", (e) => setAeroColor(e.target.value));
$("aeroIntensity").addEventListener("input", (e) => setAeroIntensity(e.target.value));

// ---------------- Performance (worker counts) ----------------
function syncWorkerSelects() {
  const hc = navigator.hardwareConcurrency;
  const cap = workerCap(hc);
  for (const [id, key] of [["setEncWorkers", "encodeWorkers"], ["setAuthWorkers", "authorWorkers"]]) {
    const sel = $(id);
    sel.innerHTML = "";
    const auto = document.createElement("option");
    auto.value = "auto";
    auto.textContent = "Auto (all cores − 1)";
    sel.appendChild(auto);
    for (let n = 1; n <= cap; n++) {
      const o = document.createElement("option");
      o.value = String(n);
      o.textContent = String(n);
      sel.appendChild(o);
    }
    const v = settings[key];
    sel.value = v === "auto" ? "auto" : String(Math.min(v, cap));
  }
  const info = $("workerInfo");
  if (info) info.textContent =
    `This machine reports ${hc || "?"} threads → ` +
    `encode ${resolveWorkerCount(settings.encodeWorkers, hc)}, ` +
    `author ${resolveWorkerCount(settings.authorWorkers, hc)} workers. ` +
    `Changes apply to the next build.`;
}

function syncSettingsUI() {
  $("setMode").value = settings.mode;
  $("setDefaultRung").value = String(settings.defaultKbps);
  $("setMinRung").value = String(settings.minKbps);
  $("setMaxRung").value = String(settings.maxKbps);
  $("setDefaultRow").style.display = settings.mode === "default" ? "" : "none";
  $("setMixedRow").style.display = settings.mode === "mixed" ? "" : "none";
  const t = $("patToggle");
  t.setAttribute("aria-checked", String(settings.patternOn));
  t.querySelector(".switchtext").textContent = settings.patternOn ? "On" : "Off";
  $("patFieldWrap").classList.toggle("open", settings.patternOn);
  if (document.activeElement !== $("patInput")) $("patInput").value = settings.pattern;
  if (document.activeElement !== $("setGroupBase")) $("setGroupBase").value = settings.groupBase;
  if (document.activeElement !== $("setDiscName")) $("setDiscName").value = settings.discName;
  syncAeroUI();
  syncWorkerSelects();
}
function settingsChanged(rerender) {
  saveSettings();
  syncSettingsUI();
  applySettingsToChrome();
  if (rerender) render();
  refresh();
}
$("setMode").addEventListener("change", (e) => {
  settings.mode = e.target.value;
  settingsChanged(true); // per-track control options follow the mode
});
$("setDefaultRung").addEventListener("change", (e) => {
  settings.defaultKbps = Number(e.target.value);
  settingsChanged(false);
});
$("setMinRung").addEventListener("change", (e) => {
  settings.minKbps = Number(e.target.value);
  if (settings.minKbps > settings.maxKbps) settings.maxKbps = settings.minKbps;
  settingsChanged(false);
});
$("setMaxRung").addEventListener("change", (e) => {
  settings.maxKbps = Number(e.target.value);
  if (settings.maxKbps < settings.minKbps) settings.minKbps = settings.maxKbps;
  settingsChanged(false);
});
$("patToggle").addEventListener("click", () => {
  settings.patternOn = !settings.patternOn;
  settingsChanged(false);
});
$("patInput").addEventListener("input", (e) => {
  settings.pattern = e.target.value;
  saveSettings();
});
$("setEncWorkers").addEventListener("change", (e) => {
  settings.encodeWorkers = e.target.value === "auto" ? "auto" : Number(e.target.value);
  settingsChanged(false);
});
$("setAuthWorkers").addEventListener("change", (e) => {
  settings.authorWorkers = e.target.value === "auto" ? "auto" : Number(e.target.value);
  settingsChanged(false);
});
$("setGroupBase").addEventListener("input", (e) => {
  settings.groupBase = e.target.value;
  saveSettings();
});
$("setDiscName").addEventListener("input", (e) => {
  settings.discName = e.target.value;
  saveSettings();
  applySettingsToChrome(); // the resting disc label follows at once
});
// (The Settings wallpaper picker is populated and wired in the
// wallpaper section above — it is the single wallpaper control.)
syncSettingsUI();
applyAeroColor();
applySettingsToChrome();

// Dropping files anywhere on the page (outside both library
// views) opens the playlist window and takes the files in —
// the drop zones keep their own handlers, and a drop landing
// elsewhere in the main page's library pane is taken in without
// popping the window open.
document.addEventListener("dragover", (e) => {
  if (e.dataTransfer && [...e.dataTransfer.types].includes("Files"))
    e.preventDefault();
});
document.addEventListener("drop", async (e) => {
  if (e.target.closest("#playlistWin") || e.target.closest("#drop") ||
      e.target.closest("#dropMain")) return;
  if (!e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault();
  if (!e.target.closest("#libraryPane")) playlistWinCtl.show();
  const items = e.dataTransfer.items;
  let usedEntries = false;
  if (items && items.length && typeof items[0].webkitGetAsEntry === "function") {
    const entries = [...items].map((i) => i.webkitGetAsEntry()).filter(Boolean);
    if (entries.some((en) => en.isDirectory)) {
      usedEntries = true;
      const collected = [], stats = { skipped: 0 };
      for (const en of entries) await walkEntry(en, 0, collected, stats);
      addCollected(collected, stats.skipped);
    }
  }
  if (!usedEntries) await addFilesSerial([...e.dataTransfer.files]);
});

// If a build checkpoint survived (the tab died mid-build), offer
// its resume now that the page is fully initialized.
checkCheckpointOffer();
