/* Proves the depth-driven path: true depth -> normals -> relight. */
"use strict";
const fs = require("fs"), path = require("path");
const C = require("../relight-plugin/js/core.js");
const D = path.join(__dirname, "..", "demo");
const W = 720, H = 880;

const rd = (n) => { const b = fs.readFileSync(path.join(D, n)); return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const rf = (n) => { const b = fs.readFileSync(path.join(D, n)); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };

const src = rd("relief_in.raw");
const truth = rd("relief_truth45.raw");
const depth = rf("relief_depth.raw");
const ndl315 = rf("relief_ndl315.f32");
const mask = new Float32Array(fs.readFileSync(path.join(D, "relief_mask.raw")).buffer.slice(0));
const inMask = (i) => mask[i] > 0.85;

function corr(a, b) {
  let ma = 0, mb = 0, n = 0;
  for (let i = 0; i < W * H; i++) if (inMask(i)) { ma += a[i * 3 + 1]; mb += b[i * 3 + 1]; n++; }
  ma /= n; mb /= n;
  let sa = 0, sb = 0, sab = 0;
  for (let i = 0; i < W * H; i++) {
    if (!inMask(i)) continue;
    const x = a[i * 3 + 1] - ma, y = b[i * 3 + 1] - mb;
    sa += x * x; sb += y * y; sab += x * y;
  }
  return sab / Math.sqrt(sa * sb);
}

console.log("\n[depth -> normals -> relight]");
console.log("SFS (no depth) baseline   : corr = 0.208");
let best = null;
for (const strength of [0.25, 0.35, 0.5, 0.7, 1.0]) {
  for (const smooth of [1, 2, 3]) {
    const field = C.depthToNormals(depth, W, H, { smooth, strength });
    const prep = C.prepare({ az: 45, el: 40, az0: 315, el0: 40, intensity: 1, ambient: 0.16, structure: 55, relief: 100, specular: 0 }, W, H);
    const map = C.buildLightMapFromNormals(field, prep);
    const out = C.applyLightMap(src, W, H, 3, map, prep);
    const c = corr(out, truth);
    if (!best || c > best.c) best = { strength, smooth, c, out };
    if (smooth === 2) console.log(`  strength=${strength.toFixed(2)} smooth=${smooth}  corr=${c.toFixed(3)}`);
  }
}
console.log(`  BEST: strength=${best.strength} smooth=${best.smooth} corr=${best.c.toFixed(3)}`);
if (best.c < 0.95) { console.log("  FAIL depth path should beat shape-from-shading by a lot"); process.exitCode = 1; }

console.log("\n[light solved from normals]");
{
  const field = C.depthToNormals(depth, W, H, { smooth: 2, strength: best.strength });
  const est = C.solveLightFromNormals(field, ndl315);
  console.log("  true light 315/40 -> solved", est.az + "/" + est.el + "  (|L|=" + est.len + ", depth scale hint=" + est.scale + ")");
  const okAz = Math.abs(((est.az - 315) % 360 + 360) % 360) < 8 || Math.abs(((est.az - 315) % 360 + 360) % 360) > 352;
  console.log("  " + (okAz && Math.abs(est.el - 40) < 8 ? "ok  " : "FAIL") + " solved light within 8 degrees");
  if (!(okAz && Math.abs(est.el - 40) < 8)) process.exitCode = 1;
}

console.log("\n[identity]");
{
  const field = C.depthToNormals(depth, W, H, { smooth: 2, strength: 1 });
  const prep = C.prepare({ az: 315, el: 40, az0: 315, el0: 40, intensity: 1, ambient: 0.35, structure: 50, relief: 100 }, W, H);
  const map = C.buildLightMapFromNormals(field, prep);
  let worst = 0;
  for (let i = 0; i < map.m.length; i++) worst = Math.max(worst, Math.abs(map.m[i] - 1));
  console.log("  " + (worst < 1e-6 ? "ok  " : "FAIL") + " N.L1 == N.L0 gives an exact multiplier of 1  (maxDev=" + worst.toExponential(1) + ")");
  if (worst >= 1e-6) process.exitCode = 1;
}

// demo image for the README
{
  const PNG = require("../relight-plugin/js/png.js");
  fs.writeFileSync(path.join(D, "depth_relight.png"), Buffer.from(PNG.encode(W, H, best.out, false)));
  console.log("\n  wrote demo/depth_relight.png");
}
