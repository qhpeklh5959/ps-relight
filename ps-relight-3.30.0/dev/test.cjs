/*
 * Test suite for the relight core + PNG encoder. Not shipped with the plugin.
 *   node dev/test.cjs
 */
"use strict";
const path = require("path");
const fs = require("fs");
const C = require(path.join(__dirname, "..", "relight-plugin", "js", "core.js"));
const P = require(path.join(__dirname, "..", "relight-plugin", "js", "png.js"));
const D = path.join(__dirname, "..", "demo");
if (!fs.existsSync(path.join(D, "relief_in.raw"))) {
  console.error("missing synthetic test data — run `python3 dev/scene.py` first (needs numpy + Pillow)");
  process.exit(2);
}

let pass = 0;
let fail = 0;
function ok(name, cond, info) {
  if (cond) {
    pass++;
    console.log("  ok   " + name + (info ? "   " + info : ""));
  } else {
    fail++;
    console.log("  FAIL " + name + (info ? "   " + info : ""));
  }
}
function close(name, got, want, tol) {
  ok(name, Math.abs(got - want) <= tol, "got=" + (Math.round(got * 1000) / 1000) + " tol=" + tol);
}

/* ---------------- colour ---------------- */
console.log("\n[colour]");
let maxInv = 0;
for (let i = 0; i < 256; i++) maxInv = Math.max(maxInv, Math.abs(C.encodeLinear(C.srgbToLinearTable[i]) - i));
ok("sRGB roundtrip within 1 level", maxInv <= 1, "maxErr=" + maxInv);
close("encodeLinear(0)", C.encodeLinear(0), 0, 0);
close("encodeLinear(1)", C.encodeLinear(1), 255, 0);
close("encodeLinear(4) clamps", C.encodeLinear(4), 255, 0);

const lum3 = (t) => 0.2126 * t[0] + 0.7152 * t[1] + 0.0722 * t[2];
const neutral = C.tintVector(5600, 0);
const warm = C.tintVector(2600, 0);
const cool = C.tintVector(10000, 0);
close("5600K is exactly neutral", Math.max(...neutral.map((v) => Math.abs(v - 1))), 0, 1e-9);
close("neutral luminance", lum3(neutral), 1, 1e-9);
close("warm keeps luminance", lum3(warm), 1, 1e-6);
ok("2600K warmer than 5600K", warm[0] / warm[2] > neutral[0] / neutral[2], "r/b=" + (warm[0] / warm[2]).toFixed(2));
ok("10000K cooler than 5600K", cool[0] / cool[2] < neutral[0] / neutral[2], "r/b=" + (cool[0] / cool[2]).toFixed(2));
ok("tint>0 pushes green", C.tintVector(5600, 50)[1] > 1);

/* ---------------- blur / percentiles ---------------- */
console.log("\n[blur, percentiles]");
{
  const W = 120, H = 96;
  const flat = new Float32Array(W * H).fill(0.42);
  const fb = C.blur(flat, W, H, 9);
  let worst = 0;
  for (let i = 0; i < fb.length; i++) worst = Math.max(worst, Math.abs(fb[i] - 0.42));
  close("blur of a constant is constant", worst, 0, 1e-6);

  const ramp = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) ramp[y * W + x] = x / (W - 1);
  const rb = C.blur(ramp, W, H, 6);
  let rw = 0;
  for (let y = 24; y < H - 24; y++) for (let x = 24; x < W - 24; x++) rw = Math.max(rw, Math.abs(rb[y * W + x] - ramp[y * W + x]));
  close("blur preserves a ramp (interior)", rw, 0, 2e-3);

  const pr = C.percentiles(ramp, 0.02, 0.98);
  close("2% percentile of a ramp", pr[0], 0.02, 0.02);
  close("98% percentile of a ramp", pr[1], 0.98, 0.02);
}

/* ---------------- synthetic sphere ---------------- */
function sphere(size, az0, el0, opts) {
  const o = Object.assign({ albedo: [0.82, 0.74, 0.66], ambient: 0.05, key: 1.0, spec: 0.12, shin: 40, bg: 20 }, opts || {});
  const d = new Uint8Array(size * size * 3);
  const a = (az0 * Math.PI) / 180;
  const e = (el0 * Math.PI) / 180;
  const L = [Math.sin(a) * Math.cos(e), -Math.cos(a) * Math.cos(e), Math.sin(e)];
  let H = [L[0], L[1], L[2] + 1];
  const hl = Math.hypot(H[0], H[1], H[2]);
  H = [H[0] / hl, H[1] / hl, H[2] / hl];
  const R = size * 0.42;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - size / 2) / R;
      const dy = (y + 0.5 - size / 2) / R;
      const r2 = dx * dx + dy * dy;
      const p = (y * size + x) * 3;
      if (r2 > 1) {
        d[p] = o.bg; d[p + 1] = o.bg; d[p + 2] = o.bg + 2;
        continue;
      }
      const dz = Math.sqrt(1 - r2);
      const ndl = Math.max(0, dx * L[0] + dy * L[1] + dz * L[2]);
      const ndh = Math.max(0, dx * H[0] + dy * H[1] + dz * H[2]);
      const sp = o.spec * Math.pow(ndh, o.shin);
      for (let c = 0; c < 3; c++) d[p + c] = C.encodeLinear(o.albedo[c] * (o.ambient + o.key * ndl) + sp);
    }
  }
  return d;
}
function insideMask(size, i, margin) {
  const R = size * 0.42 - (margin || 0);
  const x = i % size, y = (i / size) | 0;
  const dx = x - size / 2, dy = y - size / 2;
  return dx * dx + dy * dy < R * R;
}
// Correlation / MAE over the green channel of every *pixel* `i` where mask(i) is true.
function corr(a, b, mask) {
  let ma = 0, mb = 0, n = 0;
  for (let i = 0; i < a.length / 3; i++) if (!mask || mask(i)) { ma += a[i * 3 + 1]; mb += b[i * 3 + 1]; n++; }
  ma /= n; mb /= n;
  let sa = 0, sb = 0, sab = 0;
  for (let i = 0; i < a.length / 3; i++) {
    if (mask && !mask(i)) continue;
    const da = a[i * 3 + 1] - ma, db = b[i * 3 + 1] - mb;
    sa += da * da; sb += db * db; sab += da * db;
  }
  return sab / Math.sqrt(sa * sb);
}
// Correlation of the change each pass makes. This is strength independent: a
// deliberately gentle relight still scores high if it moves in the right way.
function dcorr(a, b, ref, mask) {
  const n = a.length / 3;
  const da = new Float64Array(n);
  const db = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const same = !mask || mask(i);
    const r = ref ? ref[i * 3 + 1] : 0;
    da[i] = same ? a[i * 3 + 1] - r : 0;
    db[i] = same ? b[i * 3 + 1] - r : 0;
  }
  let ma = 0, mb = 0, cnt = 0;
  for (let i = 0; i < n; i++) if (!mask || mask(i)) { ma += da[i]; mb += db[i]; cnt++; }
  ma /= cnt; mb /= cnt;
  let sa = 0, sb = 0, sab = 0;
  for (let i = 0; i < n; i++) {
    if (mask && !mask(i)) continue;
    const x = da[i] - ma, y = db[i] - mb;
    sa += x * x; sb += y * y; sab += x * y;
  }
  return sa > 0 && sb > 0 ? sab / Math.sqrt(sa * sb) : 0;
}

function mae(a, b, mask) {
  let s = 0, n = 0;
  for (let i = 0; i < a.length / 3; i++) if (!mask || mask(i)) { s += Math.abs(a[i * 3 + 1] - b[i * 3 + 1]); n++; }
  return s / n;
}

/* ---------------- identity ---------------- */
console.log("\n[identity]");
{
  const size = 240;
  const img = sphere(size, 40, 45);
  let worst = 0;
  const lights = [[40, 45], [300, 12], [0, 80], [180, 65]];
  for (const [az, el] of lights) {
    const out = C.render(img, size, size, 3, {
      az, el, az0: az, el0: el, intensity: 1, ambient: 0.35,
      structure: 50, relief: 100, temp: 5600, tint: 0, specular: 0, exposure: 0
    });
    for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - img[i]));
  }
  ok("same light in and out leaves the pixels alone", worst <= 1, "maxDiff=" + worst);
}
{
  const size = 200;
  const img = sphere(size, 0, 40);
  const out = C.render(img, size, size, 3, {
    az: 90, el: 40, az0: 0, el0: 40, intensity: 0, ambient: 0.35, structure: 50, temp: 5600
  });
  let worst = 0;
  for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - img[i]));
  ok("intensity 0 is a no-op", worst <= 1, "maxDiff=" + worst);
}
{
  const d = new Uint8Array(30 * 20 * 3).fill(128);
  const out = C.render(d, 30, 20, 3, { az: 210, el: 15, az0: 10, el0: 80, intensity: 2, ambient: 0.1, structure: 70, temp: 5600 });
  let worst = 0;
  for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - d[i]));
  ok("flat image produces no invented shading", worst <= 2, "maxDiff=" + worst);
}

/* ---------------- gentleness: never repaint the picture ---------------- */
console.log("\n[gentleness]");
{
  const size = 260;
  const img = sphere(size, 315, 40);
  const lights = [[90, 30], [200, 20], [45, 60], [270, 10]];
  let lo = 1e9, hi = -1e9;
  for (const [az, el] of lights) {
    const lum = C.luminance(img, size, size, 3);
    const prep = C.prepare({ az, el, az0: 315, el0: 40, intensity: 1.2, ambient: 0.35, structure: 50, relief: 100 }, size, size);
    const map = C.buildLightMap(lum, size, size, prep);
    for (let i = 0; i < map.m.length; i++) { lo = Math.min(lo, map.m[i]); hi = Math.max(hi, map.m[i]); }
  }
  ok("the multiplier stays in a relighting range, not a repaint range", lo >= 0.78 && hi <= 1.27,
    "multiplier in [" + lo.toFixed(3) + ", " + hi.toFixed(3) + "]");

  // texture contrast has to survive: compare the high frequency energy before/after
  const out = C.render(img, size, size, 3, { az: 90, el: 30, az0: 315, el0: 40, intensity: 1.2, ambient: 0.35, structure: 50, relief: 100, temp: 5600 });
  const lumIn = C.luminance(img, size, size, 3);
  const lumOut = C.luminance(out, size, size, 3);
  const lowIn = C.blur(lumIn, size, size, 3);
  const lowOut = C.blur(lumOut, size, size, 3);
  let eIn = 0, eOut = 0, cross = 0, ma = 0, mb = 0, n = 0;
  const hfIn = new Float64Array(lumIn.length);
  const hfOut = new Float64Array(lumIn.length);
  for (let i = 0; i < lumIn.length; i++) {
    hfIn[i] = lumIn[i] - lowIn[i];
    hfOut[i] = lumOut[i] - lowOut[i];
    eIn += hfIn[i] * hfIn[i];
    eOut += hfOut[i] * hfOut[i];
    ma += hfIn[i];
    mb += hfOut[i];
    n++;
  }
  ma /= n;
  mb /= n;
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    cross += (hfIn[i] - ma) * (hfOut[i] - mb);
    sa += (hfIn[i] - ma) * (hfIn[i] - ma);
    sb += (hfOut[i] - mb) * (hfOut[i] - mb);
  }
  const ratio = Math.sqrt(eOut / eIn);
  const corr = cross / Math.sqrt(sa * sb);
  ok("texture is scaled by the light, not repainted", corr > 0.95, "high-freq corr=" + corr.toFixed(3));
  ok("texture contrast stays in a sane range", ratio > 0.75 && ratio < 1.25, "texture energy ratio=" + ratio.toFixed(3));
}

/* ---------------- relighting behaviour ---------------- */
console.log("\n[relighting]");
{
  const size = 300;
  const moves = [
    [0, 45, 90, 40],
    [0, 45, 180, 40],
    [315, 40, 45, 40],
    [45, 40, 315, 40]
  ];
  let worstCorr = 1;
  for (const [fa, fe, ta, te] of moves) {
    const img = sphere(size, fa, fe);
    const truth = sphere(size, ta, te);
    const out = C.render(img, size, size, 3, {
      az: ta, el: te, az0: fa, el0: fe, intensity: 1, ambient: 0.05, structure: 50, relief: 100, temp: 5600
    });
    const mask = (i) => insideMask(size, i, 8);
    const c = dcorr(out, truth, img, mask);
    worstCorr = Math.min(worstCorr, c);
    console.log(`     ${fa}/${fe} -> ${ta}/${te}   change-corr=${c.toFixed(3)} mae=${mae(out, truth, mask).toFixed(1)}`);
  }
  ok("the relight moves the shading the way a true re-render would", worstCorr > 0.6, "minChangeCorr=" + worstCorr.toFixed(3));
}
{
  const size = 240;
  const img = sphere(size, 0, 45);
  const mask = (i) => insideMask(size, i, 14);
  function halfMeans(buf) {
    let l = 0, r = 0, nl = 0, nr = 0;
    for (let i = 0; i < buf.length / 3; i++) {
      if (!mask(i)) continue;
      const x = i % size;
      const v = buf[i * 3 + 1];
      if (x < size / 2) { l += v; nl++; } else { r += v; nr++; }
    }
    return [l / nl, r / nr];
  }
  const toRight = C.render(img, size, size, 3, { az: 90, el: 40, az0: 0, el0: 45, intensity: 1, ambient: 0.25, structure: 50 });
  const toLeft = C.render(img, size, size, 3, { az: 270, el: 40, az0: 0, el0: 45, intensity: 1, ambient: 0.25, structure: 50 });
  const r = halfMeans(toRight);
  const l = halfMeans(toLeft);
  console.log(`     az90 L/R=${r[0].toFixed(1)}/${r[1].toFixed(1)}   az270 L/R=${l[0].toFixed(1)}/${l[1].toFixed(1)}`);
  ok("light from the right brightens the right", r[1] > r[0] + 15);
  ok("light from the left brightens the left", l[0] > l[1] + 15);
}

/* ---------------- light estimation ---------------- */
console.log("\n[light estimation]");
{
  let worst = 0;
  for (let az = 0; az < 360; az += 45) {
    const img = sphere(240, az, 40);
    const est = C.estimateLight(C.luminance(img, 240, 240, 3), 240, 240, {});
    const raw = (((est.az - az) % 360) + 360) % 360;
    worst = Math.max(worst, raw > 180 ? 360 - raw : raw);
  }
  ok("sphere azimuth recovered within 5 degrees", worst <= 5, "maxErr=" + worst.toFixed(1));

  const meta = JSON.parse(fs.readFileSync(path.join(D, "relief_meta.json"), "utf8"));
  const input = new Uint8Array(fs.readFileSync(path.join(D, "relief_in.raw")));
  const est = C.estimateLight(C.luminance(input, meta.w, meta.h, 3), meta.w, meta.h, {});
  const raw = Math.abs(est.az - meta.source.az);
  ok("relief azimuth recovered within 15 degrees", raw <= 15, `est=${est.az} true=${meta.source.az}`);
  ok("estimation never returns a nonsense azimuth", est.az >= 0 && est.az < 360);
}

/* ---------------- ground truth on the relief ---------------- */
console.log("\n[ground truth: bas-relief]");
{
  const meta = JSON.parse(fs.readFileSync(path.join(D, "relief_meta.json"), "utf8"));
  const W = meta.w, H = meta.h;
  const input = new Uint8Array(fs.readFileSync(path.join(D, "relief_in.raw")));
  const truth = new Uint8Array(fs.readFileSync(path.join(D, "relief_truth45.raw")));
  const maskBytes = fs.readFileSync(path.join(D, "relief_mask.raw"));
  const maskArr = new Float32Array(maskBytes.buffer.slice(maskBytes.byteOffset, maskBytes.byteOffset + maskBytes.length));
  const inside = [];
  const outside = [];
  for (let i = 0; i < W * H; i++) (maskArr[i] > 0.85 ? inside : maskArr[i] < 0.05 ? outside : []).push(i);
  const inMask = (i) => maskArr[i] > 0.85;

  const out = C.render(input, W, H, 3, {
    az: 45, el: 40, az0: 315, el0: 40, intensity: 1, ambient: 0.16, structure: 55, relief: 100, temp: 5600
  });
  const c = dcorr(out, truth, input, inMask);
  console.log("     change-corr=" + c.toFixed(3) + " mae=" + mae(out, truth, inMask).toFixed(1)
    + "  (shallow reliefs are the hard case for shape-from-shading)");
  ok("relief relight is at least directionally right (change-corr > 0.15)", c > 0.15, "changeCorr=" + c.toFixed(3));

  let bg = 0;
  for (const i of outside) bg += Math.abs(out[i * 3 + 1] - input[i * 3 + 1]);
  bg /= outside.length;
  ok("background is not lifted by the relight", bg < 8, "meanAbsShift=" + bg.toFixed(1));
}

/* ---------------- depth driven path ---------------- */
console.log("\n[depth path]");
{
  const W = 720, H = 880;
  const rf = (n) => {
    const b = fs.readFileSync(path.join(D, n));
    return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  };
  if (fs.existsSync(path.join(D, "relief_depth.raw"))) {
    const depth = rf("relief_depth.raw");
    const ndl0 = rf("relief_ndl315.f32");
    const input = new Uint8Array(fs.readFileSync(path.join(D, "relief_in.raw")));
    const truth = new Uint8Array(fs.readFileSync(path.join(D, "relief_truth45.raw")));
    const maskArr = rf("relief_mask.raw");
    const inMask = (i) => maskArr[i] > 0.85;

    const field = C.depthToNormals(depth, W, H, { smooth: 2, strength: 0.35 });
    const prep = C.prepare({ az: 45, el: 40, az0: 315, el0: 40, intensity: 1, ambient: 0.16, structure: 55, relief: 100, specular: 0 }, W, H);
    const out = C.applyLightMap(input, W, H, 3, C.buildLightMapFromNormals(field, prep), prep);
    const c = dcorr(out, truth, input, inMask);
    console.log("     depth-driven change-corr=" + c.toFixed(3));
    ok("depth normals beat shape-from-shading (change-corr > 0.9)", c > 0.9, "changeCorr=" + c.toFixed(3));

    const est = C.solveLightFromNormals(field, ndl0);
    const dAz = Math.min(Math.abs(est.az - 315), 360 - Math.abs(est.az - 315));
    console.log("     solved light " + est.az + "/" + est.el + " (true 315/40)");
    ok("light solved from depth is within 8 degrees", dAz < 8 && Math.abs(est.el - 40) < 8);

    const idp = C.prepare({ az: 315, el: 40, az0: 315, el0: 40, intensity: 1, ambient: 0.35 }, W, H);
    const idm = C.buildLightMapFromNormals(field, idp).m;
    let worst = 0;
    for (let i = 0; i < idm.length; i++) worst = Math.max(worst, Math.abs(idm[i] - 1));
    ok("depth path keeps the exact identity", worst < 1e-6, "maxDev=" + worst.toExponential(1));
  } else {
    console.log("     (skipped: run dev/scene.py to generate relief_depth.raw)");
  }
}

/* ---------------- resolution independence ---------------- */
console.log("\n[resolution independence]");
{
  const p = { az: 200, el: 25, az0: 30, el0: 45, intensity: 1.2, ambient: 0.25, structure: 50, relief: 100, temp: 5200 };
  const big = sphere(400, 30, 45);
  const small = sphere(200, 30, 45);
  const b = C.render(big, 400, 400, 3, p);
  const s = C.render(small, 200, 200, 3, p);
  let sa = 0, sb = 0, n = 0, d = 0;
  for (let y = 60; y < 340; y += 5) {
    for (let x = 60; x < 340; x += 5) {
      if (!insideMask(400, y * 400 + x, 12)) continue;
      const a = b[(y * 400 + x) * 3 + 1];
      const c2 = s[((y / 2) | 0) * 200 * 3 + ((x / 2) | 0) * 3 + 1];
      sa += a; sb += c2; d += Math.abs(a - c2); n++;
    }
  }
  close("mean level matches across resolutions", sa / n, sb / n, 8);
  ok("pattern matches across resolutions (mae < 12)", d / n < 12, "mae=" + (d / n).toFixed(2));
}

/* ---------------- two resolution path ---------------- */
console.log("\n[two resolution path]");
{
  const size = 360;
  const img = sphere(size, 30, 45);
  const p = { az: 250, el: 30, az0: 30, el0: 45, intensity: 1.1, ambient: 0.3, structure: 50, temp: 6000, specular: 20 };
  const direct = C.render(img, size, size, 3, p);
  const half = sphere(180, 30, 45);
  const halfLum = C.luminance(half, 180, 180, 3);
  const twoStep = C.renderFromLowRes(img, size, size, 3, halfLum, 180, 180, p);
  const mask = (i) => insideMask(size, i, 10);
  close("low-res light map matches the single pass (mae)", mae(direct, twoStep, mask), 0, 8);
}

/* ---------------- specular, alpha, exposure ---------------- */
console.log("\n[extras]");
{
  const size = 200;
  const img = sphere(size, 0, 40);
  const plain = C.render(img, size, size, 3, { az: 120, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3, specular: 0 });
  const spec = C.render(img, size, size, 3, { az: 120, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3, specular: 60 });
  let lit = 0, total = 0;
  for (let i = 0; i < plain.length; i += 3) {
    if (!insideMask(size, i / 3, 0)) continue;
    total++;
    if (spec[i + 1] > plain[i + 1] + 8) lit++;
  }
  ok("specular adds a highlight when the light moves", lit > 0 && lit < total * 0.4, lit + "/" + total + " px");

  const stillSpec = C.render(img, size, size, 3, { az: 0, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3, specular: 60 });
  let worst = 0;
  for (let i = 0; i < stillSpec.length; i++) worst = Math.max(worst, Math.abs(stillSpec[i] - img[i]));
  ok("specular keeps the identity exact", worst <= 1, "maxDiff=" + worst);

  const warmOut = C.render(img, size, size, 3, { az: 0, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3, temp: 2600 });
  const base = C.render(img, size, size, 3, { az: 0, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3 });
  let rSum = 0, bSum = 0;
  for (let i = 0; i < warmOut.length; i += 3) { rSum += warmOut[i]; bSum += warmOut[i + 2]; }
  ok("warm light shifts the image warm", rSum > bSum, "r=" + rSum + " b=" + bSum);

  const up = C.render(img, size, size, 3, { az: 0, el: 40, az0: 0, el0: 40, intensity: 1, ambient: 0.3, exposure: 1 });
  let upSum = 0, baseSum = 0;
  for (let i = 0; i < up.length; i += 3) { upSum += up[i + 1]; baseSum += base[i + 1]; }
  ok("+1 EV brightens", upSum > baseSum * 1.2, (upSum / baseSum).toFixed(2) + "x");
}
{
  const w = 30, h = 20;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = (i * 7) % 256;
    rgba[i * 4 + 1] = 120;
    rgba[i * 4 + 2] = 60;
    rgba[i * 4 + 3] = (i * 13) % 256;
  }
  const out = C.render(rgba, w, h, 4, { az: 40, el: 40, az0: 20, el0: 40, intensity: 1.2, ambient: 0.3, structure: 40 });
  let alphaOk = true;
  for (let i = 0; i < w * h; i++) if (out[i * 4 + 3] !== rgba[i * 4 + 3]) alphaOk = false;
  ok("alpha channel preserved", alphaOk && out.length === rgba.length);
}

/* ---------------- performance ---------------- */
console.log("\n[performance]");
{
  const w = 2400, h = 1600;
  const px = new Uint8Array(w * h * 3);
  for (let i = 0; i < px.length; i++) px[i] = (i * 31 + (i >> 9)) % 256;
  const t0 = Date.now();
  const lum = C.luminance(px, w, h, 3);
  const lw = 1200, lh = 800;
  const low = C.downscaleLum(lum, w, h, lw, lh);
  C.renderFromLowRes(px, w, h, 3, low, lw, lh, { az: 90, el: 40, az0: 0, el0: 45, ambient: 0.3, structure: 50 });
  const ms = Date.now() - t0;
  console.log("     2400x1600 (3.8MP) full apply pipeline: " + ms + " ms");
  ok("3.8MP apply under 2500 ms", ms < 2500, ms + "ms");
}

/* ---------------- png ---------------- */
console.log("\n[png]");
fs.mkdirSync(D, { recursive: true });
{
  const w = 5, h = 3;
  const px = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    px[i * 3] = (i * 37) % 256;
    px[i * 3 + 1] = (i * 91) % 256;
    px[i * 3 + 2] = (i * 151) % 256;
  }
  const png = P.encode(w, h, px, false);
  fs.writeFileSync(path.join(D, "_test_rgb.png"), Buffer.from(png));
  fs.writeFileSync(path.join(D, "_test_rgb.raw"), Buffer.from(px));
  ok("png signature", png[0] === 0x89 && png[1] === 0x50);
  ok("png ends with IEND", png[png.length - 8] === 0x49 && png[png.length - 7] === 0x45);

  const px4 = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    px4[i * 4] = (i * 53) % 256;
    px4[i * 4 + 1] = (i * 11) % 256;
    px4[i * 4 + 2] = (i * 97) % 256;
    px4[i * 4 + 3] = (i * 29) % 256;
  }
  fs.writeFileSync(path.join(D, "_test_rgba.png"), Buffer.from(P.encode(w, h, px4, true)));
  fs.writeFileSync(path.join(D, "_test_rgba.raw"), Buffer.from(px4));

  const bw = 400, bh = 120; // spans several stored deflate blocks
  const bpx = new Uint8Array(bw * bh * 3);
  for (let i = 0; i < bpx.length; i++) bpx[i] = (i * 31 + (i >> 7)) % 256;
  fs.writeFileSync(path.join(D, "_test_big.png"), Buffer.from(P.encode(bw, bh, bpx, false)));
  fs.writeFileSync(path.join(D, "_test_big.raw"), Buffer.from(bpx));

  ok("data url prefix", P.dataURL(2, 2, new Uint8Array(12), false).startsWith("data:image/png;base64,"));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exitCode = fail ? 1 : 0;
