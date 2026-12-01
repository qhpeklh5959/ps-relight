/* Render the material-aware demo: auto-classify then relight. */
"use strict";
const fs = require("fs"), path = require("path");
const C = require("../relight-plugin/js/core.js");
const P = require("../relight-plugin/js/png.js");
const D = path.join(__dirname, "..", "demo");
const W = 480, H = 400;

const raw = fs.readFileSync(path.join(D, "mat_scene.raw"));
const rgb = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
const mat = C.classifyMaterials(rgb, W, H, 3);
console.log("auto zones:", mat.names.map((n, k) => n + " " + mat.stats[k] + "%").join("  "));

// light from the left, warm: hair strands and cloth folds should answer differently
const params = { az: 250, el: 28, az0: 315, el0: 40, intensity: 1.15, ambient: 0.28, structure: 55, relief: 100, specular: 70, temp: 4200 };
const prep = C.prepare(params, W, H);
const lum = C.luminance(rgb, W, H, 3);
const field = C.fieldFromLuminance(lum, W, H, prep);
const withMat = C.applyLightMap(rgb, W, H, 3, C.buildMaterialLightMap(field, prep, mat), prep);
const plainParams = Object.assign({}, params, { specular: 0 });
const plainPrep = C.prepare(plainParams, W, H);
const plain = C.applyLightMap(rgb, W, H, 3, C.buildLightMap(C.luminance(rgb, W, H, 3), W, H, plainPrep), plainPrep);

let d = 0;
for (let i = 0; i < withMat.length; i++) d += Math.abs(withMat[i] - plain[i]);
console.log("mean |material - plain| =", (d / withMat.length).toFixed(1) + "/255");
fs.writeFileSync(path.join(D, "mat_before.png"), Buffer.from(P.encode(W, H, rgb, false)));
fs.writeFileSync(path.join(D, "mat_plain.png"), Buffer.from(P.encode(W, H, plain, false)));
fs.writeFileSync(path.join(D, "mat_after.png"), Buffer.from(P.encode(W, H, withMat, false)));
console.log("wrote mat_before / mat_plain / mat_after");
