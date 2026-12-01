/* Does the automatic classifier put skin on skin, hair on hair, fabric on cloth? */
"use strict";
const fs = require("fs"), path = require("path");
const C = require("../relight-plugin/js/core.js");
const D = path.join(__dirname, "..", "demo");
const W = 480, H = 400;

const raw = fs.readFileSync(path.join(D, "mat_scene.raw"));
const rgb = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
const regRaw = fs.readFileSync(path.join(D, "mat_scene_region.raw"));
const region = new Uint8Array(regRaw.buffer.slice(regRaw.byteOffset, regRaw.byteOffset + regRaw.length));

console.log("\n[auto material classification]");
const mat = C.classifyMaterials(rgb, W, H, 3);
console.log("  global share:", mat.names.map((n, k) => n + " " + mat.stats[k] + "%").join("  "));

const labels = { 1: "skin", 2: "hair", 3: "fabric" };
let fails = 0;
for (const code of [1, 2, 3]) {
  const sums = new Array(5).fill(0);
  let n = 0;
  for (let i = 0; i < W * H; i++) {
    if (region[i] !== code) continue;
    let tot = 0;
    for (let k = 0; k < 5; k++) tot += mat.weights[k][i];
    if (tot < 1e-6) continue;
    for (let k = 0; k < 5; k++) sums[k] += mat.weights[k][i] / tot;
    n++;
  }
  const shares = sums.map((s) => s / n);
  const best = shares.indexOf(Math.max(...shares));
  const pct = shares.map((s) => (s * 100).toFixed(0) + "%").join(" / ");
  const ok = mat.names[best] === labels[code];
  console.log(`  ${ok ? "ok  " : "FAIL"} region ${labels[code].padEnd(6)} -> ${mat.names[best].padEnd(6)}  [${pct}]`);
  if (!ok) fails++;
}

// the classifier must be cheap enough to run on every document change
const t0 = Date.now();
for (let i = 0; i < 5; i++) C.classifyMaterials(rgb, W, H, 3);
console.log(`  5x classify on 480x400: ${Date.now() - t0} ms`);

// and it must feed the material shader without zeroing anything out
{
  const field = { sx: new Float32Array(W * H), sy: new Float32Array(W * H), w: W, h: H };
  const prep = C.prepare({ az: 60, el: 40, az0: 300, el0: 40, intensity: 1, ambient: 0.3, specular: 60 }, W, H);
  const map = C.buildMaterialLightMap(field, prep, mat);
  let bad = 0;
  for (let i = 0; i < W * H; i++) if (!isFinite(map.m[i]) || map.m[i] <= 0) bad++;
  const ok = bad === 0;
  console.log(`  ${ok ? "ok  " : "FAIL"} material map has no zero/NaN multipliers (${bad} bad)`);
  if (!ok) fails++;
}

console.log(fails ? "\n" + fails + " failure(s)" : "\nall good");
process.exitCode = fails ? 1 : 0;
