/*
 * Fast local iteration on the relight algorithm, without Photoshop.
 *
 *   node dev/render.cjs [outPrefix]
 *
 * Reads .work/photo.raw (raw RGB from the test photo) and writes:
 *   .work/<prefix>_before.png   original
 *   .work/<prefix>_after.png    relit
 *   .work/<prefix>_crop.png     the face/fabric crop at 1:1, before | after
 */
"use strict";

const fs = require("fs");
const path = require("path");
const C = require("../relight-plugin/js/core.js");
const PNG = require("../relight-plugin/js/png.js");

const root = path.join(__dirname, "..");
const meta = fs.readFileSync(path.join(root, ".work", "photo.meta"), "utf8").trim().split(/\s+/);
const W = Number(meta[0]);
const H = Number(meta[1]);
const src = new Uint8Array(fs.readFileSync(path.join(root, ".work", "photo.raw")));

const prefix = process.argv[2] || "cur";

const PARAMS = {
  az: 55,
  el: 32,
  az0: 315,
  el0: 40,
  intensity: 1.1,
  ambient: 0.4,
  structure: 50,
  relief: 100,
  specular: 0,
  temp: 5600,
  tint: 0,
  exposure: 0
};

const t0 = Date.now();
const out = C.render(src, W, H, 3, PARAMS);
const ms = Date.now() - t0;

function save(name, buf, w, h) {
  const bytes = PNG.encode(w, h, buf, false);
  fs.writeFileSync(path.join(root, ".work", name), Buffer.from(bytes));
}

save(prefix + "_before.png", src, W, H);
save(prefix + "_after.png", out, W, H);

/* 1:1 crop: face + coat, side by side */
function cropTuple(buf) {
  const x0 = Math.round(W * 0.3);
  const y0 = Math.round(H * 0.18);
  const cw = Math.round(W * 0.42);
  const ch = Math.round(H * 0.3);
  const o = new Uint8Array(cw * 2 * ch * 3);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const s = ((y0 + y) * W + x0 + x) * 3;
      const d = (y * cw * 2 + x) * 3;
      o[d] = buf[s];
      o[d + 1] = buf[s + 1];
      o[d + 2] = buf[s + 2];
    }
  }
  return { buf: o, w: cw * 2, h: ch, cw: cw };
}

const cb = cropTuple(src);
const ca = cropTuple(out);
for (let y = 0; y < cb.h; y++) {
  for (let x = 0; x < cb.cw; x++) {
    const s = (y * cb.cw + x) * 3;
    const d = (y * cb.w + cb.cw + x) * 3;
    ca.buf[d] = ca.buf[s];
    ca.buf[d + 1] = ca.buf[s + 1];
    ca.buf[d + 2] = ca.buf[s + 2];
  }
}
save(prefix + "_crop.png", ca.buf, ca.w, ca.h);

console.log(prefix + ": " + W + "x" + H + " in " + ms + " ms");
