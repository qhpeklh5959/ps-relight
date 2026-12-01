/*
 * Build a browser preview of the real panel, for design work.
 *
 *   node dev/make-preview.cjs            -> dev/preview.html
 *   open dev/preview.html                (or screenshot it headless)
 *
 * The markup and stylesheet are the shipped ones; the only additions are UXP /
 * Photoshop stubs (so main.js runs in a plain browser) and a fake document, so
 * the panel shows its loaded state instead of the empty one.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const plugin = path.join(root, "relight-plugin");
const index = fs.readFileSync(path.join(plugin, "index.html"), "utf8");
const empty = process.argv.includes("empty");
const short = process.argv.includes("short");
const big = process.argv.includes("big");
const height = short ? 620 : 820;

// optional: show a real photo in the fake document (demo/photo.png in the repo,
// or a raw RGB buffer via PHOTO_RAW=path,WxH)
let photoBytes = null;
let photoW = 0;
let photoH = 0;
(function loadPhoto() {
  const raw = process.env.PHOTO_RAW;
  if (!raw) return;
  const parts = raw.split(",");
  try {
    const buf = fs.readFileSync(parts[0]);
    const dims = (parts[1] || "").split("x").map(Number);
    if (!dims[0] || !dims[1] || buf.length < dims[0] * dims[1] * 3) return;
    photoW = dims[0];
    photoH = dims[1];
    photoBytes = "new Uint8Array([" + Array.from(buf.subarray(0, photoW * photoH * 3)).join(",") + "])";
  } catch (e) {
    photoBytes = null;
  }
})();
const realPhoto = !!photoBytes;

const stubs = `
    <style>
      /* the panel is exactly this box inside Photoshop */
      html, body { width: 360px; height: ${height}px; }
    </style>
    <script>
      window.__PHOTO = ${photoBytes ? photoBytes : "null"};
      window.__PHOTO_W = ${photoW || 0};
      window.__PHOTO_H = ${photoH || 0};
    </script>
    <script>
      (function () {
        window.__NO_DOC = ${empty ? "true" : "false"};
        var W = 420, H = 315;
        // when a real photo is available (demo/photo.png), the harness shows it
        // instead of the synthetic blob, so screenshots look like real use
        var REAL = ${realPhoto ? "true" : "false"};
        function makeImage(w, h) {
          if (REAL && window.__PHOTO) {
            var d2 = new Uint8Array(w * h * 3);
            var iw = window.__PHOTO_W, ih = window.__PHOTO_H, px = window.__PHOTO;
            for (var y2 = 0; y2 < h; y2++) {
              for (var x2 = 0; x2 < w; x2++) {
                var sx2 = Math.floor((x2 / w) * iw), sy2 = Math.floor((y2 / h) * ih);
                var q2 = (sy2 * iw + sx2) * 3, r2 = (y2 * w + x2) * 3;
                d2[r2] = px[q2]; d2[r2 + 1] = px[q2 + 1]; d2[r2 + 2] = px[q2 + 2];
              }
            }
            return d2;
          }
          var d = new Uint8Array(w * h * 3);
          for (var y = 0; y < h; y++) {
            for (var x = 0; x < w; x++) {
              var p = (y * w + x) * 3;
              var u = x / w, v = y / h;
              var dx = u - 0.46, dy = v - 0.52;
              var r = Math.sqrt(dx * dx + dy * dy);
              var base = 46 + 18 * (1 - v);
              var c = base;
              if (r < 0.26) {
                var k = 1 - r / 0.26;
                c = base + 150 * k * (0.35 + 0.65 * (1 - u));
              }
              d[p] = Math.min(255, c * 1.02);
              d[p + 1] = Math.min(255, c * 0.99);
              d[p + 2] = Math.min(255, c * 0.9);
            }
          }
          return d;
        }
        var layer = { id: 11, name: "背景", visible: true };
        var doc = {
          id: 1, width: ${big ? 6336 : 1400}, height: ${big ? 9504 : 2100}, mode: "RGBColor", bitsPerChannel: 8,
          layers: [layer], activeLayers: [layer], name: "subject.png"
        };
        var imaging = {
          getPixels: function (o) {
            var w = o.targetSize ? o.targetSize.width : W;
            var h = o.targetSize ? o.targetSize.height : H;
            return Promise.resolve({ imageData: { width: w, height: h, components: 3, data: makeImage(w, h) } });
          },
          createImageDataFromBuffer: function (buf, o) { return Promise.resolve({ buffer: buf }); },
          putPixels: function () { return Promise.resolve(); }
        };
        window.UXP = {
          storage: {
            localFileSystem: { getFileForSaving: function () {}, getPluginFolder: function () {}, getDataFolder: function () {} },
            formats: {}
          },
          entrypoints: { setup: function (cfg) { window.__panelSetup = cfg; } }
        };
        window.PS = {
          app: { activeDocument: window.__NO_DOC ? null : doc, version: "28.0.0" },
          core: { executeAsModal: function (fn) { return Promise.resolve(fn()); } },
          action: {
            batchPlay: function () { return Promise.resolve([{ numberOfLayers: 1 }]); },
            addNotificationListener: function () {},
            removeNotificationListener: function () {}
          },
          imaging: imaging
        };
        window.require = function (m) {
          if (m === "uxp") return window.UXP;
          if (m === "photoshop") return window.PS;
          if (m === "./js/core.js") return window.RelightCore;
          if (m === "./js/png.js") return window.RelightPNG;
          if (m === "./js/comfy.js") {
            return {
              defaultWorkflow: function () { return {}; },
              detectBackend: function () { return Promise.resolve("moge"); },
              buildWorkflow: function () { return {}; },
              objectInfo: function () { return Promise.resolve({}); },
              uploadImage: function () { return Promise.resolve("x.png"); },
              queuePrompt: function () { return Promise.resolve("pid"); },
              waitForPrompt: function () { return Promise.resolve({ filename: "a.png" }); },
              fetchImage: function () { return Promise.resolve(new Uint8Array()); }
            };
          }
          throw new Error("preview stub has no module " + m);
        };
      })();
    </script>
    <script src="../relight-plugin/js/core.js"></script>
    <script src="../relight-plugin/js/png.js"></script>
`;

let html = index
  .replace('<link rel="stylesheet" href="styles.css" />', '<link rel="stylesheet" href="../relight-plugin/styles.css" />')
  .replace('    <script src="main.js"></script>', stubs + '    <script src="../relight-plugin/main.js"></script>')
  .replace("</body>", '    <script>window.__panelSetup && window.__panelSetup.panels["relight.panel"].show();</script>\n  </body>');

const name = empty ? "preview-empty.html" : short ? "preview-short.html" : big ? "preview-big.html" : "preview.html";
const out = path.join(root, "dev", name);
fs.writeFileSync(out, html);
console.log("wrote " + path.relative(root, out));
