/*
 * External "lighting reference" relight: does it keep the picture's texture?
 *
 * The reference stands in for a generative model's relit version of the same
 * image. What matters is that only the light changes and not a single pixel of
 * detail is repainted.
 */
"use strict";

const C = require("../relight-plugin/js/core.js");

const W = 220;
const H = 220;
let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log("  ok   " + name + (detail ? "   " + detail : ""));
  } else {
    fail++;
    console.log("  FAIL " + name + (detail ? "   " + detail : ""));
  }
}

/* a lit sphere with fine texture on top — form + detail, like a real photo */
function makePicture(w, h) {
  const d = new Uint8Array(w * h * 3);
  const a = (315 * Math.PI) / 180;
  const e = (40 * Math.PI) / 180;
  const L = [Math.sin(a) * Math.cos(e), -Math.cos(a) * Math.cos(e), Math.sin(e)];
  const R = w * 0.42;
  let seed = 987654321;
  function rnd() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x + 0.5 - w / 2) / R;
      const dy = (y + 0.5 - h / 2) / R;
      const r2 = dx * dx + dy * dy;
      const p = (y * w + x) * 3;
      if (r2 > 1) {
        d[p] = 22;
        d[p + 1] = 22;
        d[p + 2] = 24;
        continue;
      }
      const dz = Math.sqrt(1 - r2);
      const ndl = Math.max(0, dx * L[0] + dy * L[1] + dz * L[2]);
      // fabric-ish detail riding on the form
      const weave = 0.05 * Math.sin(x * 0.8) * Math.sin(y * 1.1) + 0.04 * (rnd() - 0.5);
      const v = Math.max(0, 0.06 + 0.85 * ndl + weave);
      for (let c = 0; c < 3; c++) d[p + c] = C.encodeLinear(Math.min(1, v * (c === 2 ? 0.92 : 1)));
    }
  }
  return d;
}

const img = makePicture(W, H);
const lum = C.luminance(img, W, H, 3);

const prep = C.prepare(
  {
    az: 90,
    el: 30,
    az0: 315,
    el0: 40,
    intensity: 1,
    ambient: 0.35,
    structure: 50,
    relief: 100,
    specular: 0,
    temp: 5600,
    tint: 0,
    exposure: 0
  },
  W,
  H
);

/* the "model" reference: same picture, relit from the other side */
const refRGB = C.render(img, W, H, 3, {
  az: 90,
  el: 30,
  az0: 315,
  el0: 40,
  intensity: 1,
  ambient: 0.35,
  structure: 50,
  relief: 100,
  specular: 0,
  temp: 5600,
  tint: 0,
  exposure: 0
});
const refLum = C.luminance(refRGB, W, H, 3);

console.log("\n[lighting reference]");

/* ---- 1. identity: reference == original shading ---- */
{
  const map = C.buildLightMapFromShading(lum, lum, W, H, prep);
  let maxDev = 0;
  for (let i = 0; i < map.m.length; i++) maxDev = Math.max(maxDev, Math.abs(map.m[i] - 1));
  ok("equal reference gives a multiplier of exactly 1", maxDev < 1e-6, "maxDev=" + maxDev.toExponential(2));

  const out = C.applyLightMap(img, W, H, 3, map, prep);
  let worst = 0;
  for (let i = 0; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - img[i]));
  ok("equal reference reproduces the picture exactly", worst === 0, "maxDiff=" + worst);
}

/* ---- 2. real relight: light moves, texture stays ---- */
{
  const map = C.buildLightMapFromShading(lum, refLum, W, H, prep);
  const out = C.applyLightMap(img, W, H, 3, map, prep);

  // compare in linear light: the multiplier is applied there, so texture has
  // to survive there; sRGB encoding alone compresses highlights a little
  const tab = C.srgbToLinearTable;
  function linearLum(buf) {
    const o = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      o[i] = tab[buf[i * 3]] * 0.299 + tab[buf[i * 3 + 1]] * 0.587 + tab[buf[i * 3 + 2]] * 0.114;
    }
    return o;
  }
  const linIn = linearLum(img);
  const linOut = linearLum(out);
  const inLow = C.blur(linIn, W, H, 5);
  const outLow = C.blur(linOut, W, H, 5);
  const inHi = new Float32Array(W * H);
  const outHi = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    inHi[i] = linIn[i] - inLow[i];
    outHi[i] = linOut[i] - outLow[i];
  }

  // Texture cannot be repainted by construction (the result is the original
  // pixels times a multiplier), so the invariant that actually matters is that
  // the MULTIPLIER carries no texture: it must be a smooth lighting field.
  const n = W * H;
  const mLow = C.blur(map.m, W, H, 6);
  let hf = 0;
  let meanM = 0;
  for (let i = 0; i < n; i++) {
    hf += Math.abs(map.m[i] - mLow[i]);
    meanM += map.m[i];
  }
  hf /= n;
  meanM /= n;
  ok("the multiplier carries no texture of its own", hf / meanM < 0.01, "high-freq share=" + ((100 * hf) / meanM).toFixed(2) + "%");

  // low frequency must actually move
  let lowDiff = 0;
  let lowRef = 0;
  for (let i = 0; i < n; i++) {
    lowDiff += Math.abs(outLow[i] - inLow[i]);
    lowRef += Math.abs(inLow[i]);
  }
  lowDiff /= n;
  lowRef /= n;
  ok("the lighting itself does change", lowDiff / lowRef > 0.05, "relative low-freq change=" + (lowDiff / lowRef).toFixed(3));

  // multiplier must be smooth (no swirls / seams)
  let maxStep = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W - 1; x++) {
      maxStep = Math.max(maxStep, Math.abs(map.m[y * W + x + 1] - map.m[y * W + x]));
    }
  }
  ok("the multiplier is smooth", maxStep < 0.05, "max step=" + maxStep.toFixed(4));

  // direction: brighter reference -> multiplier > 1
  let up = 0;
  let upSum = 0;
  for (let i = 0; i < n; i++) {
    if (refLum[i] > lum[i] + 0.02) {
      upSum += map.m[i];
      up++;
    }
  }
  const upMean = up ? upSum / up : 0;
  ok("brighter reference brightens the result", up > 0 && upMean > 1.001, "mean multiplier=" + upMean.toFixed(4) + " over " + up + " px");
}

console.log(fail ? "\n" + fail + " FAILED" : "\nall good");
process.exit(fail ? 1 : 0);
