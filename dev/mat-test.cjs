/* Material-aware shading: do skin / hair / fabric actually answer light differently? */
"use strict";
const C = require("../relight-plugin/js/core.js");

const W = 640, H = 420;
const R = 170, CX = W / 2, CY = H / 2;

const sx = new Float32Array(W * H), sy = new Float32Array(W * H), inside = new Uint8Array(W * H);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const dx = (x + 0.5 - CX) / R, dy = (y + 0.5 - CY) / R;
    const r2 = dx * dx + dy * dy;
    const i = y * W + x;
    if (r2 >= 1) continue;
    inside[i] = 1;
    const nz = Math.sqrt(1 - r2);
    sx[i] = dx / nz;
    sy[i] = dy / nz;
  }
}
const field = { sx, sy, w: W, h: H };

const names = ["fabric", "skin", "hair"];
const weights = names.map(() => new Float32Array(W * H));
for (let i = 0; i < W * H; i++) {
  if (!inside[i]) continue;
  const t = (i % W) / W;
  if (t < 1 / 3) weights[0][i] = 1;
  else if (t < 2 / 3) weights[1][i] = 1;
  else weights[2][i] = 1;
}
const theta = new Float32Array(W * H), coh = new Float32Array(W * H).fill(0.9);
const mats = { names, weights, tensor: { theta, coh, w: W, h: H } };

function shade(az, el, anisoOn) {
  const prep = C.prepare({ az, el, az0: 0, el0: 40, intensity: 1, ambient: 0.2, specular: 100 }, W, H);
  if (!anisoOn) {
    const m2 = { names, weights, tensor: null };
    return C.buildMaterialLightMap(field, prep, m2);
  }
  return C.buildMaterialLightMap(field, prep, mats);
}

let fails = 0;
function ok(name, cond, info) {
  console.log("  " + (cond ? "ok  " : "FAIL") + " " + name + (info ? "   " + info : ""));
  if (!cond) fails++;
}

{
  const idp = C.prepare({ az: 40, el: 45, az0: 40, el0: 45, intensity: 1, ambient: 0.2, specular: 100 }, W, H);
  const map = C.buildMaterialLightMap(field, idp, mats);
  let worst = 0;
  for (let i = 0; i < W * H; i++) if (inside[i]) worst = Math.max(worst, Math.abs(map.m[i] - 1));
  ok("identity holds with materials", worst < 1e-6, "maxDev=" + worst.toExponential(1));
}

const map = shade(90, 35, true);
const sp = map.s;

function band(k) {
  let peak = 0, sum = 0, n = 0, hi = 0;
  for (let i = 0; i < W * H; i++) {
    if (weights[k][i] < 0.5) continue;
    n++;
    peak = Math.max(peak, sp[i]);
    sum += sp[i];
  }
  const mean = sum / n;
  for (let i = 0; i < W * H; i++) {
    if (weights[k][i] < 0.5) continue;
    if (sp[i] > peak * 0.5) hi++;
  }
  return { peak, mean, concentration: peak / (mean || 1e-6), cover: hi / n };
}
const fabric = band(0), skin = band(1), hair = band(2);
console.log(`     fabric peak=${fabric.peak.toFixed(2)} conc=${fabric.concentration.toFixed(1)} cover=${(fabric.cover * 100).toFixed(1)}%`);
console.log(`     skin   peak=${skin.peak.toFixed(2)} conc=${skin.concentration.toFixed(1)} cover=${(skin.cover * 100).toFixed(1)}%`);
console.log(`     hair   peak=${hair.peak.toFixed(2)} conc=${hair.concentration.toFixed(1)} cover=${(hair.cover * 100).toFixed(1)}%`);

ok("fabric sheens instead of hot-spotting", fabric.concentration < skin.concentration * 0.5, "conc " + fabric.concentration.toFixed(1) + " vs skin " + skin.concentration.toFixed(1));
ok("hair makes a band, skin makes a spot", hair.cover > skin.cover * 2, (hair.cover * 100).toFixed(1) + "% vs " + (skin.cover * 100).toFixed(1) + "%");

// anisotropy: turning it on must stretch the hair highlight along one axis
{
  const iso = shade(90, 35, false).s;
  let n = 0, mx = 0, my = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (weights[2][i] < 0.5) continue;
    const w = Math.max(0, sp[i] - iso[i]);
    if (w <= 0) continue;
    n += w; mx += x * w; my += y * w;
  }
  let sxx = 0, syy = 0;
  if (n > 0) {
    mx /= n; my /= n;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (weights[2][i] < 0.5) continue;
      const w = Math.max(0, sp[i] - iso[i]);
      if (w <= 0) continue;
      sxx += w * (x - mx) * (x - mx);
      syy += w * (y - my) * (y - my);
    }
    sxx /= n; syy /= n;
  }
  const ax = Math.sqrt(sxx), ay = Math.sqrt(syy);
  const ratio = Math.max(ax, ay) / Math.max(1e-6, Math.min(ax, ay));
  console.log(`     hair highlight (aniso minus isotropic): ${ax.toFixed(1)}px x ${ay.toFixed(1)}px  elongation=${ratio.toFixed(2)}`);
  ok("strand direction makes the hair highlight anisotropic", ratio > 1.2, "elongation=" + ratio.toFixed(2));
}

// a soft mask must not leave a specular seam
{
  const soft = [new Float32Array(W * H), new Float32Array(W * H)];
  for (let i = 0; i < W * H; i++) {
    if (!inside[i]) continue;
    const t = (i % W) / W;
    soft[0][i] = Math.max(0, Math.min(1, (t - 0.45) / 0.1));
    soft[1][i] = 1 - soft[0][i];
  }
  const prep = C.prepare({ az: 90, el: 35, az0: 0, el0: 40, intensity: 1, ambient: 0.2, specular: 100 }, W, H);
  const a = C.buildMaterialLightMap(field, prep, { names: ["skin", "hair"], weights: soft, tensor: mats.tensor });
  let maxJump = 0;
  const y0 = CY | 0;
  for (let x = Math.round(W * 0.4); x < Math.round(W * 0.7); x++) {
    const i = y0 * W + x;
    if (!inside[i] || !inside[i - 1]) continue;
    maxJump = Math.max(maxJump, Math.abs(a.s[i] - a.s[i - 1]));
  }
  ok("soft mask blends without a specular seam", maxJump < 0.05, "maxStep=" + maxJump.toFixed(3));
}

console.log(fails ? "\n" + fails + " failure(s)" : "\nall good");
process.exitCode = fails ? 1 : 0;
