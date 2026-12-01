/* Renders the README demo images through the real plugin core. */
"use strict";
const fs = require("fs"), path = require("path");
const C = require("../relight-plugin/js/core.js");
const P = require("../relight-plugin/js/png.js");
const D = path.join(__dirname, "..", "demo");

function load(n) {
  const b = fs.readFileSync(path.join(D, n + ".raw"));
  return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
}
function savePNG(n, w, h, rgb) {
  fs.writeFileSync(path.join(D, n + ".png"), Buffer.from(P.encode(w, h, rgb, false)));
}

const scene = { product: { w: 960, h: 720, az0: 315, el0: 40 }, still: { w: 900, h: 660, az0: 315, el0: 35 } };
const jobs = [
  { s: "product", out: "demo_warm", p: { az: 48, el: 34, temp: 3800, intensity: 115, ambient: 34, structure: 52, relief: 105, specular: 8 } },
  { s: "product", out: "demo_cool", p: { az: 236, el: 24, temp: 8600, intensity: 122, ambient: 30, structure: 50, relief: 108, specular: 0 } },
  { s: "still", out: "demo_still_warm", p: { az: 52, el: 33, temp: 3600, intensity: 118, ambient: 33, structure: 50, relief: 106, specular: 6 } },
  { s: "still", out: "demo_still_cool", p: { az: 240, el: 26, temp: 8400, intensity: 120, ambient: 30, structure: 52, relief: 108, specular: 0 } }
];
for (const j of jobs) {
  const sc = scene[j.s];
  const src = load(j.s + "_in");
  const out = C.render(src, sc.w, sc.h, 3, Object.assign({ az0: sc.az0, el0: sc.el0, tint: 0, exposure: 0 }, j.p));
  savePNG(j.out, sc.w, sc.h, out);
  let s = 0;
  for (let i = 0; i < out.length; i++) s += Math.abs(out[i] - src[i]);
  console.log(`  ${j.out}: mean|delta|=${(s / out.length).toFixed(1)}/255`);
}
for (const k of Object.keys(scene)) savePNG(k === "product" ? "demo_before" : "demo_still_before", scene[k].w, scene[k].h, load(k + "_in"));
console.log("  demo_before / demo_still_before written");
