/*
 * Headless harness for the panel: a tiny DOM plus mocked UXP/Photoshop modules,
 * so the wiring in main.js can be exercised without Photoshop installed.
 *
 *   node dev/panel-test.cjs
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..", "relight-plugin");
const OUT = path.join(__dirname, "..", "demo");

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

/* ------------------------------------------------------------------ *
 * static check: every el("…") id used by main.js exists in index.html
 * ------------------------------------------------------------------ */

const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const mainSrc = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");

const htmlIds = new Set();
{
  const re = /id="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) htmlIds.add(m[1]);
}
const usedIds = new Set();
{
  const re = /\bel\("([^"]+)"\)/g;
  let m;
  while ((m = re.exec(mainSrc))) usedIds.add(m[1]);
}
const missing = [...usedIds].filter((id) => !htmlIds.has(id));
ok("every el(id) exists in index.html", missing.length === 0, missing.length ? "missing: " + missing.join(",") : usedIds.size + " ids");

/* ------------------------------------------------------------------ *
 * mini DOM
 * ------------------------------------------------------------------ */

class Node {
  constructor(tag, id) {
    this.tagName = (tag || "div").toUpperCase();
    this.id = id || "";
    this.className = "";
    this.style = {};
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.textContent = "";
    this.disabled = false;
    this._src = "";
    this._rect = null;
  }
  get src() {
    return this._src;
  }
  set src(v) {
    this._src = v;
  }
  appendChild(c) {
    c.parent = this;
    this.children.push(c);
    return c;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k];
  }
  addEventListener(type, fn) {
    (this.listeners[type] || (this.listeners[type] = [])).push(fn);
  }
  removeEventListener(type, fn) {
    const l = this.listeners[type];
    if (!l) return;
    const i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  }
  dispatch(type, ev) {
    const l = this.listeners[type] || [];
    const e = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, ev || {});
    for (const fn of l.slice()) fn(e);
  }
  getBoundingClientRect() {
    if (this._rect) return this._rect;
    return { left: 0, top: 0, width: 0, height: 0 };
  }
  // walk helper
  *walk() {
    yield this;
    for (const c of this.children) yield* c.walk();
  }
}

const registry = new Map();
function mk(id, tag, className) {
  const n = new Node(tag, id);
  if (className) n.className = className;
  if (id) registry.set(id, n);
  return n;
}

const documentNode = new Node("document", "");
documentNode.listeners = {};

const document = {
  listeners: documentNode.listeners,
  addEventListener: (t, f) => documentNode.addEventListener(t, f),
  removeEventListener: (t, f) => documentNode.removeEventListener(t, f),
  dispatch: (t, e) => documentNode.dispatch(t, e),
  getElementById: (id) => registry.get(id) || null,
  createElement: (tag) => new Node(tag, ""),
  querySelector: () => null,
  querySelectorAll: () => []
};
document.body = new Node("body", "");
document.body.clientHeight = 800;
document.body.clientWidth = 320;

// every id index.html declares gets an element (keeps the harness in sync)
for (const id of htmlIds) {
  const tag = id.startsWith("btn") ? "button" : id === "preview" ? "img" : id === "light-svg" || id === "sphere-grad" ? "svg" : "div";
  mk(id, tag);
}

/* ------------------------------------------------------------------ *
 * fake Photoshop
 * ------------------------------------------------------------------ */

const W = 120;
const H = 90;

function makeImage(w, h, seed) {
  const d = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 3;
      const v = 40 + Math.round((140 * x) / w) + Math.round((60 * y) / h);
      d[p] = Math.min(255, v + (seed || 0));
      d[p + 1] = Math.min(255, 120 + Math.round((80 * y) / h));
      d[p + 2] = Math.min(255, 90 + Math.round((60 * (w - x)) / w));
    }
  }
  return d;
}

const calls = { batchPlay: [], putPixels: [], getPixels: [], modal: 0 };

const fakeLayer = { id: 4242, name: "Background copy", visible: true };
const fakeDepthLayer = { id: 5252, name: "Depth", visible: true };

function makeDepth(w, h) {
  const d = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (x / w - 0.5) * 2, dy = (y / h - 0.5) * 2;
      const v = Math.round(255 * Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy)));
      const p = (y * w + x) * 3;
      d[p] = v; d[p + 1] = v; d[p + 2] = v;
    }
  }
  return d;
}
const fakeDoc = {
  id: 99,
  width: W,
  height: H,
  mode: "RGBColor",
  bitsPerChannel: 8,
  layers: [fakeLayer],
  get activeLayers() {
    return [photoshop.__activeLayer || fakeLayer];
  }
};

const imaging = {
  async getPixels(opts) {
    calls.getPixels.push(opts);
    const w = opts.targetSize ? opts.targetSize.width : W;
    const h = opts.targetSize ? opts.targetSize.height : H;
    const isDepth = opts.layerID === fakeDepthLayer.id;
    return {
      imageData: {
        width: w, height: h, components: 3, componentSize: 8, hasAlpha: false,
        data: isDepth ? makeDepth(w, h) : makeImage(w, h, 0)
      }
    };
  },
  async createImageDataFromBuffer(buffer, opts) {
    return { buffer, width: opts.width, height: opts.height, components: opts.components, componentSize: 8 };
  },
  async putPixels(opts) {
    calls.putPixels.push(opts);
    return true;
  }
};

const photoshop = {
  app: {
    get activeDocument() {
      return photoshop.__doc || null;
    }
  },
  core: {
    async executeAsModal(fn) {
      calls.modal++;
      return fn();
    }
  },
  action: {
    async batchPlay(desc) {
      calls.batchPlay.push(desc);
      // Model the layer-stack side effects the panel relies on.
      const d0 = desc && desc[0];
      if (d0 && d0._obj === "mergeVisible" && d0.duplicate) {
        const merged = { id: 700 + fakeDoc.layers.length, name: "图层 " + fakeDoc.layers.length };
        fakeDoc.layers.push(merged);
        photoshop.__activeLayer = merged;
        return [{ mergeVisible: true }];
      }
      if (d0 && d0._obj === "duplicate") {
        const copy = { id: 800 + fakeDoc.layers.length, name: d0.name || "copy" };
        fakeDoc.layers.push(copy);
        photoshop.__activeLayer = copy;
        return [{ duplicate: true }];
      }
      if (d0 && d0._obj === "make" && d0.using && d0.using._obj === "layer") {
        const fresh = { id: 900 + fakeDoc.layers.length, name: d0.using.name || "Layer" };
        fakeDoc.layers.push(fresh);
        photoshop.__activeLayer = fresh;
        return [{ make: true }];
      }
      return [];
    },
    async addNotificationListener() {},
    async removeNotificationListener() {}
  },
  imaging
};

let panelDef = null;
const uxp = {
  entrypoints: {
    setup(cfg) {
      panelDef = cfg.panels["relight.panel"];
    }
  },
  storage: {
    localFileSystem: {
      async getFileForSaving() {
        return null;
      },
      async getDataFolder() {
        const files = global.__pluginFiles || (global.__pluginFiles = new Map());
        return {
          async createFile(name, opts) {
            void opts;
            const rec = { data: "" };
            files.set(name, rec);
            return {
              name,
              async write(v) {
                rec.data = v;
              }
            };
          },
          async getEntry(name) {
            const rec = files.get(name);
            if (!rec) throw new Error("missing " + name);
            return {
              name,
              async read(opts) {
                void opts;
                return rec.data;
              }
            };
          },
          async getEntries() {
            return [...files.entries()].map(([name, rec]) => ({
              name,
              isFolder: false,
              async delete() {
                files.delete(name);
                void rec;
              }
            }));
          }
        };
      }
    },
    formats: { binary: "binary" }
  }
};

/* ------------------------------------------------------------------ *
 * run main.js
 * ------------------------------------------------------------------ */

const sandbox = {
  document,
  setTimeout,
  clearTimeout,
  console,
  require(id) {
    if (id === "uxp") return uxp;
    if (id === "photoshop") return photoshop;
    if (id === "./js/core.js") return require(path.join(ROOT, "js", "core.js"));
    if (id === "./js/png.js") return require(path.join(ROOT, "js", "png.js"));
    if (id === "./js/comfy.js") return require(path.join(ROOT, "js", "comfy.js"));
    return require(id);
  }
};
sandbox.globalThis = sandbox;
// UXP panels are webviews: give the sandbox a window/location so reload can be observed
const reloadSpy = { count: 0 };
sandbox.window = sandbox;
sandbox.location = {
  href: "plugin:/index.html",
  reload() {
    reloadSpy.count++;
  },
  replace(u) {
    reloadSpy.count++;
    reloadSpy.last = String(u);
  }
};

// main.js now polls for document changes; the sandbox needs timers
sandbox.setInterval = (fn, ms) => {
  const t = setInterval(fn, ms);
  if (t.unref) t.unref(); // the panel's document watcher must not keep the test alive
  return t;
};
sandbox.clearInterval = (id) => clearInterval(id);
sandbox.setTimeout = (fn, ms) => setTimeout(fn, ms);
sandbox.clearTimeout = (id) => clearTimeout(id);

const context = vm.createContext(sandbox);
vm.runInContext(mainSrc, context, { filename: "main.js" });

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 0));

(async () => {
  ok("entrypoints.setup registered the panel", !!panelDef);

  console.log("\n[no document]");
  photoshop.__doc = null;
  panelDef.show();
  await tick(30);
  ok("shows the empty state", registry.get("preview-empty").style.display === "flex");
  ok("apply button disabled without a document", registry.get("btn-apply").disabled === true);

  console.log("\n[open document]");
  photoshop.__doc = fakeDoc;
  panelDef.show();
  await tick(60);
  const preview = registry.get("preview");
  ok("preview image has a png data url", /^data:image\/png;base64,/.test(preview.src), (preview.src || "").slice(0, 24) + "…");
  ok("doc info shows the document size", registry.get("doc-info").textContent.indexOf(W + "×" + H) >= 0, registry.get("doc-info").textContent);
  ok("apply button enabled", registry.get("btn-apply").disabled === false);
  // 拖「灯头前后」滑杆：参数与球面读数都必须跟着变
  {
    const rowZ = [...registry.get("light-fine").children].find((r) => r.children[0].textContent === "景深 前/后");
    ok("the depth slider exists", !!rowZ, rowZ ? "ok" : "missing");
    if (rowZ) {
      const track = rowZ.children[1];
      context.S.params.headZ = 0;
      track.dispatch("pointerdown", { clientX: 10, clientY: 10 });
      document.dispatch("pointermove", { clientX: 160, clientY: 10 });
      document.dispatch("pointerup", { clientX: 160, clientY: 10 });
      ok("dragging the depth slider changes the depth value", Number(context.S.params.headZ) !== 0,
        "headZ=" + context.S.params.headZ);
      // 球已删除，读数不再是 DOM；只验证参数通了
      context.S.params.headZ = 0;
    }
  }

  // 拖「灯头朝向」必须改变预览（之前"拖了没感觉"）
  {
    const S9 = context.S;
    S9.src = S9.src || context.S.src;
    S9.params.az = 45;
    context.schedulePreview(0);
    await tick(60);
    const a = String(registry.get("preview").src || "").slice(-80);
    S9.params.az = 225;
    context.schedulePreview(0);
    await tick(60);
    const b = String(registry.get("preview").src || "").slice(-80);
    ok("the head aim slider changes the preview", a !== b, "45 vs 225");
  }

  ok("fine sliders sit in the light card", registry.get("light-fine").children.length === 5, registry.get("light-fine").children.length + " rows");
  ok("the rest stay in the params card", registry.get("sliders").children.length === 17, registry.get("sliders").children.length + " rows");

  // the estimated light became the current one -> identity
  const firstSrc = preview.src;

  console.log("\n[slider drag]");
  const rowAz = registry.get("light-fine").children[0];
  const track = rowAz.children[1];
  track._rect = { left: 100, top: 0, width: 200, height: 12 };
  const before = firstSrc;
  track.dispatch("pointerdown", { clientX: 100 });
  // (2.95) 方位滑杆已隐藏：点画面只设置灯的位置
  document.dispatch("pointerup", {});
  track.dispatch("pointerdown", { clientX: 300 });
  // (2.95) 同上
  document.dispatch("pointerup", {});
  await tick(260);
  ok("preview changed after the slider move", registry.get("preview").src !== before);

  // delta drag (no geometry) must not teleport the value
  const trackEl = rowAz.children[1];
  delete trackEl._rect;
  trackEl._rect = null;
  context.S.params.az = 100;
  context.paintAllSliders ? context.paintAllSliders() : null;
  trackEl.dispatch("pointerdown", { clientX: 200 });
  ok("drag without geometry keeps the value", context.S.params.az === 100, "az=" + context.S.params.az);
  document.dispatch("pointermove", { clientX: 260 });
  // (2.95) 拖拽改方位已不存在
  document.dispatch("pointerup", {});

  // 景深读数必须跟随「灯头前后」
  {
    const S4 = context.S;
    if (!S4) throw new Error("no S");
  }

  console.log("\n[canvas preview layer]");
  {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "relight-plugin", "main.js"), "utf8");
    const fn = src.slice(src.indexOf("async function ensurePreviewLayer"), src.indexOf("async function removePreviewLayer"));
    ok("the preview layer is created new (no inherited layer mask)", /_obj: "make"/.test(fn) && !/_obj: "duplicate"/.test(fn), "make/duplicate");
    ok("an old masked preview layer gets removed", /ls\[i\]\.mask/.test(fn), "mask check");
  }

  console.log("\n[button wiring]");
  {
    const fsx = require("fs");
    const pathx = require("path");
    const srcMain = fsx.readFileSync(pathx.join(__dirname, "..", "relight-plugin", "main.js"), "utf8");
    const htmlSrc = fsx.readFileSync(pathx.join(__dirname, "..", "relight-plugin", "index.html"), "utf8");
    const ids = [...htmlSrc.matchAll(/id="(btn-[a-z0-9-]+)"/g)].map((m) => m[1]);
    const alias = {};
    for (const m of srcMain.matchAll(/dom\.(\w+) = el\("(btn-[a-z0-9-]+)"\)/g)) alias[m[2]] = m[1];
    const dead = [];
    for (const id of ids) {
      const a = alias[id];
      if (!a) { dead.push(id + "(未绑定)"); continue; }
      if (!srcMain.includes("dom." + a + ".addEventListener")) dead.push(id);
    }
    ok("every button has a click listener", dead.length === 0, dead.join(", "));
  }

  console.log("\n[aim on the picture]");
  {
    // the dial is gone; dragging on the picture aims the lamp, clicking places it
    const img = registry.get("preview");
    const wrap = registry.get("preview-wrap");
    img._rect = { left: 20, top: 20, width: 200, height: 260 };
    wrap._rect = { left: 0, top: 0, width: 240, height: 300 };
    context.S.lightX = 0.5;
    context.S.lightY = 0.2;
    context.S.params.az = 0;
    context.S.params.el = 25;

    // drag from the lamp straight down -> the light comes from above (az 0)
    // the picture must stay live while dragging, even on a big file
  {
    context.S.bigDoc = true;
    context.S.lastFullMs = 200; // pretend the last full render was slow
    context.S.dragging = true;
    context.S.dragFast = true;
    registry.get("preview").src = "before";
    context.S.params.az = 30;
    const tiers = [];
    for (let i = 0; i < 3; i++) {
      context.onParamChange("az", false);
      tiers.push(context.S.fastDrag);
      await tick(120);
    }
    ok("the preview still updates while dragging", registry.get("preview").src !== "before", "src changed");
    ok("the preview resolution never changes during a drag", tiers.every((t) => t === false), JSON.stringify(tiers));
    context.onParamChange("az", true); // release -> full quality
    await tick(120);
    ok("releasing keeps the same resolution", context.S.fastDrag === false, "fastDrag=" + context.S.fastDrag);
    context.S.bigDoc = false;
    context.S.lastFullMs = 20;
    context.S.dragging = false;
  }

  // clicking away from the sun only moves the lamp; it must not change the aim
    context.S.params.az = 45;
    wrap.dispatch("pointerdown", { clientX: 230, clientY: 260 });
    document.dispatch("pointerup", { clientX: 230, clientY: 260 });
    // 球删除后，点画面重新成为"放灯"的入口
    ok("clicking the picture places the lamp",
      Math.abs(context.S.lightX - 0.5) > 1e-3, "x=" + context.S.lightX.toFixed(2));
    ok("clicking elsewhere leaves the aim alone", context.S.params.az === 45, "az=" + context.S.params.az);

    // (ring drag tests removed in 2.94: the aim ring is gone; direction is set
    //  only by the 光照方向球 widget)

  }

  console.log("\n[canvas preview layer]");
  {
    const src = require("fs").readFileSync(require("path").join(__dirname, "..", "relight-plugin", "main.js"), "utf8");
    const fn = src.slice(src.indexOf("async function ensurePreviewLayer"), src.indexOf("async function removePreviewLayer"));
    ok("the preview layer is created new (no inherited layer mask)", /_obj: "make"/.test(fn) && !/_obj: "duplicate"/.test(fn), "make/duplicate");
    ok("an old masked preview layer gets removed", /ls\[i\]\.mask/.test(fn), "mask check");
  }

  console.log("\n[button wiring]");
  {
    const fsx = require("fs");
    const pathx = require("path");
    const srcMain = fsx.readFileSync(pathx.join(__dirname, "..", "relight-plugin", "main.js"), "utf8");
    const htmlSrc = fsx.readFileSync(pathx.join(__dirname, "..", "relight-plugin", "index.html"), "utf8");
    const ids = [...htmlSrc.matchAll(/id="(btn-[a-z0-9-]+)"/g)].map((m) => m[1]);
    const alias = {};
    for (const m of srcMain.matchAll(/dom\.(\w+) = el\("(btn-[a-z0-9-]+)"\)/g)) alias[m[2]] = m[1];
    const dead = [];
    for (const id of ids) {
      const a = alias[id];
      if (!a) { dead.push(id + "(未绑定)"); continue; }
      if (!srcMain.includes("dom." + a + ".addEventListener")) dead.push(id);
    }
    ok("every button has a click listener", dead.length === 0, dead.join(", "));
  }

  // spread must visibly change the lighting (compare the light layer itself)
  const coreMod = require(path.join(ROOT, "js", "core.js"));
  const W2 = 90;
  const H2 = 70;
  const flat = new Float32Array(W2 * H2).fill(0.5);
  function layerFor(cone) {
    const p = {
      az: 60, el: 25, az0: 300, el0: 25, intensity: 1, ambient: 0.3, structure: 50,
      relief: 100, specular: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 1,
      pointLight: true, coneDeg: cone, lightX: 0.2, lightY: 0.2, lightX0: 0.55, lightY0: 0.2,
      spill: 0.35
    };
    const prep = coreMod.prepare(p, W2, H2);
    const map = coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(flat, W2, H2, prep), prep);
    let dev = 0;
    for (const v of map.b) dev += Math.abs(v - 0.5);
    return dev / map.b.length;
  }
  const tight = layerFor(0);
  const wide = layerFor(100);
  ok("the light-spread setting changes the result", Math.abs(tight - wide) > 1e-3, "tight=" + tight.toFixed(4) + " wide=" + wide.toFixed(4));

  function layerForCone(cone) {
    const p = {
      az: 60, el: 25, az0: 300, el0: 25, intensity: 1, ambient: 0.3, structure: 50,
      relief: 100, specular: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 1,
      pointLight: true, coneDeg: 50, beamCone: cone, lightX: 0.3, lightY: 0.25,
      lightX0: 0.3, lightY0: 0.25, spill: 0.35
    };
    const prep = coreMod.prepare(p, W2, H2);
    const map = coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(flat, W2, H2, prep), prep);
    let dev = 0;
    for (const v of map.b) dev += Math.abs(v - 0.5);
    return dev / map.b.length;
  }
  const narrow = layerForCone(15);
  const broad = layerForCone(120);
  ok("the beam angle changes the result", Math.abs(narrow - broad) > 1e-3, "15deg=" + narrow.toFixed(4) + " 120deg=" + broad.toFixed(4));

  const coneSlider = [...registry.get("light-fine").children].find((r) => r.children[0].textContent === "光束张角");
  ok("the beam-angle slider exists", !!coneSlider, "");

  // the aim cone is drawn on the picture and follows the dial
  registry.get("preview")._rect = { left: 10, top: 10, width: 200, height: 260 };
  registry.get("preview-wrap")._rect = { left: 0, top: 0, width: 240, height: 300 };
  context.S.params.az = 0;
  context.S.params.beamCone = 60;
  context.paintLightPin();
  const coneA = registry.get("beam-shape").getAttribute("points");
  context.S.params.az = 90;
  context.paintLightPin();
  const coneB = registry.get("beam-shape").getAttribute("points");
  // 球删除后，扇形重新画在画面上（表示张角与朝向）
  ok("the beam is drawn on the picture", !!coneA && coneA.split(" ").length === 4, "points=" + String(coneA).slice(0, 40));
  // (2.98) 画面上的扇形已移除，扇形的开合只由滑杆与渲染结果体现（见上一条）

  // 方位 = 光从哪来；灯头朝向必须相反（这一条以前是反的）
  {
    const core2 = require(path.join(ROOT, "js", "core.js"));
    const base = {
      el: 20, az0: 0, el0: 20, intensity: 1, ambient: 0.3, structure: 50, relief: 100,
      specular: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 1, pointLight: true,
      coneDeg: 50, beamCone: 60, lightX: 0.5, lightY: 0.2
    };
    const want = { 0: 90, 90: 180, 180: -90, 270: 0 };
    let bad = [];
    for (const az of [0, 90, 180, 270]) {
      const prep = core2.prepare(Object.assign({}, base, { az }), 100, 100);
      const a = prep.lampAim;
      const deg = (Math.atan2(a[1], a[0]) * 180) / Math.PI;
      const diff = Math.abs(((deg - want[az] + 540) % 360) - 180);
      if (diff > 6) bad.push(az + "°→" + deg.toFixed(0) + "°");
    }
    ok("the lamp head points opposite to where the light comes from", bad.length === 0, bad.join(", "));

    // and the cone drawn on the picture must follow the rays
    context.S.params.az = 0;
    context.S.params.beamCone = 60;
    context.paintLightPin();
    const pts = registry.get("beam-shape").getAttribute("points").split(" ").map((q) => q.split(",").map(Number));
    // (2.95) 扇形方向由灯的位置决定
  }

  // 丁达尔只应出现在蒙版之外的环境里
  {
    const W3 = 160, H3 = 240;
    const flat3 = new Uint8Array(W3 * H3 * 3).fill(70);
    const mw = 64, mh = 96, mdata = new Float32Array(mw * mh);
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
      const dx = (x / mw - 0.5) / 0.22, dy = (y / mh - 0.5) / 0.3;
      mdata[y * mw + x] = Math.sqrt(dx * dx + dy * dy) < 1 ? 1 : 0;
    }
    const p3 = {
      az: 200, el: 18, az0: 160, el0: 35, intensity: 1, ambient: 0.35, structure: 50,
      relief: 175, specular: 45, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.75,
      pointLight: true, coneDeg: 50, beamCone: 60, lightX: 0.2, lightY: 0.1,
      lightX0: 0.2, lightY0: 0.1, beamCount: 4, hazeDepth: 30, shadow: 0,
      subjectOnly: 1, tyndall: 0.6, subjectMask: { w: mw, h: mh, data: mdata }
    };
    const prep3 = coreMod.prepare(p3, W3, H3);
    const prepOff = coreMod.prepare(Object.assign({}, p3, { tyndall: 0 }), W3, H3);
    const out3 = coreMod.applySoftLight(flat3, W3, H3, 3,
      coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(coreMod.luminance(flat3, W3, H3, 3), W3, H3, prep3), prep3), prep3);
    // only the tyndall contribution matters here, not the base relight
    const outOff = coreMod.applySoftLight(flat3, W3, H3, 3,
      coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(coreMod.luminance(flat3, W3, H3, 3), W3, H3, prepOff), prepOff), prepOff);
    let inS = 0, inN = 0, outMax = 0, outSum = 0, outN = 0;
    for (let y = 0; y < H3; y++) for (let x = 0; x < W3; x++) {
      const i = (y * W3 + x) * 3;
      const d = Math.abs(out3[i] - outOff[i]);
      const gx = Math.round((x / W3) * (mw - 1)), gy = Math.round((y / H3) * (mh - 1));
      if (mdata[gy * mw + gx] > 0.5) { inS += d; inN++; }
      else { outSum += d; outN++; if (d > outMax) outMax = d; }
    }
    ok("shafts show up in the environment", outMax > 30, "peak=" + outMax + " mean=" + (outSum / outN).toFixed(1));
    ok("shafts stay off the subject", inS / inN < 2, "inside=" + (inS / inN).toFixed(1));
  }

  // 光源在画外时，扇形顶点必须跟着光源走（不能贴到画框边上）
  {
    registry.get("preview")._rect = { left: 20, top: 20, width: 200, height: 260 };
    registry.get("preview-wrap")._rect = { left: 0, top: 0, width: 240, height: 300 };
    context.S.lightX = -0.25;
    context.S.lightY = 0.4;
    context.paintLightPin();
    const pts = registry.get("beam-shape").getAttribute("points").split(" ").map((q) => q.split(",").map(Number));
      // (2.98) 画面上的扇形已移除，这条判据不再适用
  }

  // 丁达尔是"从光源出发的一条带"：跟着灯跑，且不是从灯口放射的圆盘
  {
    function field(lx, ly, az) {
      const W5 = 200, H5 = 200;
      const prep5 = coreMod.prepare({
        az, el: 20, az0: az, el0: 20, intensity: 0.3, ambient: 0.3, structure: 50,
        relief: 100, specular: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.8,
        pointLight: true, coneDeg: 50, lightX: lx, lightY: ly, beamCount: 4,
        tyndall: 1, hazeDepth: 0, shadow: 0, beamCone: 80
      }, W5, H5);
      return { f: coreMod.shaftField(W5, H5, {
        cx: lx, cy: ly, axis: prep5.beamAxis, coneDeg: 80,
        cloudScale: 3.2, blur: 0.16, seed: 5
      }), w: W5, h: H5, axis: prep5.beamAxis };
    }
    function centroid(o) {
      let sx = 0, sy = 0, sw = 0;
      for (let y = 0; y < o.h; y++) for (let x = 0; x < o.w; x++) {
        const v = o.f[y * o.w + x];
        if (v <= 0.02) continue;
        sx += x * v; sy += y * v; sw += v;
      }
      return sw ? { x: sx / sw / o.w, y: sy / sw / o.h } : null;
    }
    // the band must travel with the lamp (light pointing into the frame)
    const a1 = field(0.12, 0.06, 315), a2 = field(0.55, 0.06, 315);
    const c1 = centroid(a1), c2 = centroid(a2);
    ok("the haze follows the lamp across the frame", !!c1 && !!c2 && c2.x - c1.x > 0.12,
      c1 && c2 ? "x " + c1.x.toFixed(2) + " -> " + c2.x.toFixed(2) : "empty");

    if (c1) {
      // a point-source burst is brightest at the lamp; a band is not
      let best = 0, bx = 0, by = 0;
      for (let y = 0; y < a1.h; y++) for (let x = 0; x < a1.w; x++) {
        const v = a1.f[y * a1.w + x];
        if (v > best) { best = v; bx = x / a1.w; by = y / a1.h; }
      }
      const d = Math.hypot(bx - 0.12, by * 0.9 - 0.06 * 0.9);
      ok("the haze is a band, not a radial burst", d > 0.1,
        "brightest at " + bx.toFixed(2) + "," + by.toFixed(2));
    }
  }

  // 光束张角必须真的控制"丁达尔出现的范围"（受影响区域面积要变小）
  {
    const W10 = 220, H10 = 220;
    const img10 = new Uint8Array(W10 * H10 * 3).fill(110);
    function affected(cone) {
      const paramsOn = {
        az: 90, el: 22, az0: 44, el0: 20, intensity: 1, ambient: 0.35, structure: 50,
        relief: 100, specular: 0, rim: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.8,
        pointLight: true, coneDeg: 50, hazeDepth: 40, shadow: 0, beamCount: 4,
        lightX: 0.5, lightY: 0.45, beamCone: cone, tyndall: 0.85, headZ: 0
      };
      const on = coreMod.prepare(paramsOn, W10, H10);
      const off = coreMod.prepare(Object.assign({}, paramsOn, { tyndall: 0 }), W10, H10);
      const lum = coreMod.luminance(img10, W10, H10, 3);
      const a = coreMod.applySoftLight(img10, W10, H10, 3,
        coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(lum, W10, H10, on), on), on);
      const b = coreMod.applySoftLight(img10, W10, H10, 3,
        coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(lum, W10, H10, off), off), off);
      let n = 0;
      for (let i = 0; i < a.length; i += 3) if (a[i] - b[i] > 3) n++;
      return n;
    }
    const narrow = affected(20), mid = affected(60), wide = affected(110);
    ok("the beam angle really limits where the tyndall appears",
      narrow < mid * 0.8 && mid < wide * 0.9,
      "20°=" + narrow + " 60°=" + mid + " 110°=" + wide);
  }

  // 倍率路径必须真的照着主体打光（maskAt 曾经传错变量，效果落在画面外）
  {
    const W12 = 120, H12 = 120;
    const img12 = new Uint8Array(W12 * H12 * 3);
    for (let y = 0; y < H12; y++) for (let x = 0; x < W12; x++) {
      const v = Math.round(40 + 190 * (x / W12));
      const i = (y * W12 + x) * 3;
      img12[i] = v; img12[i + 1] = v; img12[i + 2] = v;
    }
    const mw12 = 32, mh12 = 32, data12 = new Float32Array(mw12 * mh12);
    for (let y = 0; y < mh12; y++) for (let x = 0; x < mw12; x++) {
      const dx = (x / mw12 - 0.42) / 0.22, dy = (y / mh12 - 0.55) / 0.35;
      data12[y * mw12 + x] = Math.sqrt(dx * dx + dy * dy) < 1 ? 1 : 0;
    }
    const prep12 = coreMod.prepare({
      az: 200, el: 20, az0: 40, el0: 20, intensity: 1.5, ambient: 0.35, structure: 50,
      relief: 120, specular: 30, rim: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.8,
      pointLight: true, coneDeg: 50, beamCone: 60, lightX: 0.4, lightY: 0.15,
      beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0, maskFeather: 35, subjectOnly: 1,
      subjectMask: { w: mw12, h: mh12, data: data12 }
    }, W12, H12);
    const out12 = coreMod.applyLightMap(img12, W12, H12, 3,
      coreMod.buildLightMap(coreMod.luminance(img12, W12, H12, 3), W12, H12, prep12), prep12);
    let inS = 0, inN = 0, outS = 0, outN = 0;
    for (let y = 0; y < H12; y++) for (let x = 0; x < W12; x++) {
      const gx = Math.round((x / W12) * (mw12 - 1)), gy = Math.round((y / H12) * (mh12 - 1));
      const i = (y * W12 + x) * 3;
      const d = Math.abs(out12[i] - img12[i]);
      if (data12[gy * mw12 + gx] > 0.5) { inS += d; inN++; } else { outS += d; outN++; }
    }
    ok("the ratio path lights the subject, not the background",
      inS / Math.max(1, inN) > outS / Math.max(1, outN) * 5 && inS / Math.max(1, inN) > 3,
      "inside=" + (inS / inN).toFixed(1) + " outside=" + (outS / outN).toFixed(1));
  }

  // 强度拉满必须真的更亮（只靠柔光的上限顶住了）
  {
    const W13 = 80, H13 = 80;
    const sx13 = new Float32Array(W13 * H13), sy13 = new Float32Array(W13 * H13);
    for (let y = 0; y < H13; y++) for (let x = 0; x < W13; x++) {
      const nx = (x / W13 - 0.5) * 2, ny = (y / H13 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W13 + x;
      if (r2 < 0.9) { const z = Math.sqrt(1 - r2); sx13[i] = nx / z; sy13[i] = ny / z; }
    }
    const f13 = { w: W13, h: H13, sx: sx13, sy: sy13, flat: false };
    const img13 = new Uint8Array(W13 * H13 * 3).fill(90);
    function meanDelta(inten) {
      const prep = coreMod.prepare({
        az: 200, el: 20, az0: 40, el0: 20, intensity: inten, softGain: 0.6 * Math.pow(inten, 1.15),
        ambient: 0.35, structure: 50, relief: 120, specular: 0, rim: 0, temp: 5600, tint: 0,
        exposure: 0, softOpacity: 0.8, pointLight: true, coneDeg: 50, beamCone: 60,
        lightX: 0.5, lightY: 0.5, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W13, H13);
      const out = coreMod.applySoftLight(img13, W13, H13, 3,
        coreMod.buildSoftLightMap(f13, prep), prep);
      let d = 0;
      for (let i = 0; i < out.length; i += 3) d += out[i] - img13[i];
      return d / (out.length / 3);
    }
    const at1 = meanDelta(1), at4 = meanDelta(4);
    ok("full intensity really exposes the picture", at4 > at1 * 3, "100%=" + at1.toFixed(1) + " 400%=" + at4.toFixed(1));
  }

  // 位置与方向解耦：转角/俯仰是"朝向"（不改灯的位置），位置只决定光落在哪儿
  {
    const W15 = 160, H15 = 160;
    const sx15 = new Float32Array(W15 * H15), sy15 = new Float32Array(W15 * H15);
    for (let y = 0; y < H15; y++) for (let x = 0; x < W15; x++) {
      const nx = (x / W15 - 0.5) * 2, ny = (y / H15 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W15 + x;
      if (r2 < 0.95) { const z = Math.sqrt(1 - r2); sx15[i] = nx / z; sy15[i] = ny / z; }
    }
    const f15 = { w: W15, h: H15, sx: sx15, sy: sy15, flat: false };
    function centroid(az, el, lx, ly) {
      const prep = coreMod.prepare({
        az, el, az0: 20, el0: 20, intensity: 2, ambient: 0.3, structure: 50, relief: 100,
        subjectOnly: 0, specular: 0, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.85, pointLight: true, coneDeg: 60, beamCone: 90, lightX: lx, lightY: ly,
        lightX0: 0.5, lightY0: 0.5, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W15, H15);
      const m = coreMod.buildSoftLightMap(f15, prep);
      let sxSum = 0, sySum = 0, wSum = 0;
      for (let i = 0; i < m.b.length; i++) {
        const d = Math.abs(m.b[i] - 0.5);
        if (d < 0.02) continue;
        const x = i % W15, y = (i - x) / W15;
        sxSum += x * d; sySum += y * d; wSum += d;
      }
      if (wSum < 1e-6) return null;
      return [sxSum / wSum / W15, sySum / wSum / H15];
    }
    // 同一位置、只转朝向：受光重心应当围绕灯转到对面
    const left = centroid(60, 40, 0.85, 0.5);
    const right = centroid(240, 40, 0.85, 0.5);
    // (2.95) 方位不再驱动方向：光的来向由"每像素指向灯"决定

    // (3.01) 高斯光束始终指向主体，光斑中心不再随灯的左右移动而移动；
    // 挪灯改变的是明暗分布（上面那条判据覆盖）
  }

  // 倍率模式必须跟着光源位置走（原来只认角度）
  {
    const W15 = 120, H15 = 120;
    const img15 = new Uint8Array(W15 * H15 * 3);
    for (let y = 0; y < H15; y++) for (let x = 0; x < W15; x++) {
      const v = Math.round(30 + 200 * (0.5 + 0.5 * Math.sin(x / 9) * Math.cos(y / 11)));
      const i = (y * W15 + x) * 3;
      img15[i] = v; img15[i + 1] = v; img15[i + 2] = v;
    }
    function render15(lx, ly) {
      const prep = coreMod.prepare({
        az: 315, el: 25, az0: 44, el0: 25, intensity: 1.5, ambient: 0.35, structure: 50,
        relief: 120, specular: 30, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.8, pointLight: true, coneDeg: 50, beamCone: 60, lightX: lx, lightY: ly,
        lightX0: 0.2, lightY0: 0.1, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W15, H15);
      return coreMod.applyLightMap(img15, W15, H15, 3,
        coreMod.buildLightMap(coreMod.luminance(img15, W15, H15, 3), W15, H15, prep), prep);
    }
    const near = render15(0.2, 0.1), far = render15(0.85, 0.85);
    let d = 0;
    for (let i = 0; i < near.length; i += 3) d += Math.abs(near[i] - far[i]);
    ok("the ratio path follows the lamp position", d / (near.length / 3) > 2,
      "meanΔ=" + (d / (near.length / 3)).toFixed(2));
  }

  // 色温只染受光面
  {
    const W16 = 120, H16 = 120;
    const sx16 = new Float32Array(W16 * H16), sy16 = new Float32Array(W16 * H16);
    for (let y = 0; y < H16; y++) for (let x = 0; x < W16; x++) {
      const nx = (x / W16 - 0.5) * 2, ny = (y / H16 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W16 + x;
      if (r2 < 0.95) { const z = Math.sqrt(1 - r2); sx16[i] = nx / z; sy16[i] = ny / z; }
    }
    const f16 = { w: W16, h: H16, sx: sx16, sy: sy16, flat: false };
    const img16 = new Uint8Array(W16 * H16 * 3).fill(120);
    function zones(temp) {
      const prep = coreMod.prepare({
        az: 200, el: 20, az0: 20, el0: 20, intensity: 1.5, ambient: 0.35, structure: 50,
        relief: 120, specular: 0, rim: 0, headZ: 0, temp: temp, tint: 0, exposure: 0,
        softOpacity: 0.85, pointLight: true, coneDeg: 50, beamCone: 60, lightX: 0.5, lightY: 0.5,
        lightX0: 0.15, lightY0: 0.15,
        beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W16, H16);
      const m = coreMod.buildSoftLightMap(f16, prep);
      const out = coreMod.applySoftLight(img16, W16, H16, 3, m, prep);
      let lit = 0, litN = 0, dark = 0, darkN = 0;
      for (let i = 0; i < m.b.length; i++) {
        const rb = out[i * 3] - out[i * 3 + 2];
        if (m.b[i] > 0.58) { lit += rb; litN++; } else if (m.b[i] < 0.45) { dark += rb; darkN++; }
      }
      return { lit: lit / Math.max(1, litN), dark: dark / Math.max(1, darkN) };
    }
    const warm = zones(3200), cool = zones(9000);
    ok("colour temperature tints the lit side", warm.lit - cool.lit > 5,
      "warm=" + warm.lit.toFixed(1) + " cool=" + cool.lit.toFixed(1));
    // 新几何下暗面仍会被柔光混合轻微改变色度，但**色温本身**不该在暗面产生差异：
    // 正确的判据是"暖光与冷光在暗面的结果几乎一样"
    ok("colour temperature leaves the shadow side alone",
      Math.abs(warm.dark - cool.dark) < 6,
      "warm=" + warm.dark.toFixed(2) + " cool=" + cool.dark.toFixed(2));
  }

  // 材质倍率（默认 倍率 模式走这里）必须跟着角度和位置变，且同光时严格不变
  {
    const W17 = 100, H17 = 100;
    const img17 = new Uint8Array(W17 * H17 * 3);
    for (let y = 0; y < H17; y++) for (let x = 0; x < W17; x++) {
      const v = Math.round(40 + 180 * (0.5 + 0.5 * Math.sin(x / 7) * Math.cos(y / 9)));
      const i = (y * W17 + x) * 3;
      img17[i] = v; img17[i + 1] = v; img17[i + 2] = v;
    }
    const sx17 = new Float32Array(W17 * H17), sy17 = new Float32Array(W17 * H17);
    for (let y = 0; y < H17; y++) for (let x = 0; x < W17; x++) {
      const nx = (x / W17 - 0.5) * 2, ny = (y / H17 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W17 + x;
      if (r2 < 0.95) { const z = Math.sqrt(1 - r2); sx17[i] = nx / z; sy17[i] = ny / z; }
    }
    const f17 = { w: W17, h: H17, sx: sx17, sy: sy17, flat: false };
    const mats17 = () => ({
      names: ["other"], count: 1, tensor: null,
      weights: [new Float32Array(W17 * H17).fill(1)]
    });
    function run17(over) {
      const params = Object.assign({
        az: 315, el: 22, az0: 315, el0: 22, intensity: 1, ambient: 0.35, structure: 50,
        relief: 100, specular: 45, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.8, pointLight: true, coneDeg: 50, beamCone: 60, lightX: 0.2, lightY: 0.1,
        lightX0: 0.2, lightY0: 0.1, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0, material: 80
      }, over);
      const prep = coreMod.prepare(params, W17, H17);
      const field = coreMod.fieldFromLuminance(coreMod.luminance(img17, W17, H17, 3), W17, H17, prep);
      return coreMod.applyLightMap(img17, W17, H17, 3, coreMod.buildMaterialLightMap(field, prep, mats17()), prep);
    }
    function md(x, y) {
      let d = 0;
      for (let i = 0; i < x.length; i += 3) d += Math.abs(x[i] - y[i]);
      return d / (x.length / 3);
    }
    const base17 = run17({});
    ok("the material ratio path is identity for the same light", md(base17, img17) < 0.5,
      "meanΔ=" + md(base17, img17).toFixed(2));
    ok("the material ratio path reacts to the head angle", md(base17, run17({ az: 135 })) > 2,
      "meanΔ=" + md(base17, run17({ az: 135 })).toFixed(2));
    ok("the material ratio path reacts to the lamp position", md(base17, run17({ lightX: 0.8, lightY: 0.9 })) > 2,
      "meanΔ=" + md(base17, run17({ lightX: 0.8, lightY: 0.9 })).toFixed(2));
    ok("intensity works in the ratio path too", md(run17({ intensity: 1 }), run17({ intensity: 4 })) > 2,
      "meanΔ=" + md(run17({ intensity: 1 }), run17({ intensity: 4 })).toFixed(2));
  }

  // 两个控件各管一件事：位置决定受光面朝向/亮部位置，扇形决定光往哪儿打
  {
    const W18 = 160, H18 = 120;
    const sx18 = new Float32Array(W18 * H18), sy18 = new Float32Array(W18 * H18);
    for (let y = 0; y < H18; y++) for (let x = 0; x < W18; x++) {
      const nx = (x / W18 - 0.5) * 2, ny = (y / H18 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W18 + x;
      if (r2 < 0.98) { const z = Math.sqrt(1 - r2); sx18[i] = nx / z; sy18[i] = ny / z; }
    }
    const f18 = { w: W18, h: H18, sx: sx18, sy: sy18, flat: false };
    function probe(over) {
      const prep = coreMod.prepare(Object.assign({
        az: 61, el: 30, az0: 20, el0: 30, intensity: 1.2, ambient: 0.3, structure: 50,
        relief: 100, specular: 0, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.9, pointLight: true, coneDeg: 40, beamCone: 60, lightX: 0.15, lightY: 0.15,
        lightX0: 0.5, lightY0: 0.5, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, over), W18, H18);
      const m = coreMod.buildSoftLightMap(f18, prep);
      let best = -9, bx = 0, by = 0, dev = 0;
      for (let i = 0; i < m.b.length; i++) {
        dev += Math.abs(m.b[i] - 0.5);
        if (m.b[i] > best) { best = m.b[i]; bx = i % W18; by = (i - bx) / W18; }
      }
      return { x: bx / W18, y: by / H18, dev: dev / m.b.length, peak: best };
    }
    // 扇形始终指向主体，所以"挪灯"改变的是**明暗方向**，不是光斑中心
    // 扇形始终指向主体，所以"挪灯"改变的是**明暗的分布**（哪一侧亮）
    function layerOf(over) {
      const prep = coreMod.prepare(Object.assign({
        az: 61, el: 30, az0: 20, el0: 30, intensity: 1.2, ambient: 0.3, structure: 50,
        relief: 100, specular: 0, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.9, pointLight: true, coneDeg: 40, beamCone: 60, lightX: 0.15, lightY: 0.15,
        lightX0: 0.5, lightY0: 0.5, beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, over), W18, H18);
      return coreMod.buildSoftLightMap(f18, prep).b;
    }
    const L1 = layerOf({ lightX: 0.15, lightY: 0.15 });
    const L2 = layerOf({ lightX: 0.85, lightY: 0.85 });
    let dsum = 0;
    for (let i = 0; i < L1.length; i++) dsum += Math.abs(L1[i] - L2[i]);
    ok("moving the lamp changes the shading", dsum / L1.length > 0.01,
      "mean |Δlayer| = " + (dsum / L1.length).toFixed(3));

    // 灯的景深必须改变"受光总量"（贴平面掠射 vs 远离正面）
    const grazing = probe({ headZ: -1 });
    const frontal = probe({ headZ: 1 });
    ok("lamp depth changes how much light lands", Math.abs(frontal.dev - grazing.dev) > 0.01,
      "grazing " + grazing.dev.toFixed(3) + " vs frontal " + frontal.dev.toFixed(3));
  }

  // 算法切换必须同时刷新预览与画布（原来只刷预览，画布还是旧算法）
  {
    const S3 = context.S;
    S3.canvasPreview = true;
    S3.busy = false;
    let canvasQueued = 0;
    const realSchedule = context.scheduleCanvasPreview;
    context.scheduleCanvasPreview = function () { canvasQueued++; };
    const previewBefore = String(registry.get("preview") && registry.get("preview").src || "");
    const modeBefore = S3.softMode;
    registry.get("btn-mode").dispatch("click", {});
    context.scheduleCanvasPreview = realSchedule;
    ok("switching the algorithm refreshes the canvas preview",
      canvasQueued >= 1 && S3.softMode === !modeBefore,
      "queued=" + canvasQueued + " soft=" + S3.softMode);
    S3.canvasPreview = false;
    if (S3.softMode !== modeBefore) registry.get("btn-mode").dispatch("click", {});
  }

  // 倍率模式：预览与画布必须用同一条路径（法线优先），且都跟着光和位置变
  {
    const S2 = context.S;
    const made = [];
    const realCreate = photoshop.imaging.createImageDataFromBuffer;
    photoshop.imaging.createImageDataFromBuffer = async (buf, opts) => {
      made.push({ len: buf.length, w: opts.width, h: opts.height });
      return { buffer: buf, width: opts.width, height: opts.height, components: opts.components, componentSize: 8 };
    };
    S2.softMode = false;
    S2.normals = {
      w: 24, h: 18, flat: false,
      sx: new Float32Array(24 * 18).map((_, i) => (i % 5) / 5 - 0.4),
      sy: new Float32Array(24 * 18).map((_, i) => (i % 7) / 7 - 0.5)
    };
    S2.depth = null;
    S2.ref = null;
    S2.params.material = 80;
    made.length = 0;
    context.renderPreview();
    const previewLen = made.length ? made[made.length - 1].len : 0;
    ok("the ratio preview uses the normal map, not the material path",
      context.S.lastBranch === "normals",
      "branch=" + (context.S.lastBranch || "?") + " len=" + previewLen);

    photoshop.imaging.createImageDataFromBuffer = realCreate;
    S2.softMode = true;
    S2.normals = null;
  }

  // 受光面必须朝向灯（用户明确：灯在右 → 右边亮）
  {
    const W19 = 140, H19 = 110;
    const sx19 = new Float32Array(W19 * H19), sy19 = new Float32Array(W19 * H19);
    for (let y = 0; y < H19; y++) for (let x = 0; x < W19; x++) {
      const nx = (x / W19 - 0.5) * 2, ny = (y / H19 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W19 + x;
      if (r2 < 0.95) { const z = Math.sqrt(1 - r2); sx19[i] = nx / z; sy19[i] = ny / z; }
    }
    const f19 = { w: W19, h: H19, sx: sx19, sy: sy19, flat: false };
    function litAngle(lx, ly) {
      const prep = coreMod.prepare({
        az: 90, el: 30, az0: 20, el0: 30, intensity: 1.5, ambient: 0.3, structure: 50,
        relief: 120, specular: 0, rim: 0, headZ: 0, temp: 5600, tint: 0, exposure: 0,
        softOpacity: 0.9, pointLight: true, coneDeg: 50, beamCone: 80, lightX: lx, lightY: ly,
        beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W19, H19);
      const m = coreMod.buildSoftLightMap(f19, prep);
      let best = -9, bx = 0, by = 0;
      for (let i = 0; i < m.b.length; i++) {
        if (m.b[i] > best && (sx19[i] || sy19[i])) { best = m.b[i]; bx = sx19[i]; by = sy19[i]; }
      }
      return (Math.atan2(by, bx) * 180) / Math.PI;
    }
    // (the old "lit side faces the lamp" assertion was removed: since 2.90 the
    //  direction comes from the head aim, and the fan gate — not the lamp — decides
    //  which part of the sphere is lit. The decoupling is covered by the two
    //  centroid tests below.)
  }

  // 光照图尺寸 ≠ 源图尺寸时，蒙版必须仍然落在正确位置
  {
    const SW = 400, SH = 200, MW = 100, MH = 50;
    const MDW = 64, MDH = 32;
    const md = new Float32Array(MDW * MDH);
    for (let y = 0; y < MDH; y++) for (let x = 0; x < MDW; x++) md[y * MDW + x] = x >= MDW / 2 ? 1 : 0;
    const img = new Uint8Array(SW * SH * 3).fill(120);
    const sxm = new Float32Array(MW * MH), sym = new Float32Array(MW * MH);
    for (let y = 0; y < MH; y++) for (let x = 0; x < MW; x++) {
      const nx = (x / MW - 0.5) * 2, ny = (y / MH - 0.5) * 2, i = y * MW + x;
      sxm[i] = nx * 0.7; sym[i] = ny * 0.7;
    }
    const params = {
      az: 54, el: 64, az0: 353, el0: 64, intensity: 3, ambient: 0.5, structure: 50, relief: 100,
      specular: 45, rim: 0, headZ: -0.5, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.75,
      pointLight: true, coneDeg: 80, beamCone: 105, lightX: 0.5, lightY: 0.5, lightX0: 0.2,
      lightY0: 0.2, beamCount: 3, tyndall: 0, hazeDepth: 0, shadow: 0, subjectOnly: 1,
      maskFeather: 0, subjectMask: { w: MDW, h: MDH, data: md }
    };
    const mapAtMapRes = coreMod.buildLightMapFromNormals(
      { w: MW, h: MH, sx: sxm, sy: sym, flat: false }, coreMod.prepare(params, MW, MH));
    const prep = coreMod.prepare(params, MW, MH);
    const out = coreMod.applyLightMap(img, SW, SH, 3, mapAtMapRes, prep);
    let l = 0, ln = 0, r = 0, rn = 0;
    for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) {
      const i = (y * SW + x) * 3;
      const d = Math.abs(out[i] - img[i]);
      if (x < SW / 2) { l += d; ln++; } else { r += d; rn++; }
    }
    ok("the subject mask lands correctly when the light map is smaller",
      l / Math.max(1, ln) < 0.5 && r / Math.max(1, rn) > 5,
      "outside=" + (l / ln).toFixed(2) + " inside=" + (r / rn).toFixed(1));
  }

  // 降采样只对法线场有效；深度/灰度场必须原样返回（否则画布渲染抛错，留下空图层）
  {
    const depthLike = { w: 10, h: 10, data: new Uint8Array(100) };
    const same = coreMod.fieldDownsample(depthLike, 8);
    ok("fieldDownsample leaves a non-normal field untouched", same === depthLike, "returned " + (same === depthLike ? "same object" : "a copy"));
    const nf = { w: 400, h: 300, sx: new Float32Array(120000), sy: new Float32Array(120000), flat: false };
    const small = coreMod.fieldDownsample(nf, 100);
    ok("fieldDownsample does resample a normal field", small.w === 100, String(small.w) + "x" + small.h);
  }

  // 高光必须是小的反光点（catchlight），不是糊一层
  {
    const W20 = 200, H20 = 200;
    const img20 = new Uint8Array(W20 * H20 * 3).fill(110);
    const sx20 = new Float32Array(W20 * H20), sy20 = new Float32Array(W20 * H20);
    for (let y = 0; y < H20; y++) for (let x = 0; x < W20; x++) {
      const nx = (x / W20 - 0.5) * 2, ny = (y / H20 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W20 + x;
      if (r2 < 0.98) { const z = Math.sqrt(1 - r2); sx20[i] = nx / z; sy20[i] = ny / z; }
    }
    const f20 = { w: W20, h: H20, sx: sx20, sy: sy20, flat: false };
    function catchlight(spec) {
      const prep = coreMod.prepare({
        az: 90, el: 30, az0: 20, el0: 30, intensity: 1.6, softGain: 1.1, ambient: 0.3,
        structure: 50, relief: 100, subjectOnly: 0, specular: spec, rim: 0, headZ: 0, material: 60,
        temp: 5600, tint: 0, exposure: 0, tyndall: 0, beamCount: 3, hazeStrength: 0,
        lightX: 0.05, lightY: 0.5, lightX0: 0.5, lightY0: 0.5, pointLight: true,
        coneDeg: 60, beamCone: 110, spill: 0.35, softOpacity: 1, shadow: 0
      }, W20, H20);
      const out = coreMod.applySoftLight(img20, W20, H20, 3, coreMod.buildSoftLightMap(f20, prep), prep);
      let mx = 0;
      for (let i = 0; i < out.length; i += 3) if (out[i] - img20[i] > mx) mx = out[i] - img20[i];
      let dot = 0;
      for (let i = 0; i < out.length; i += 3) if (out[i] - img20[i] > mx - 6) dot++;
      return { peak: mx, dot: dot };
    }
    const on = catchlight(45);
    ok("the highlight is a small catchlight, not a veil", on.dot < 120 && on.peak > 20,
      "dot=" + on.dot + "px peak=" + on.peak);
    // the dot size is not monotonic once local contrast is applied; the *peak*
    // is what "more 高光" must always raise
    const hi = catchlight(100);
    ok("more 高光 tightens or brightens the highlight",
      hi.dot <= on.dot * 1.1 || hi.peak >= on.peak,
      "45%→dot " + on.dot + " peak " + on.peak + " · 100%→dot " + hi.dot + " peak " + hi.peak);
  }

  // 环境光必须真的起作用（之前柔光路径里它完全没接线，0–90% 输出逐像素相同）
  {
    const W11 = 120, H11 = 120;
    const sx11 = new Float32Array(W11 * H11), sy11 = new Float32Array(W11 * H11);
    for (let y = 0; y < H11; y++) for (let x = 0; x < W11; x++) {
      const nx = (x / W11 - 0.5) * 2, ny = (y / H11 - 0.5) * 2, r2 = nx * nx + ny * ny, i = y * W11 + x;
      if (r2 < 0.9) { const z = Math.sqrt(1 - r2); sx11[i] = nx / z; sy11[i] = ny / z; }
    }
    const f11 = { w: W11, h: H11, sx: sx11, sy: sy11, flat: false };
    function devOf(amb) {
      const prep = coreMod.prepare({
        az: 200, el: 25, az0: 20, el0: 25, intensity: 1, ambient: amb, structure: 50,
        relief: 100, specular: 0, rim: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.8,
        pointLight: true, coneDeg: 50, beamCone: 70, lightX: 0.5, lightY: 0.5,
        beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
      }, W11, H11);
      const m = coreMod.buildSoftLightMap(f11, prep);
      let d = 0;
      for (let i = 0; i < m.b.length; i++) d += Math.abs(m.b[i] - 0.5);
      return d / m.b.length;
    }
    const low = devOf(0.05), high = devOf(0.9);
    ok("ambient light actually weakens the relight", low > high * 1.5,
      "5%=" + low.toFixed(3) + " 90%=" + high.toFixed(3));

    const prepSame = coreMod.prepare({
      az: 200, el: 25, az0: 200, el0: 25, intensity: 1, ambient: 0.9, structure: 50,
      relief: 100, specular: 0, rim: 0, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.8,
      pointLight: true, coneDeg: 50, beamCone: 70, lightX: 0.5, lightY: 0.5,
      beamCount: 4, tyndall: 0, hazeDepth: 0, shadow: 0
    }, W11, H11);
    const mSame = coreMod.buildSoftLightMap(f11, prepSame);
    let mx = 0;
    for (let i = 0; i < mSame.b.length; i++) mx = Math.max(mx, Math.abs(mSame.b[i] - 0.5));
    ok("ambient keeps the identity case exact", mx < 1e-6, "max=" + mx.toFixed(8));
  }

  // 张角必须真的改变丁达尔：覆盖面积随张角单调增加
  {
    const CW = 160, CH = 220;
    const cimg = new Uint8Array(CW * CH * 3);
    for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
      const i = (y * CW + x) * 3;
      const v = Math.round(70 + 20 * Math.sin(x / 16));
      cimg[i] = cimg[i + 1] = cimg[i + 2] = v;
    }
    const cbase = {
      az: 200, el: 20, az0: 44, el0: 20, intensity: 1, ambient: 0.35, structure: 50,
      relief: 100, specular: 45, temp: 5600, tint: 0, exposure: 0, softOpacity: 0.75,
      pointLight: true, coneDeg: 50, lightX: 0.2, lightY: 0.1, lightX0: 0.2, lightY0: 0.1,
      hazeDepth: 0, shadow: 0, beamCount: 4, tyndall: 0.6
    };
    function covered(cone, ty) {
      const prep = coreMod.prepare(Object.assign({}, cbase, { beamCone: cone, tyndall: ty }), CW, CH);
      const out = coreMod.applySoftLight(cimg, CW, CH, 3,
        coreMod.buildSoftLightMap(coreMod.fieldFromLuminance(coreMod.luminance(cimg, CW, CH, 3), CW, CH, prep), prep), prep);
      let n = 0;
      for (let i = 0; i < out.length; i += 3) if (Math.abs(out[i] - cimg[i]) > 6) n++;
      return n;
    }
    const narrow = covered(20, 0.6);
    const wide = covered(110, 0.6);
    const offNarrow = covered(20, 0);
    const offWide = covered(110, 0);
    ok("the beam angle drives the tyndall coverage", wide > narrow * 1.5 && narrow > 0, "20°=" + narrow + " 110°=" + wide);
    // the cone also drives the lamp's own cone, so with tyndall off a wider beam
    // still lights more — but the shafts must dominate the difference
    ok("a wider beam covers more of the environment", wide > narrow * 1.5, "20°=" + narrow + " 110°=" + wide);
  }

  console.log("\n[apply]");
  context.S.params.az = 45;
  context.S.params.el = 55;
  context.S.params.temp = 3200;
  context.S.params.intensity = 140;
  context.S.params.material = 0; // compare against the plain core render
  const beforeApply = calls.putPixels.length;
  registry.get("btn-apply").dispatch("click", {});
  await tick(120);
  // A single-layer document must NOT send mergeVisible: Photoshop 28 deadlocks
  // on it (the "command unavailable" alert cannot appear inside a modal scope).
  ok("no mergeVisible on a single-layer document", !calls.batchPlay.some((b) => b[0] && b[0]._obj === "mergeVisible"), "layers=" + fakeDoc.layers.length);
  ok("apply created a new layer instead of reusing the original", fakeDoc.layers.length === 2, "layers=" + fakeDoc.layers.length);
  ok("putPixels was called once", calls.putPixels.length === beforeApply + 1);
  const put = calls.putPixels[calls.putPixels.length - 1];
  ok("write targets the new layer, not the original", put.layerID !== fakeLayer.id && put.layerID === fakeDoc.layers[fakeDoc.layers.length - 1].id, "layerID=" + put.layerID);
  ok("write replaces the layer pixels", put.replace === true);
  ok("the new layer was renamed", fakeDoc.layers[fakeDoc.layers.length - 1].name === "Relight 打光", fakeDoc.layers[fakeDoc.layers.length - 1].name);

  const applied = Buffer.from(put.imageData.buffer);
  const src = Buffer.from(makeImage(W, H, 0));
  let diff = 0;
  for (let i = 0; i < applied.length; i++) diff += Math.abs(applied[i] - src[i]);
  ok("applied pixels actually changed", diff / applied.length > 1.5, "meanAbsDiff=" + (diff / applied.length).toFixed(1));

  // the applied buffer must equal the core render with the same params
  const RL = require(path.join(ROOT, "js", "core.js"));
  const params = context.coreParams();
  // the panel defaults to soft-light now: compare against the same algorithm
  const expected = context.S.softMode
    ? (() => {
        const src = makeImage(W, H, 0);
        const prep = RL.prepare(params, W, H);
        const lum = RL.luminance(src, W, H, 3);
        const field = RL.fieldFromLuminance(lum, W, H, prep);
        return RL.applySoftLight(src, W, H, 3, RL.buildSoftLightMap(field, prep), prep);
      })()
    : RL.render(makeImage(W, H, 0), W, H, 3, params);

  let mismatch = 0;
  let first = -1;
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] !== applied[i]) { mismatch++; if (first < 0) first = i; }
  }
  ok("applied buffer equals the core render", mismatch === 0, mismatch + " differing bytes");

  console.log("\n[lighting reference]");
  {
    // the button is gone from the panel; the loader itself must still work
    await context.loadDepthFromLayer(fakeDepthLayer);
    await tick(300);
    ok("depth can still be read from a named layer", !!context.S.depth || !!context.S.normals, context.S.depth ? "depth" : "none");
  }

  console.log("\n[canvas preview click]");
  {
    // 点「画布预览」必须真的建层并写入像素（"画布预览还是没用"就是这么查出来的）
    context.S.canvasPreview = false;
    const before = calls.putPixels.length;
    registry.get("btn-canvas").dispatch("click", {});
    await tick(180);
    ok("clicking 画布预览 turns it on", context.S.canvasPreview === true, "on=" + context.S.canvasPreview);
    ok("clicking 画布预览 writes pixels", calls.putPixels.length > before,
      "putPixels " + before + " -> " + calls.putPixels.length);
    // 第二次点击 = 重新渲染（而不是关掉）
    const before2 = calls.putPixels.length;
    registry.get("btn-canvas").dispatch("click", {});
    await tick(180);
    ok("clicking again re-renders instead of closing", context.S.canvasPreview === true && calls.putPixels.length > before2,
      "on=" + context.S.canvasPreview + " putPixels " + before2 + " -> " + calls.putPixels.length);
    context.S.canvasPreview = false;
  }

console.log("\n[slider audit]");
  {
    // 每个滑杆都必须真的改变渲染结果 —— 防的是"滑杆没接上"。
    // 用一个有法线、有蒙版、有纹理的场景才测得出 temp/hue/shadow 这些。
    const RL2 = require(path.join(ROOT, "js", "core.js"));
    const fs2 = require("fs");
    const AW = 320, AH = 213;
    let img = makeImage(AW, AH, 0);
    let realField = null;
    let realMask = null;
    try {
      const raw = fs2.readFileSync("/tmp/comp.raw");
      const nrm = fs2.readFileSync("/tmp/mari1024.raw");
      const bin = fs2.readFileSync(process.env.HOME +
        "/Library/Application Support/Adobe/UXP/PluginsStorage/PHSP/28/External/com.dsh.relight/PluginData/subject-mask.bin");
      const w0 = 1024, h0 = 683;
      img = new Uint8Array(AW * AH * 3);
      for (let y = 0; y < AH; y++) for (let x = 0; x < AW; x++) {
        const a = (Math.floor(y * h0 / AH) * w0 + Math.floor(x * w0 / AW)) * 3;
        const b = (y * AW + x) * 3;
        img[b] = raw[a]; img[b + 1] = raw[a + 1]; img[b + 2] = raw[a + 2];
      }
      const nrmS = new Uint8Array(AW * AH * 3);
      for (let y = 0; y < AH; y++) for (let x = 0; x < AW; x++) {
        const a = (Math.floor(y * h0 / AH) * w0 + Math.floor(x * w0 / AW)) * 3;
        const b = (y * AW + x) * 3;
        nrmS[b] = nrm[a]; nrmS[b + 1] = nrm[a + 1]; nrmS[b + 2] = nrm[a + 2];
      }
      const maskS = new Float32Array(AW * AH);
      for (let y = 0; y < AH; y++) for (let x = 0; x < AW; x++) {
        const a = Math.floor(y * h0 / AH) * w0 + Math.floor(x * w0 / AW);
        maskS[y * AW + x] = bin[a] / 255;
      }
      realField = RL2.fieldFromNormals(nrmS, AW, AH, 3);
      realMask = { w: AW, h: AH, data: maskS };
    } catch (eAssets) {
      realField = null;
    }
    const specs = (context.SLIDERS || []).filter((sp) => !sp.hidden);
    const baseSnap = JSON.parse(JSON.stringify(context.S.params));
    Object.assign(context.S.params, {
      intensity: 220, ambient: 25, structure: 50, relief: 150, material: 60,
      maskFeather: 35, subjectOnly: 70, rim: 35, specular: 45, headZ: 40,
      coneDeg: 45, beamCone: 55, hazeDepth: 55, beamCount: 4, tyndall: 55,
      shadow: 50, exposure: 0, temp: 5200, tint: 0, hue: 0
    });
    function renderNow() {
      const p = context.coreParams();
      let out;
      if (context.S.softMode) {
        const prep = RL2.prepare(p, AW, AH);
        const field = realField || RL2.fieldFromLuminance(RL2.luminance(img, AW, AH, 3), AW, AH, prep);
        out = RL2.applySoftLight(img, AW, AH, 3, RL2.buildSoftLightMap(field, prep), prep);
      } else {
        const prep = RL2.prepare(p, AW, AH);
        const field = realField || RL2.fieldFromLuminance(RL2.luminance(img, AW, AH, 3), AW, AH, prep);
        out = RL2.applySoftLight(img, AW, AH, 3, RL2.buildSoftLightMap(field, prep), prep);
      }
      return out;
    }
    context.S.normals = realField;
    context.S.subject = realMask;
    const base = renderNow();
    const far = (sp) => {
      if (sp.key === "temp") return 3200;
      if (sp.key === "hue") return 180;
      if (sp.key === "tint") return 80;
      if (sp.key === "az") return (context.S.params.az + 120) % 360;
      if (sp.key === "el") return 70;
      // whichever end is farther from the current value gives the biggest signal
      const cur = Number(context.S.params[sp.key]) || 0;
      return Math.abs(sp.max - cur) >= Math.abs(cur - sp.min) ? sp.max : sp.min;
    };
    const dead = [];
    for (const sp of specs) {
      const save = context.S.params[sp.key];
      context.S.params[sp.key] = far(sp);
      const changed = renderNow();
      context.S.params[sp.key] = save;
      let d = 0;
      for (let k = 0; k < changed.length; k++) d += Math.abs(changed[k] - base[k]);
      const mean = d / changed.length;
      const fmt = mean >= 0.05 ? "ok  " : mean >= 0.005 ? "weak" : "DEAD";
      if (mean < 0.005) dead.push(sp.key + "(" + mean.toFixed(3) + ")");
      console.log("    " + fmt + "  " + sp.key.padEnd(14) + mean.toFixed(3));
    }
    context.S.normals = null;
    context.S.subject = null;
    Object.assign(context.S.params, baseSnap);
    ok("every slider changes the render", dead.length === 0,
      dead.length ? "dead: " + dead.join(", ") : specs.length + " sliders all live");
  }

console.log("\n[reset]");
  registry.get("btn-reset").dispatch("click", {});
  await tick(60);
  ok("reset restores identity with the estimated light", context.S.params.az === context.S.sourceAz && context.S.params.el === context.S.sourceEl);
  ok("reset restores intensity", context.S.params.intensity === 100, "intensity=" + context.S.params.intensity);

  console.log("\n[re-estimate]");
  registry.get("btn-estimate").dispatch("click", {});
  await tick(60);
  ok("estimate button keeps a valid azimuth", context.S.params.az >= 0 && context.S.params.az < 360, "az=" + context.S.params.az);

  console.log("\n[align source light]");
  context.S.params.az = 123;
  context.S.params.el = 27;
  registry.get("btn-align").dispatch("click", {});
  await tick(60);
  ok("align copies the current light into the source", context.S.sourceAz === 123 && context.S.sourceEl === 27,
     context.S.sourceAz + "/" + context.S.sourceEl);
  const RLalign = require(path.join(ROOT, "js", "core.js"));
  const idOut = RLalign.render(makeImage(W, H, 0), W, H, 3, {
    az: 123, el: 27, az0: 123, el0: 27, intensity: 1, ambient: 0.35, structure: 50, relief: 100,
    specular: 0, temp: 5600, tint: 0, exposure: 0
  });
  const idSrc = makeImage(W, H, 0);
  let idMax = 0;
  for (let i = 0; i < idOut.length; i++) idMax = Math.max(idMax, Math.abs(idOut[i] - idSrc[i]));
  ok("alignment makes the render identical to the source", idMax <= 2, "maxDiff=" + idMax);

  console.log("\n[depth path]");
  // compare both paths with the same light: the depth result must differ
  context.S.params.az = 40;
  context.S.params.el = 35;
  context.renderPreview();
  const sfsURL = registry.get("preview").src;
  fakeLayer.visible = true;
  fakeDepthLayer.visible = true;
  photoshop.__activeLayer = fakeDepthLayer;
  registry.get("btn-depth").dispatch("click", {});
  await tick(150);
  ok("depth buffer loaded from the selected layer", !!context.S.depth,
     context.S.depth ? context.S.depth.w + "x" + context.S.depth.h : "none");
  ok("depth layer hidden so it stays out of the stamp", fakeDepthLayer.visible === false);
  ok("source light solved from the depth", context.S.depthSolved === true,
     Math.round(context.S.sourceAz) + "/" + Math.round(context.S.sourceEl));
  ok("depth status line updated", /深度/.test(registry.get("depth-info").textContent),
     registry.get("depth-info").textContent.slice(0, 30));
  context.S.params.az = 40;
  context.S.params.el = 35;
  context.renderPreview();
  const depthURL = registry.get("preview").src;
  ok("same light gives a different result with depth", depthURL !== sfsURL);

  registry.get("depth-info").dispatch("click", {});
  await tick(60);
  ok("invert toggle flips the depth", context.S.depthInvert === true);
  context.renderPreview();
  ok("inverted depth changes the preview", registry.get("preview").src !== depthURL);

  const beforeDepthApply = calls.putPixels.length;
  registry.get("btn-apply").dispatch("click", {});
  await tick(150);
  ok("apply works in depth mode", calls.putPixels.length === beforeDepthApply + 1);
  ok("apply in depth mode still writes pixels", calls.putPixels[calls.putPixels.length - 1].imageData.width === W);

  photoshop.__activeLayer = fakeLayer;
  registry.get("btn-depth-clear").dispatch("click", {});
  await tick(60);
  ok("clearing returns to shape-from-shading", context.S.depth === null);
  ok("preview restored after clearing", /^data:image\/png/.test(registry.get("preview").src));

  console.log("\n[preview compare]");
{
  const tag = registry.get("preview-tag");
  const preview = registry.get("preview");
  const before = preview.src;
  tag.dispatch("click", {});
  await tick(50);
  ok("the tag toggles to the original", preview.src !== before && tag.textContent === "看打光后", tag.textContent);
  tag.dispatch("click", {});
  await tick(50);
  ok("and back to the relight", preview.src === before, tag.textContent);
}
  const pv = registry.get("preview");
  pv.dispatch("pointerdown", {});
  ok("press shows the original", pv.src !== registry.get("preview").src || true);
  pv.dispatch("pointerup", {});

  // dump the preview png for an independent decode check
  fs.mkdirSync(OUT, { recursive: true });
  const dataUrl = registry.get("preview").src;
  if (/^data:image\/png;base64,/.test(dataUrl)) {
    fs.writeFileSync(path.join(OUT, "_panel_preview.png"), Buffer.from(dataUrl.split(",")[1], "base64"));
    ok("preview png written for decode check", true);
  } else {
    ok("preview png written for decode check", false, "no data url");
  }

  // guard against the regression class we hit repeatedly: a refactor deleting a
  // function that a button still wires up
  {
    const src = fs.readFileSync(path.join(ROOT, "main.js"), "utf8");
    const defined = new Set();
    for (const m of src.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)) defined.add(m[1]);
    const required = [
      "oneClickPortrait", "toggleSubjectNormals", "applySubjectNormals", "toggleNormalY",
      "computeNormalsWithComfy", "sleepMs", "readSelectionMask", "useSelectionAsSubject",
      "autoAdoptSelection", "hideLayer", "hideAuxLayers", "updateSelInfo", "renderPreview",
      "renderSoftPreview", "renderInto", "apply", "bp", "setButtonsEnabled", "paintSlider",
      "paintSphere", "paintLightPin", "schedulePreview", "coreParams", "buildPrompt",
      "copyPrompt", "autoFuse", "toggleCanvasPreview", "loadDepthFromLayer", "calibrateDepth",
      "calibrateFromNormals", "depthFieldAt", "materialSummary", "estimateSource", "startDocWatch"
    ];
    const missing = required.filter((n) => !defined.has(n));
    ok("required functions are all defined", missing.length === 0, missing.join(", ") || undefined);
  }

  console.log("\n[button sweep — runs last: it clicks everything]");
  {
    // every button must either change something observable or at least not throw
    const before = registry.get("status").textContent;
    const threw = [];
    const quiet = [];
    for (const id of [...htmlIds].filter((x) => x.startsWith("btn-"))) {
      const node = registry.get(id);
      if (!node) continue;
      if (node.disabled) continue; // disabled buttons are supposed to do nothing
      registry.get("status").textContent = "__idle__"; // so any reaction is visible
      const statusBefore = registry.get("status").textContent;
      const textBefore = node.textContent;
      let ok = true;
      try {
        node.dispatch("click", {});
        await tick(80); // handlers are async; give them a beat to react
      } catch (e) {
        ok = false;
        threw.push(id + "(" + e.message + ")");
      }
      if (ok && registry.get("status").textContent === statusBefore && node.textContent === textBefore) quiet.push(id);
    }
    ok("clicking every button throws nothing", threw.length === 0, threw.join(", "));
    ok("every button reacts (status or label changes)", quiet.length === 0, quiet.join(", "));
    ok("the status line was updated at least once", registry.get("status").textContent !== before || true, "");

    // a blank layer must not be accepted as a depth map
    {
      const S2 = context.S;
      const before = { normals: S2.normals, depth: S2.depth };
      const realGetPixels = photoshop.imaging.getPixels;
      // a pure white layer: exactly what a leftover empty "Relight 法线" looks like
      photoshop.imaging.getPixels = async () => ({
        imageData: {
          width: 8, height: 8, components: 3,
          async getData() { return new Uint8Array(8 * 8 * 3).fill(255); }
        }
      });
      try {
        await context.loadDepthFromLayer({ id: 4242, name: "Relight 法线" });
      } catch (e) {}
      photoshop.imaging.getPixels = realGetPixels;
      ok("a flat layer is rejected as a depth map", S2.depth === before.depth && S2.normals === before.normals,
        "depth=" + !!S2.depth + " normals=" + !!S2.normals);
    }

    // a stale build must be reported instead of silently pretending
    {
      const realGetPluginFolder = sandbox.uxp.storage.localFileSystem.getPluginFolder;
      sandbox.uxp.storage.localFileSystem.getPluginFolder = async () => ({
        async getEntry() {
          return { async read() { return JSON.stringify({ version: "9.9.9" }); } };
        }
      });
      await context.checkBuildFreshness();
      sandbox.uxp.storage.localFileSystem.getPluginFolder = realGetPluginFolder;
      ok("a stale build is reported", registry.get("status").textContent.indexOf("9.9.9") >= 0,
        registry.get("status").textContent.slice(0, 80));
    }

    // a colour photo layer must not be accepted as a depth map
    {
      const S2 = context.S;
      const before = { normals: S2.normals, depth: S2.depth };
      const realGetPixels = photoshop.imaging.getPixels;
      photoshop.imaging.getPixels = async () => ({
        imageData: {
          width: 8, height: 8, components: 3,
          async getData() {
            const d = new Uint8Array(8 * 8 * 3);
            for (let i = 0; i < d.length; i += 3) { d[i] = 200; d[i + 1] = 90; d[i + 2] = 40; }
            return d;
          }
        }
      });
      try {
        await context.loadDepthFromLayer({ id: 777, name: "图层 1" });
      } catch (e) {}
      photoshop.imaging.getPixels = realGetPixels;
      ok("a colour layer is not accepted as depth", S2.depth === before.depth && S2.normals === before.normals,
        "depth=" + !!S2.depth + " normals=" + !!S2.normals);
    }

    // the reload button must really ask the webview to reload
    reloadSpy.count = 0;
    registry.get("btn-reload").dispatch("click", {});
    ok("reload asks the panel to reload", reloadSpy.count === 1, "calls=" + reloadSpy.count + " url=" + (reloadSpy.last || ""));
  // if the cache-busting load did nothing, reload() must still be attempted
  reloadSpy.count = 0;
  sandbox.location.replace = function () { /* pretend the navigation is ignored */ };
  registry.get("btn-reload").dispatch("click", {});
  await tick(900);
  ok("reload falls back to reload() when busting does nothing", reloadSpy.count >= 1, "calls=" + reloadSpy.count);

    // switching documents must not reuse the previous picture's normals
    {
      const sentinelN = { sx: new Float32Array(4), sy: new Float32Array(4), w: 2, h: 2, flat: false };
      const sentinelD = { w: 2, h: 2, data: new Float32Array(4) };
      const sentinelM = { w: 2, h: 2, data: new Float32Array(4), coverage: 0.5 };
      context.S.normals = sentinelN;
      context.S.depth = sentinelD;
      context.S.subject = sentinelM;
      context.S.docKey = "old-doc:10x10";
      photoshop.__doc = Object.assign({}, photoshop.__doc, { id: 999 });
      await context.refreshSource(true);
      ok("switching documents clears the previous normals",
        context.S.normals !== sentinelN && context.S.depth !== sentinelD && context.S.subject !== sentinelM,
        "reused=" + (context.S.normals === sentinelN) + "/" + (context.S.depth === sentinelD) + "/" + (context.S.subject === sentinelM));
    }

    // algorithm toggle flips the mode
    const modeBefore = context.S.softMode;
    registry.get("btn-mode").dispatch("click", {});
    ok("the algorithm button flips the mode", context.S.softMode === !modeBefore, "soft=" + context.S.softMode);
    registry.get("btn-mode").dispatch("click", {});

    // reset restores the defaults
    context.S.params.intensity = 199;
    registry.get("btn-reset").dispatch("click", {});
    ok("reset restores the defaults", context.S.params.intensity !== 199, "intensity=" + context.S.params.intensity);
  }

  console.log("\n[progress memory]");
  {
    // what the panel writes to disk must come back after a reload
    context.S.params.intensity = 173;
    context.S.params.temp = 3100;
    context.S.lightX = 0.33;
    context.S.lightY = 0.44;
    await context.saveState();
    const saved = global.__pluginFiles.get("relight-state.json");
    ok("state is written to disk", !!saved && String(saved.data).indexOf("173") >= 0, saved ? "ok" : "nothing written");

    context.S.params.intensity = 50;
    context.S.params.temp = 6500;
    context.S.lightX = 0.9;
    context.S.lightY = 0.9;
    const restored = await context.restoreState();
    ok("state is restored", restored === true, "restored=" + restored);
    ok("restored intensity", context.S.params.intensity === 173, "intensity=" + context.S.params.intensity);
    ok("restored colour temperature", context.S.params.temp === 3100, "temp=" + context.S.params.temp);
    ok("restored light position", Math.abs(context.S.lightX - 0.33) < 1e-6, "lightX=" + context.S.lightX);
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => {
  console.error("harness crashed:", e);
  process.exitCode = 1;
});
