/*
 * Relight — Photoshop UXP panel.
 *
 * The panel keeps a downscaled copy of the document composite, relights it for
 * the live preview (drawn with a PNG data URL, since UXP has no <canvas>), and
 * on "apply" relights the full resolution pixels through the Photoshop Imaging
 * API into a new layer.
 */
"use strict";

var uxp = require("uxp");
var ps = require("photoshop");
var app = ps.app;
var core = ps.core;
var action = ps.action;
var imaging = ps.imaging;
var fsLocal = uxp.storage.localFileSystem;
var formats = uxp.storage.formats;

var RL = require("./js/core.js");
/**
 * batchPlay wrapper.
 *
 * Photoshop answers some perfectly harmless requests (transform on a locked
 * layer, duplicate with nothing selected, deselect when nothing is selected)
 * with a modal "命令当前不可用 / could not complete the command" dialog, which
 * blocks the panel. Every descriptor therefore carries dialogOptions
 * "dontDisplay", and failures come back as null instead of a modal.
 */
async function bp(list, opts) {
  var clean = [];
  for (var i = 0; i < list.length; i++) {
    var d = list[i];
    if (!d || typeof d !== "object") continue;
    if (!d._options) d._options = {};
    d._options.dialogOptions = "dontDisplay";
    clean.push(d);
  }
  try {
    return await action.batchPlay(clean, opts || {});
  } catch (e) {
    return null;
  }
}


var PNG = require("./js/png.js");
var Comfy = require("./js/comfy.js");

/* ------------------------------------------------------------------ *
 * constants
 * ------------------------------------------------------------------ */

var PREVIEW_MAX_W = 640;
var PREVIEW_MAX_H = 560;
var PREVIEW_SMALL_W = 600; // 大图：低分辨率但更大的预览（长边约 760）
var PREVIEW_SMALL_H = 760;
var BIG_DOC_MP = 40;      // above this: low-res preview, live render only if it is cheap
// The *apply* path may use the normal map's native resolution (4096): measured
// 1.4 s to build the layer + 0.8 s to composite at 4096×2731 — acceptable for a
// one-shot apply, and it keeps the fine detail a 4096 normal map carries.
// The interactive previews stay at LIGHTMAP_MAX so dragging stays smooth.
var APPLY_LIGHTMAP_MAX = 8192;     // 用户要求：法线本身 8192 时才用得上
var APPLY_PIXEL_BUDGET = 30e6;    // 像素预算（8192² 会在 UXP 里吃掉 1.5GB）
// the canvas preview is the interactive one: 1600 keeps it ~2.5x faster than the
// old 4096 path with almost no visible difference at screen size
var CANVAS_LIGHTMAP_MAX = 1600;
var LIGHTMAP_MAX = 2400;  // shading map resolution for full-size renders (the
                          // normal map keeps its own, much higher, resolution)
var NORMALS_MAX = 4096;   // normal/depth maps are read at this resolution, not the
                          // 520 px preview size (that is why terminator edges looked
                          // coarse and stepped)
var MAX_MEGAPIXELS = 200;
var COMFY_EXPORT_MAX = 2048; // hard ceiling, just to avoid pathological documents
var DEFAULT_AZ = 315;
var DEFAULT_EL = 40;

var SLIDERS = [
  // 转角/俯仰在 B+B2 模型里不再参与方向（方向 = 每像素指向灯），
  // 但状态里仍保留这两个字段，避免旧存档/旧测试报错；UI 上不再生成。
  { key: "az", label: "光从哪边来", min: 0, max: 359, step: 1, def: DEFAULT_AZ, inLight: true, fmt: function (v) { return Math.round(v) + "°"; } },
  { key: "el", label: "正面程度", min: 0, max: 89, step: 1, def: DEFAULT_EL, inLight: true, fmt: function (v) {
      // 0° = 灯头贴着画面（掠射，几乎照不亮正对镜头的面）；89° = 正对镜头
      if (v < 8) return "贴画面";
      return "正面 " + Math.round((v / 89) * 100) + "%";
    } },
  { key: "intensity", label: "强度", min: 0, max: 400, step: 5, def: 100, fmt: function (v) { return Math.round(v) + "%"; } },
  { key: "ambient", label: "环境光冲淡", min: 0, max: 100, step: 1, def: 35, fmt: function (v) { return Math.round(v) + "%"; } },
  { key: "temp", label: "色温", min: 2000, max: 12000, step: 50, def: 5600, fmt: function (v) { return Math.round(v) + "K"; } },
  { key: "tint", label: "色调", min: -100, max: 100, step: 1, def: 0, bipolar: true, fmt: function (v) { return (v > 0 ? "+" : "") + Math.round(v); } },
  { key: "hue", label: "色相", min: 0, max: 360, step: 5, def: 0, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "°"; } },
  { key: "structure", label: "明暗简化", min: 0, max: 100, step: 1, def: 50, fmt: function (v) { return Math.round(v); } },
  { key: "relief", label: "光的浓度", min: 0, max: 300, step: 5, def: 100, fmt: function (v) { return Math.round(v) + "%"; } },
  { key: "material", label: "高光集中", min: 0, max: 100, step: 5, def: 60, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "%"; } },
  { key: "maskFeather", label: "边缘柔和", min: 0, max: 100, step: 5, def: 35, fmt: function (v) { return v === 0 ? "硬边" : Math.round(v) + "%"; } },
  { key: "subjectOnly", label: "只照主体", min: 0, max: 100, step: 5, def: 100, fmt: function (v) { return v === 0 ? "全图" : Math.round(v) + "%"; } },
  { key: "rim", label: "轮廓光", min: 0, max: 100, step: 5, def: 0, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "%"; } },
  { key: "specular", label: "高光", min: 0, max: 100, step: 1, def: 45, fmt: function (v) { return Math.round(v) + "%"; } },
  // 名字必须直接说明它是"灯在主体前/后" —— 叫「灯头前后」时用户找不到怎么把灯挪到主体后面
  { key: "headZ", label: "灯在人物前/后", min: -100, max: 100, step: 5, def: 0, inLight: true, fmt: function (v) { return v === 0 ? "同层" : (v > 0 ? "前 " : "后 ") + Math.abs(Math.round(v)) + "%"; } },
  { key: "beamCone", label: "光锥角度", min: 5, max: 120, step: 5, def: 60, inLight: true, fmt: function (v) { return Math.round(v) + "°"; } },
  { key: "coneDeg", label: "光照多远", min: 0, max: 100, step: 5, def: 50, inLight: true, fmt: function (v) { return v === 0 ? "聚光" : v >= 100 ? "大面光" : Math.round(v) + "%"; } },
  { key: "hazeDepth", label: "空气雾", min: 0, max: 100, step: 5, def: 60, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "%"; } },
  { key: "beamCount", label: "光柱数", min: 1, max: 12, step: 1, def: 3, fmt: function (v) { return Math.round(v) + " 道"; } },
  { key: "tyndall", label: "丁达尔光柱", min: 0, max: 100, step: 5, def: 0, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "%"; } },
  { key: "shadow", label: "影子", min: 0, max: 100, step: 5, def: 0, fmt: function (v) { return v === 0 ? "关" : Math.round(v) + "%"; } },
  { key: "exposure", label: "曝光", min: -200, max: 200, step: 5, def: 0, bipolar: true, fmt: function (v) { return (v > 0 ? "+" : "") + (v / 100).toFixed(2) + " EV"; } }
];

/* ------------------------------------------------------------------ *
 * state
 * ------------------------------------------------------------------ */

var S = {
  params: {},
  sourceAz: DEFAULT_AZ,
  sourceEl: DEFAULT_EL,
  src: null,            // { w, h, comps, data } downscaled composite
  beforeURL: "",
  afterURL: "",
  lastRender: 0,
  docKey: "",
  busy: false,
  timer: 0,
  suppressUntil: 0,
  pending: 0,
  listening: false,
  built: false,
  showBefore: false,
  depth: null,       // { w, h, data } effective depth buffer (preview resolution)
  depthRaw: null,    // same, before the invert toggle
  depthLayerId: 0,
  depthInvert: false,
  depthScale: 1,     // depth relief calibration solved from the picture
  depthSolved: false,
  mat: null,         // cached auto material classification (small resolution)
  matKey: "",
  bigDoc: false,
  lastMs: 0,
  flipNormalY: false,
  comfyUrl: "http://127.0.0.1:8188",
  comfyExport: 2048,
  comfyWorkflow: null,
  subjectNormals: false,
  normalsRaw: null,
  subject: null,     // {w,h,data:Float32Array 0..1} from a Photoshop selection
  // 倍率模式已删除（3.47）：柔光是唯一算法
  softMode: true,
  canvasPreview: false, // render the result onto the canvas while adjusting
  previewLayerId: 0,
  canvasTimer: 0,
  watchTimer: 0,
  pendingApply: false,
  ref: null,         // lighting reference: luminance of another layer, preview res
  refLayerId: 0      // the layer it came from (hidden so it stays out of the shot)
};

var MAT_SMALL = 160; // classification resolution

var ctl = {}; // slider controllers by key
var dom = {};

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

function el(id) {
  return document.getElementById(id);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function errText(e) {
  if (!e) return "未知错误";
  var m = e.message || String(e);
  if (e.number) m += " (" + e.number + ")";
  return m;
}

function setStatus(text, kind) {
  if (!dom.status) return;
  dom.status.textContent = text;
  dom.status.className = "status" + (kind ? " " + kind : "");
}

/**
 * Pointer coordinates, from whichever field the host actually fills in.
 *
 * UXP's PointerEvent does not always carry the whole MouseEvent surface: real
 * events normally have clientX/clientY, but synthesized ones (and some UXP
 * builds) only have some of the fields. Reading them defensively keeps a drag
 * from turning the parameters into NaN.
 */
function pointerX(e) {
  if (!e) return null;
  if (typeof e.clientX === "number") return e.clientX;
  if (typeof e.pageX === "number") return e.pageX;
  if (typeof e.offsetX === "number") return e.offsetX;
  var n = e.nativeEvent;
  if (n && typeof n.clientX === "number") return n.clientX;
  return null;
}

function pointerY(e) {
  if (!e) return null;
  if (typeof e.clientY === "number") return e.clientY;
  if (typeof e.pageY === "number") return e.pageY;
  if (typeof e.offsetY === "number") return e.offsetY;
  var n = e.nativeEvent;
  if (n && typeof n.clientY === "number") return n.clientY;
  return null;
}

function measure(node) {
  try {
    var r = node.getBoundingClientRect();
    if (r && r.width > 12) return { left: r.left, width: r.width };
  } catch (e) {
    /* getBoundingClientRect may not exist */
  }
  return null;
}

function activeDoc() {
  try {
    var d = app.activeDocument;
    return d && d.id ? d : null;
  } catch (e) {
    return null;
  }
}

function docBits(d) {
  // PS <= 26 returns a number here; PS 27+ returns an enum string ("bitDepth8").
  try {
    var b = d.bitsPerChannel;
    if (typeof b === "number") return b;
    var m = /(\d+)/.exec(String(b));
    return m ? Number(m[1]) : 8;
  } catch (e) {
    return 8;
  }
}

/**
 * Raw bytes of a UXP ImageData.
 *
 * Photoshop 24–26 expose `.data` (a Uint8Array). PS 27+ removed it in favour of
 * the async `getData({ chunky: true })`, which resolves to the byte array.
 * Both paths are supported so one build runs on old and new hosts.
 */
async function imageBytes(idata) {
  if (!idata) throw new Error("没有拿到图像数据");
  if (idata.data) return idata.data;
  if (typeof idata.getData === "function") {
    var got = idata.getData({ chunky: true });
    if (got && typeof got.then === "function") got = await got;
    if (got && got.length) return got;
    got = idata.getData();
    if (got && typeof got.then === "function") got = await got;
    if (got && got.length) return got;
  }
  throw new Error("当前 Photoshop 的 Imaging API 不提供图像字节（需要 getData 或 data）");
}

function docSize(d) {
  var w = d.width;
  var h = d.height;
  if (w && typeof w === "object" && typeof w.value === "number") w = w.value;
  if (h && typeof h === "object" && typeof h.value === "number") h = h.value;
  return { w: Math.round(Number(w)), h: Math.round(Number(h)) };
}

function packRGB(src, comps) {
  if (comps === 3) return src;
  var n = (src.length / comps) | 0;
  var out = new Uint8Array(n * 3);
  for (var i = 0; i < n; i++) {
    out[i * 3] = src[i * comps];
    out[i * 3 + 1] = src[i * comps + 1];
    out[i * 3 + 2] = src[i * comps + 2];
  }
  return out;
}

/**
 * Angle (degrees) between the light the user is dialling in and the light the
 * image is assumed to have been lit with. Large angles need the ratio
 * (amb + N·L1) / (amb + N·L0) to swing wildly in the terminator, which shows up
 * as dark rings and swirls on real photographs.
 */
function lightAngleFromSource() {
  var toRad = Math.PI / 180;
  var a0 = S.sourceAz * toRad;
  var e0 = S.sourceEl * toRad;
  var a1 = S.params.az * toRad;
  var e1 = S.params.el * toRad;
  var d = Math.sin(e0) * Math.sin(e1) + Math.cos(e0) * Math.cos(e1) * Math.cos(a1 - a0);
  d = Math.max(-1, Math.min(1, d));
  return (Math.acos(d) * 180) / Math.PI;
}

function coreParams() {
  return {
    az: S.params.az,
    el: S.params.el,
    az0: S.sourceAz,
    el0: S.sourceEl,
    intensity: S.params.intensity / 100,
    // 强度响应：100% 保持原样，150~200% 提高约 1.3~1.6 倍（以前这段几乎是死的），
    // 300% 以上不过度加压，避免一拖就整幅过曝
    softGain: 0.6 * Math.pow(Math.max(0.05, S.params.intensity / 100), 1.15) *
      (1 + 0.55 * Math.min(1, Math.max(0, S.params.intensity / 100 - 1))),
    ambient: S.params.ambient / 100,
    structure: S.params.structure,
    relief: S.params.relief,
    // 材质感 was never forwarded — the slider moved but nothing read it
    material: S.params.material,
    subjectOnly: S.params.subjectOnly / 100,
    maskFeather: S.params.maskFeather / 100,
    specular: S.params.specular,
    rim: S.params.rim / 100,
    temp: S.params.temp,
    tint: S.params.tint,
    hue: S.params.hue,
    exposure: S.params.exposure / 100,
    tyndall: S.params.tyndall / 100,
    beamCount: S.params.beamCount,
    hazeMap: buildHazeMap(),
    hazeStrength: S.params.hazeDepth / 100,
    lightX: typeof S.lightX === "number" ? S.lightX : undefined,
    lightY: typeof S.lightY === "number" ? S.lightY : undefined,
    lightX0: typeof S.lightX0 === "number" ? S.lightX0 : undefined,
    lightY0: typeof S.lightY0 === "number" ? S.lightY0 : undefined,
    pointLight: true,
    // a wide "light source" by default; a narrow value turns it into a spotlight
    coneDeg: S.params.coneDeg,
    beamCone: S.params.beamCone,
    headZ: S.params.headZ / 100,
    // strict cone: the light must stay inside the yellow fan. A 0.35 spill used
    // to leak a third of the light outside it, which is not what the guide shows.
    spill: 0,
    // 0–300% maps to 0–1: the old (relief/100)*0.75 hit 1.0 at 133% and the top
    // of the slider did nothing
    softOpacity: Math.min(1, S.params.relief / 300),
    subjectMask: S.subject || null,
    maskFeather: S.params.maskFeather / 100,
    shadow: S.params.shadow / 100,
    // 深度图：提供"前后光强 / 空气雾 / 遮挡阴影"，不是拿来当法线用
    depthMap: S.depth ? { w: S.depth.w, h: S.depth.h, data: S.depth.data, invert: !!S.depthInvert } : null
  };
}

/* ------------------------------------------------------------------ *
 * sliders
 * ------------------------------------------------------------------ */

function buildSliders() {
  for (var i = 0; i < SLIDERS.length; i++) {
    var spec = SLIDERS[i];
    if (spec.hidden) continue;   // 保留字段，但不在面板上生成控件
    var fine = !!spec.inLight;
    // resolve the host lazily: boot() builds the sliders before setupUi() binds
    // the nodes, and a null host used to kill the whole loop silently
    var host = fine ? dom.lightFine || (dom.lightFine = el("light-fine")) : dom.sliders || (dom.sliders = el("sliders"));
    if (!host) continue;
    var row = document.createElement("div");
    row.className = "row";

    var lbl = document.createElement("span");
    lbl.className = "lbl";
    lbl.textContent = spec.label;

    var track = document.createElement("div");
    track.className = "track";
    track.setAttribute("tabindex", "0");

    var bar = document.createElement("div");
    bar.className = "track-bar";
    var fill = document.createElement("div");
    fill.className = "fill";
    var thumb = document.createElement("div");
    thumb.className = "thumb";
    track.appendChild(bar);
    track.appendChild(fill);
    track.appendChild(thumb);

    if (spec.bipolar) {
      var mid = document.createElement("div");
      mid.className = "mid";
      var mp = ((0 - spec.min) / (spec.max - spec.min)) * 100;
      mid.style.left = mp + "%";
      track.appendChild(mid);
    }

    var val = document.createElement("span");
    val.className = "val";

    // label | track | value, three real boxes: nothing can overlap the text
    row.appendChild(lbl);
    row.appendChild(track);
    row.appendChild(val);
    host.appendChild(row);

    var c = { spec: spec, track: track, fill: fill, thumb: thumb, val: val };
    ctl[spec.key] = c;
    attachSlider(c);
  }
}

function paintSlider(c) {
  if (!c || !c.track) return;   // hidden sliders have no control
  var spec = c.spec;
  var v = S.params[spec.key];
  var t = clamp((v - spec.min) / (spec.max - spec.min), 0, 1);
  var pct = t * 100;
  if (spec.bipolar) {
    var z = ((0 - spec.min) / (spec.max - spec.min)) * 100;
    var a = Math.min(pct, z);
    var b = Math.max(pct, z);
    c.fill.style.left = a + "%";
    c.fill.style.width = (b - a) + "%";
  } else {
    c.fill.style.left = "0%";
    c.fill.style.width = pct + "%";
  }
  c.thumb.style.left = pct + "%";
  c.val.textContent = spec.fmt(v);
}

function paintAllSliders() {
  for (var k in ctl) {
    if (Object.prototype.hasOwnProperty.call(ctl, k)) paintSlider(ctl[k]);
  }
}

function attachSlider(c) {
  var spec = c.spec;
  var active = false;
  var geom = null;
  var startX = 0;
  var startV = 0;

  function valueAt(x) {
    if (geom) {
      var t = clamp((x - geom.left) / geom.width, 0, 1);
      return spec.min + t * (spec.max - spec.min);
    }
    return startV + ((x - startX) / 150) * (spec.max - spec.min);
  }

  function setFrom(x) {
    var raw = valueAt(x);
    if (!isFinite(raw)) return;
    var v = Math.round(raw / spec.step) * spec.step;
    v = clamp(v, spec.min, spec.max);
    if (v === S.params[spec.key]) return;
    S.params[spec.key] = v;
    paintSlider(c);
    onParamChange(spec.key, false);
  }

  function onMove(e) {
    if (!active) return;
    var x = pointerX(e);
    if (x !== null) setFrom(x);
  }

  function onUp() {
    if (!active) return;
    active = false;
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    document.removeEventListener("pointercancel", onUp);
    onParamChange(spec.key, true);
  }

  c.track.addEventListener("pointerdown", function (e) {
    if (active) return;
    var x0 = pointerX(e);
    if (x0 === null) return;
    active = true;
    startX = x0;
    startV = S.params[spec.key];
    geom = measure(c.track);
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
    setFrom(x0);
    if (e.preventDefault) e.preventDefault();
  });

  c.track.addEventListener("keydown", function (e) {
    var d = 0;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") d = -spec.step;
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") d = spec.step;
    else return;
    S.params[spec.key] = clamp(S.params[spec.key] + d, spec.min, spec.max);
    paintSlider(c);
    onParamChange(spec.key, true);
    if (e.preventDefault) e.preventDefault();
  });
}

/* ------------------------------------------------------------------ *
 * light sphere widget
 * ------------------------------------------------------------------ */

var sphereGrad;
var knob;
var knobHalo;

/**
 * Turn a point on the preview into a light direction.
 *
 * The picture is treated like the face of the light ball: the centre means the
 * light comes straight at the subject, the edges mean it grazes past it. So the
 * intuitive gesture — "the light comes from over there in the photo" — works.
 */
/**
 * The rectangle the picture really occupies on screen. If the <img> is letterboxed
 * inside its CSS box (object-fit / max-width with a different aspect), using the
 * element rect puts the pin, the mask box and the click point all slightly off.
 */
function previewFrameRect() {
  var img = dom.preview;
  if (!img) return null;
  var r = img.getBoundingClientRect();
  if (!r || !r.width || !r.height) return null;
  var nw = img.naturalWidth || 0;
  var nh = img.naturalHeight || 0;
  if (!nw || !nh) return r;
  var boxA = r.width / r.height;
  var picA = nw / nh;
  if (Math.abs(boxA - picA) < 0.01) return r;
  var w;
  var h;
  if (picA > boxA) {
    w = r.width;
    h = r.width / picA;
  } else {
    h = r.height;
    w = r.height * picA;
  }
  return {
    left: r.left + (r.width - w) / 2,
    top: r.top + (r.height - h) / 2,
    width: w,
    height: h,
    right: r.left + (r.width - w) / 2 + w,
    bottom: r.top + (r.height - h) / 2 + h
  };
}

function lightFromImagePoint(clientX, clientY) {
  var img = dom.preview;
  if (!img) return null;
  var r = previewFrameRect();
  if (!r || !r.width || !r.height) return null;
  var nx = ((clientX - r.left) / r.width - 0.5) * 2;
  var ny = ((clientY - r.top) / r.height - 0.5) * 2;
  var d = Math.sqrt(nx * nx + ny * ny);
  if (d > 1) {
    nx /= d;
    ny /= d;
    d = 1;
  }
  var z = Math.sqrt(Math.max(0, 1 - d * d));
  var az = (Math.atan2(nx, -ny || 0) * 180) / Math.PI; // -0 would give 180°
  az = ((Math.round(az) % 360) + 360) % 360;
  var el = clamp(Math.round((Math.asin(z) * 180) / Math.PI), 1, 89);
  return { az: az, el: el, px: nx, py: ny, rawX: (clientX - r.left) / r.width, rawY: (clientY - r.top) / r.height };
}

/** Draw the light marker on the preview at the light's projected position. */
/**
 * Big-picture mode: hide the cards that are not the picture.
 *
 * Done in JS rather than CSS because UXP does not honour a grouped selector
 * with display:none reliably.
 */
function setZoom(on) {
  S.zoomed = !!on;
  document.body.className = S.zoomed ? "zoomed" : "";
  var hide = [".params-card", ".tools-card", ".light-card"];
  for (var i = 0; i < hide.length; i++) {
    var node = document.querySelector(hide[i]);
    if (node) node.style.display = S.zoomed ? "none" : "";
  }
  var acts = document.querySelectorAll(".footer .actions");
  for (var k = 0; k < acts.length; k++) acts[k].style.display = S.zoomed ? "none" : "flex";

  // Give the picture box an explicit height: UXP does not resolve "auto" +
  // flex growth for an <img> reliably, it collapses to zero.
  var wrap = document.querySelector(".preview-wrap");
  if (wrap) {
    if (S.zoomed) {
      var panel = document.body.clientHeight || 800;
      wrap.style.height = Math.max(240, panel - 150) + "px";
      wrap.style.maxHeight = "none";
    } else {
      wrap.style.height = "";
      wrap.style.maxHeight = "";
    }
  }

  if (dom.btnZoom) dom.btnZoom.textContent = S.zoomed ? "退出放大" : "放大";
  setTimeout(function () {
    paintLightPin();
  }, 80);
}

function paintLightPin() {
  var img = dom.preview;
  var wrap = dom.previewWrap;
  var pin = dom.lightPin;
  if (!img || !wrap || !pin) return;
  var ir = previewFrameRect() || img.getBoundingClientRect();
  var wr = wrap.getBoundingClientRect();
  if (!ir.width || !ir.height) {
    pin.style.display = "none";
    return;
  }
  var az = (S.sourceAz * Math.PI) / 180;
  var el = (S.sourceEl * Math.PI) / 180;
  var nx = Math.sin(az) * Math.cos(el);
  var ny = -Math.cos(az) * Math.cos(el);
  var lx = typeof S.lightX === "number" ? S.lightX : 0.5 + nx * 0.5;
  var ly = typeof S.lightY === "number" ? S.lightY : 0.5 + ny * 0.5;
  // the true lamp position (may be outside the frame) …
  var trueX = ir.left - wr.left + ir.width * lx;
  var trueY = ir.top - wr.top + ir.height * ly;
  // … the pin marker is clamped so it stays reachable …
  var x = Math.min(wr.width - 5, Math.max(5, trueX));
  var y = Math.min(wr.height - 5, Math.max(5, trueY));
  pin.style.display = "block";
  pin.style.left = Math.round(x) + "px";
  pin.style.top = Math.round(y) + "px";
  // an arrow showing where the head is aimed: without it, dragging 灯头朝向 felt
  // like nothing happened
  var arrow = document.getElementById("aim-arrow");
  var arrowHead = document.getElementById("aim-arrow-head");
  if (arrow && arrowHead) {
    var aAz = (Number(S.params.az) * Math.PI) / 180;
    var aEl = (Number(S.params.el) * Math.PI) / 180;
    var dirX = -Math.sin(aAz) * Math.cos(aEl);
    var dirY = Math.cos(aAz) * Math.cos(aEl);
    // fan length follows 灯头仰角: turning the head inward (el small = grazing
    // across the frame) draws a long cone; pointing it at the viewer (el large)
    // draws a short one. Keep a floor so it never vanishes.
    var elFrac = Math.min(1, Math.max(0, Number(S.params.el) / 90));
    var lenScale = 1.15 - 0.9 * elFrac;
    var len = Math.min(ir.width, ir.height) * 0.42 * lenScale;
    var ax0 = ir.left - wr.left + ir.width * lx;
    var ay0 = ir.top - wr.top + ir.height * ly;
    var ax1 = ax0 + dirX * len;
    var ay1 = ay0 + dirY * len;
    arrow.setAttribute("x1", ax0.toFixed(1));
    arrow.setAttribute("y1", ay0.toFixed(1));
    arrow.setAttribute("x2", ax1.toFixed(1));
    arrow.setAttribute("y2", ay1.toFixed(1));
    var ang = Math.atan2(ay1 - ay0, ax1 - ax0);
    var hx = ax1;
    var hy = ay1;
    var hs = 9;
    arrowHead.setAttribute("points",
      hx.toFixed(1) + "," + hy.toFixed(1) + " " +
      (hx - hs * Math.cos(ang - 0.45)).toFixed(1) + "," + (hy - hs * Math.sin(ang - 0.45)).toFixed(1) + " " +
      (hx - hs * Math.cos(ang + 0.45)).toFixed(1) + "," + (hy - hs * Math.sin(ang + 0.45)).toFixed(1));
  }
  // … but the cone must start where the *shafts* start, or the two disagree
  paintBeam(trueX, trueY, ir, wr);
}

/**
 * Draw the beam cone on the picture, exactly like the generative panel does:
 * the lamp stays where it was clicked, the cone shows where its head points.
 */
/** Where the aim ring is centred: the subject, or the middle of the frame. */
function aimRingGeom(ir, wr) {
  var cx = 0.5;
  var cy = 0.55;
  if (S.subject && S.subject.data) {
    var tot = 0;
    var sx = 0;
    var sy = 0;
    var stepX = Math.max(1, Math.floor(S.subject.w / 48));
    var stepY = Math.max(1, Math.floor(S.subject.h / 48));
    for (var yy = 0; yy < S.subject.h; yy += stepY) {
      for (var xx = 0; xx < S.subject.w; xx += stepX) {
        var v = S.subject.data[yy * S.subject.w + xx];
        if (v > 0.35) {
          tot += v;
          sx += (xx / S.subject.w) * v;
          sy += (yy / S.subject.h) * v;
        }
      }
    }
    if (tot > 0.5) {
      cx = sx / tot;
      cy = sy / tot;
    }
  }
  var r = 0.34 * Math.min(ir.width, ir.height);
  void wr;
  return { cxN: cx, cyN: cy, r: r };
}

function paintAimRing(ir, wr) {
  if (!dom.aimRing || !dom.aimDot) return;
  var g = aimRingGeom(ir, wr);
  var cx = ir.left - wr.left + g.cxN * ir.width;
  var cy = ir.top - wr.top + g.cyN * ir.height;
  dom.aimRing.setAttribute("cx", cx.toFixed(1));
  dom.aimRing.setAttribute("cy", cy.toFixed(1));
  dom.aimRing.setAttribute("r", g.r.toFixed(1));
  // The handle is a point on a sphere: the angle around the ring is 转角, the
  // *radius* is 俯仰 (centre = straight down, ring = flat). Dragging it in any
  // direction therefore moves the light in 3D, which is what it looks like.
  var a = ((S.params.az + 180) * Math.PI) / 180;
  var elRad = (Math.max(1, Math.min(89, S.params.el)) * Math.PI) / 180;
  var rr = g.r * Math.max(0.06, Math.cos(elRad));
  dom.aimDot.setAttribute("cx", (cx + Math.sin(a) * rr).toFixed(1));
  dom.aimDot.setAttribute("cy", (cy - Math.cos(a) * rr).toFixed(1));
}

function paintBeam(x, y, ir, wr) {
  if (!dom.beamShape) dom.beamShape = el("beam-shape");
  var shape = dom.beamShape;
  if (!shape) return;
  // The beam is drawn along the lamp HEAD's aim with the current 张角, so the
  // picture itself shows position + direction + spread (the sphere is gone).
  var aAz = (Number(S.params.az) * Math.PI) / 180;
  var aEl = (Number(S.params.el) * Math.PI) / 180;
  // L points *towards* the lamp; the beam travels along −L. Both the wedge and
  // the arrow must show the travel direction, or they contradict the shading.
  var trX = -Math.sin(aAz) * Math.cos(aEl);
  var trY = Math.cos(aAz) * Math.cos(aEl);
  var axis = Math.atan2(trY, trX);
  var coneA = clamp(S.params.beamCone, 5, 150);
  // 扇形长度也要跟着前后滑杆走：越贴画面（el 小）越长，正对镜头（el 大）越短
  var elFracBeam = Math.min(1, Math.max(0, Number(S.params.el) / 90));
  var beamLen = 0.85 * (1.15 - 0.9 * elFracBeam);
  var geo = RL.shaftTrapezoid({
    axis: axis,
    coneDeg: coneA,
    len: beamLen,
    near: 0.05 + (coneA / 150) * 0.06
  });
  var unit = Math.min(ir.width, ir.height);
  var lenPx = geo.len * Math.max(ir.width, ir.height);
  var nearPx = geo.near * unit;
  var farPx = geo.far * unit;
  var nx1 = -Math.sin(axis);
  var ny1 = Math.cos(axis);
  var p1 = [x + nx1 * nearPx, y + ny1 * nearPx];
  var p2 = [x - nx1 * nearPx, y - ny1 * nearPx];
  var p3 = [x + Math.cos(axis) * lenPx - nx1 * farPx, y + Math.sin(axis) * lenPx - ny1 * farPx];
  var p4 = [x + Math.cos(axis) * lenPx + nx1 * farPx, y + Math.sin(axis) * lenPx + ny1 * farPx];
  shape.setAttribute(
    "points",
    Math.round(p1[0]) + "," + Math.round(p1[1]) + " " +
      Math.round(p4[0]) + "," + Math.round(p4[1]) + " " +
      Math.round(p3[0]) + "," + Math.round(p3[1]) + " " +
      Math.round(p2[0]) + "," + Math.round(p2[1])
  );
  var sp = typeof S.params.coneDeg === "number" ? S.params.coneDeg : 50;
  shape.setAttribute("fill-opacity", (0.14 - sp * 0.0008).toFixed(2));
}

/**
 * Describe the current light as a prompt for a generative model.
 *
 * The analytic relight cannot invent what the photo does not contain (a
 * background that was never lit cannot be relit), so the panel can hand the
 * same instruction to a model instead. The prompt says what to change (light
 * only) and — more importantly — what must not change.
 */
function buildPrompt() {
  var az = Math.round(S.params.az);
  var el = Math.round(S.params.el);
  var dirs = ["from the top", "from the upper right", "from the right", "from the lower right",
              "from the bottom", "from the lower left", "from the left", "from the upper left"];
  var dir = dirs[Math.round(az / 45) % 8];
  var temp = Math.round(S.params.temp);
  var tone = temp < 4500 ? "warm tungsten" : temp > 6500 ? "cool daylight" : "neutral daylight";
  var strength = Math.round(S.params.intensity);
  var amb = Math.round(S.params.ambient);
  var mats = S.params.material > 0 ? materialSummary() : "";

  // Firefly / most image models follow English far better than Chinese, and a
  // prompt that describes the *result* works better than one that gives orders.
  var lines = [];
  lines.push(
    "Relight this photo: the same scene and the same person, lit by a single key light " + dir +
    ", elevation about " + el + " degrees, " + tone + " at about " + temp + "K, key intensity " +
    strength + " percent, soft fill light in the shadows, natural falloff across the face and body."
  );
  if (mats) {
    lines.push(
      "Keep the material response: skin with soft subsurface scattering, hair with highlights running along the strands, " +
      "fabric with a matte sheen instead of a hard hot spot."
    );
  }
  lines.push(
    "Keep everything else exactly as it is: same identity and expression, same pose, same clothing, same background and depth of field, " +
    "same grain and texture detail (hair strands, pores, fabric weave)."
  );
  lines.push("Do not add or remove objects. Do not change the framing, the crop or the colour of the subject. Lighting only.");
  return lines.join(" ");
}

/**
 * Hand the prompt to the user.
 *
 * UXP in this Photoshop build has no clipboard module, so the prompt is written
 * to a text file in the plugin's data folder and opened in the default editor —
 * from there it is one Cmd+A / Cmd+C away.
 */
async function copyPrompt() {
  var text = buildPrompt();

  // UXP cannot open .txt via shell.openPath (it rejects the extension) and has
  // no clipboard module, so the prompt is shown in the panel instead: one click
  // selects it, then Cmd+C copies it.
  var box = dom.promptBox;
  if (box) {
    box.value = text;
    box.style.display = "block";
    try {
      box.focus();
      if (box.setSelectionRange) box.setSelectionRange(0, text.length);
      else if (box.select) box.select();
    } catch (e) {
      /* selection is a convenience */
    }
    setStatus("提示词已生成并全选（" + text.length + " 字），按 ⌘C / Ctrl+C 复制", "ok");
  } else {
    setStatus("提示词已生成（" + text.length + " 字）", "ok");
  }

  // also keep a copy on disk for reference
  try {
    var d = await fsLocal.getDataFolder();
    var f = await d.createFile("relight-prompt.txt", { overwrite: true });
    await f.write(text);
  } catch (e2) {
    /* the on-screen copy is what matters */
  }
}

/** Keep the "fixed source light" line in sync with the state. */
function paintSourceLine() {
  if (!dom.roSrc) return;
  dom.roSrc.textContent =
    "原光固定为 " + Math.round(S.sourceAz) + "° / " + Math.round(S.sourceEl) + "° · 点图片可重新指定";
}

function paintDial() {
  // the dial widget is gone: aiming happens on the picture now. Only the
  // read-out line below it survives.
  if (!dom.roSrc) dom.roSrc = el("ro-src");
  if (!dom.dial) {
    if (dom.roSrc) {
      var azTxt = Math.round(S.params.az);
      dom.roSrc.textContent =
        "灯头朝 " + (azTxt + 180) % 360 + "°（光从 " + azTxt + "° 来）· 仰角 " +
        Math.round(S.params.el) + "° · " + Math.round(S.params.temp) + "K · " +
        Math.round(S.params.intensity) + "%";
    }
    return;
  }
  var az = S.params.az;
  var rad = (az * Math.PI) / 180;
  var elv = (clamp(S.params.el, 0, 90) * Math.PI) / 180;
  var dist = Math.cos(elv) * 47; // centre = straight down, ring = grazing
  var rx = 61 + Math.sin(rad) * dist;
  var ry = 61 - Math.cos(rad) * dist;
  if (dom.dialKnob) {
    dom.dialKnob.style.left = rx + "px";
    dom.dialKnob.style.top = ry + "px";
  }
  var s0 = ((S.sourceAz === null ? az : S.sourceAz));
  var r0 = (s0 * Math.PI) / 180;
  if (dom.dialSrc) {
    dom.dialSrc.style.left = 61 + Math.sin(r0) * 47 + "px";
    dom.dialSrc.style.top = 61 - Math.cos(r0) * 47 + "px";
  }
  if (dom.roSrc) {
    dom.roSrc.textContent =
      "光从 " + Math.round(az) + "° 来（仰角 " + Math.round(S.params.el) + "°）· 灯头朝 " +
      (Math.round(az) + 180) % 360 + "° · " + Math.round(S.params.temp) + "K · " +
      Math.round(S.params.intensity) + "%";
  }
}

function paintDirPad() {
  paintDial();
}

function paintSphere() {
  if (!dom.lightSvg) {
    paintDirPad();
    return;
  }

  // matches the linear pad mapping used while dragging
  var fx = (S.params.az % 360) / 360;
  var fy = 1 - clamp(S.params.el, 0, 90) / 90;
  if (sphereGrad) {
    sphereGrad.setAttribute("cx", (10 + fx * 80).toFixed(1) + "%");
    sphereGrad.setAttribute("cy", (10 + fy * 80).toFixed(1) + "%");
  }
  var px = 8 + fx * 120;
  var py = 8 + fy * 120;
  if (knob) {
    knob.setAttribute("cx", px.toFixed(1));
    knob.setAttribute("cy", py.toFixed(1));
  }
  if (knobHalo) {
    knobHalo.setAttribute("cx", px.toFixed(1));
    knobHalo.setAttribute("cy", py.toFixed(1));
  }
  // the fixed source direction and the turn between it and the new light
  var f0x = ((S.sourceAz % 360) + 360) % 360 / 360;
  var f0y = 1 - clamp(S.sourceEl, 0, 90) / 90;
  var s0x = 8 + f0x * 120;
  var s0y = 8 + f0y * 120;
  if (dom.srcDot) {
    dom.srcDot.setAttribute("cx", s0x.toFixed(1));
    dom.srcDot.setAttribute("cy", s0y.toFixed(1));
  }
  if (dom.turnArc && false) {
    var r = 46;
    var a0 = Math.atan2(s0y - 68, s0x - 68);
    var a1 = Math.atan2(py - 68, px - 68);
    var da = a1 - a0;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    if (Math.abs(da) > 0.05) {
      var ax = 68 + Math.cos(a0) * r;
      var ay = 68 + Math.sin(a0) * r;
      var bx = 68 + Math.cos(a0 + da) * r;
      var by = 68 + Math.sin(a0 + da) * r;
      dom.turnArc.setAttribute(
        "d",
        "M" + ax.toFixed(1) + " " + ay.toFixed(1) + " A" + r + " " + r + " 0 " + (Math.abs(da) > Math.PI ? 1 : 0) + " " + (da > 0 ? 1 : 0) + " " + bx.toFixed(1) + " " + by.toFixed(1)
      );
    } else {
      dom.turnArc.setAttribute("d", "");
    }
  }
  if (dom.roAz) dom.roAz.textContent = Math.round(S.params.az) + "°";
  if (dom.roEl) dom.roEl.textContent = Math.round(S.params.el) + "°";
  paintSourceLine();
  paintLightPin();
}

function attachSphere() {
  var node = dom.lightSvg;
  if (!node) return;
  var active = false;

  /**
   * Point the light at a spot on the ball.
   *
   * Absolute, not relative: the knob is drawn on a 46-unit radius inside the
   * 136-unit viewBox, so mapping the pointer onto that disc makes the ball
   * follow the cursor exactly instead of drifting away from it.
   */
  function setFromPoint(e) {
    var px = pointerX(e);
    var py = pointerY(e);
    if (px === null || py === null) return;
    var r = node.getBoundingClientRect();
    if (!r || !r.width) return;
    // Linear pad instead of a ball: x = azimuth (0..360, wraps), y = elevation
    // (bottom 0° → top 90°). The old sphere collapsed everything near the
    // centre into "straight up", which made the control feel unpredictable.
    var fx = clamp((px - r.left) / r.width, 0, 0.9999);
    var fy = clamp((py - r.top) / r.height, 0, 1);
    var az = Math.round(fx * 360) % 360;
    var el = clamp(Math.round((1 - fy) * 90), 1, 89);
    if (az !== S.params.az || el !== S.params.el) {
      S.params.az = az;
      S.params.el = el;
      paintSlider(ctl.az);
      paintSlider(ctl.el);
      paintSphere();
      onParamChange("az", false);
    }
  }

  function onMove(e) {
    if (active) setFromPoint(e);
  }

  function onUp() {
    if (!active) return;
    active = false;
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    document.removeEventListener("pointercancel", onUp);
    onParamChange("az", true);
  }

  node.addEventListener("pointerdown", function (e) {
    if (active) return;
    if (pointerX(e) === null || pointerY(e) === null) return;
    active = true;
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
    setFromPoint(e);
    if (e.preventDefault) e.preventDefault();
  });
}

/* ------------------------------------------------------------------ *
 * materials
 * ------------------------------------------------------------------ */

/** Classify the current picture once, at a small resolution, and cache it. */
function materialMaps() {
  if (!S.src) return null;
  var key = S.docKey + ":" + S.src.w + "x" + S.src.h;
  if (S.mat && S.matKey === key) return S.mat;
  var tw = MAT_SMALL;
  var th = Math.max(8, Math.round((S.src.h / S.src.w) * MAT_SMALL));
  var small = RL.downscaleRGB(S.src.data, S.src.w, S.src.h, S.src.comps, tw, th);
  S.mat = RL.classifyMaterials(small, tw, th, 3);
  S.matKey = key;
  return S.mat;
}

/** Material weights for a given light-map size and strength (0..1). */
function effectiveMaterials(w, h, strength) {
  var base = materialMaps();
  if (!base) return null;
  var weights = [];
  var k;
  for (k = 0; k < base.weights.length; k++) {
    var wgt = RL.resampleWeights(base.weights[k], base.w, base.h, w, h);
    for (var i = 0; i < wgt.length; i++) wgt[i] *= strength;
    weights.push(wgt);
  }
  // fade toward the neutral "other" material instead of just lowering contrast
  var other = weights[4];
  var rest = 1 - strength;
  for (var j = 0; j < other.length; j++) other[j] += rest;
  if (strength < 1) {
    for (var q = 0; q < 4; q++) {
      var arr = weights[q];
      for (var m = 0; m < arr.length; m++) arr[m] *= 1;
    }
  }
  return {
    names: base.names,
    weights: weights,
    tensor: strength > 0.15
      ? {
          theta: RL.resampleWeights(base.tensor.theta, base.w, base.h, w, h),
          coh: RL.resampleWeights(base.tensor.coh, base.w, base.h, w, h),
          w: w,
          h: h
        }
      : null
  };
}

function materialSummary() {
  var base = materialMaps();
  if (!base) return "";
  var parts = [];
  for (var k = 0; k < base.names.length - 1; k++) {
    if (base.stats[k] >= 4) parts.push(base.names[k] + " " + Math.round(base.stats[k]) + "%");
  }
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ *
 * depth
 * ------------------------------------------------------------------ */

function grayFromPixels(data, w, h, comps) {
  var out = new Uint8Array(w * h);
  for (var i = 0; i < w * h; i++) {
    var p = i * comps;
    out[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return out;
}

function resampleGray(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  var out = new Uint8Array(dw * dh);
  for (var y = 0; y < dh; y++) {
    var sy = Math.min(sh - 1, ((y + 0.5) * sh / dh) | 0);
    for (var x = 0; x < dw; x++) {
      var sx = Math.min(sw - 1, ((x + 0.5) * sw / dw) | 0);
      out[y * dw + x] = src[sy * sw + sx];
    }
  }
  return out;
}

/** Blur radius for the depth map, proportional to the map size. */
function depthSmooth(w, h) {
  var r = Math.round(0.02 * Math.min(w, h) * (S.params.structure / 100) * 2);
  return Math.max(1, Math.min(40, r));
}

function depthFieldAt(depth, w, h, strengthMul) {
  return RL.depthToNormals(depth, w, h, {
    smooth: depthSmooth(w, h),
    strength: S.depthScale * (strengthMul === undefined ? 1 : strengthMul)
  });
}

/** Solve the source light + the depth relief scale straight from the picture. */
/** How well a depth polarity explains the picture's own shading (-1..1). */
function depthFit(data, dw, dh, shadingGrid) {
  var probe = depthFieldAt(data, dw, dh, 1);
  var sol = RL.solveLightFromNormals(probe, shadingGrid);
  if (!sol) return { score: -2, sol: null };
  // the first pass only tells us how strong the relief has to be; score the
  // fit with that relief applied, otherwise flat depth reads as "no shape"
  var sc = sol.scale > 0.05 ? sol.scale : 1;
  probe = depthFieldAt(data, dw, dh, sc);
  sol.scale = sc;
  var prep = RL.prepare(
    { az: sol.az, el: sol.el, az0: 0, el0: 0, intensity: 1, ambient: 0, structure: 50, relief: 100, specular: 0 },
    dw,
    dh
  );
  var L = prep.L;
  var sx = probe.sx;
  var sy = probe.sy;
  var n = dw * dh;
  var sumA = 0;
  var sumB = 0;
  var cnt = 0;
  for (var i = 0; i < n; i++) {
    var inv = 1 / Math.sqrt(sx[i] * sx[i] + sy[i] * sy[i] + 1);
    var d = (sx[i] * L[0] + sy[i] * L[1] + L[2]) * inv;
    if (d < 0) d = 0;
    sumA += d;
    sumB += shadingGrid[i];
    cnt++;
  }
  var ma = sumA / cnt;
  var mb = sumB / cnt;
  var sa = 0;
  var sb = 0;
  var sab = 0;
  for (i = 0; i < n; i++) {
    var inv2 = 1 / Math.sqrt(sx[i] * sx[i] + sy[i] * sy[i] + 1);
    var dd = (sx[i] * L[0] + sy[i] * L[1] + L[2]) * inv2;
    if (dd < 0) dd = 0;
    var da = dd - ma;
    var db = shadingGrid[i] - mb;
    sa += da * da;
    sb += db * db;
    sab += da * db;
  }
  var score = sa > 1e-9 && sb > 1e-9 ? sab / Math.sqrt(sa * sb) : -2;
  return { score: score, sol: sol };
}

/** Solve the source light from an explicit normal map (no scale to solve). */
function calibrateFromNormals() {
  S.depthSolved = false;
  if (!S.normals || !S.src) return;
  var f = S.normals;
  var lum = RL.luminance(S.src.data, S.src.w, S.src.h, S.src.comps);
  var sh = RL.shadingFromLuminance(lum, S.src.w, S.src.h);
  if (sh.flat) return;
  var sGray = new Uint8Array(S.src.w * S.src.h);
  for (var i = 0; i < sGray.length; i++) sGray[i] = Math.max(0, Math.min(255, Math.round(sh.s[i] * 255)));
  var grid = resampleGray(sGray, S.src.w, S.src.h, f.w, f.h);
  var shadingGrid = new Float32Array(f.w * f.h);
  for (i = 0; i < shadingGrid.length; i++) shadingGrid[i] = grid[i] / 255;
  var sol = RL.solveLightFromNormals(f, shadingGrid);
  if (!sol) return;
  S.sourceAz = sol.az;
  S.sourceEl = sol.el;
  S.params.az = sol.az;
  S.params.el = sol.el;
  S.depthSolved = true;
  paintSlider(ctl.az);
  paintSlider(ctl.el);
  paintSphere();
}

function calibrateDepth() {
  S.depthSolved = false;
  S.depthScale = 1;
  if (!S.depth || !S.src) return;
  var dw = S.depth.w;
  var dh = S.depth.h;
  var lum = RL.luminance(S.src.data, S.src.w, S.src.h, S.src.comps);
  var sh = RL.shadingFromLuminance(lum, S.src.w, S.src.h);
  if (sh.flat) return;
  // shading must be on the depth grid
  var sGray = new Uint8Array(S.src.w * S.src.h);
  for (var i = 0; i < sGray.length; i++) sGray[i] = Math.max(0, Math.min(255, Math.round(sh.s[i] * 255)));
  var onDepthGrid = resampleGray(sGray, S.src.w, S.src.h, dw, dh);
  var shadingGrid = new Float32Array(dw * dh);
  for (i = 0; i < shadingGrid.length; i++) shadingGrid[i] = onDepthGrid[i] / 255;

  // Try both polarities and keep the one that explains the picture better:
  // "white = near" and "white = far" are both common outputs from the filter.
  var plain = depthFit(S.depthRaw, dw, dh, shadingGrid);
  var inv = new Uint8Array(S.depthRaw.length);
  for (i = 0; i < inv.length; i++) inv[i] = 255 - S.depthRaw[i];
  var flipped = depthFit(inv, dw, dh, shadingGrid);

  var useInvert = flipped.score > plain.score + 0.02;
  S.depthInvert = useInvert;
  S.depth = { w: dw, h: dh, data: useInvert ? inv : S.depthRaw };
  var best = useInvert ? flipped : plain;
  if (!best.sol) return;

  S.sourceAz = best.sol.az;
  S.sourceEl = best.sol.el;
  S.params.az = best.sol.az;
  S.params.el = best.sol.el;
  S.depthScale = best.sol.scale > 0.05 ? best.sol.scale : 1;
  S.depthSolved = true;
  S.depthFitScore = best.score;
  paintSlider(ctl.az);
  paintSlider(ctl.el);
  paintSphere();
}

function sleepMs(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}

var PENDING_NORMAL_FILE = "comfy-pending-normal.json";

/** 等法线时"已经提交的 prompt_id"落盘：重载/超时之后还能接着拿结果。 */
async function readPendingNormalPrompt() {
  try {
    var folder = await fsLocal.getDataFolder();
    var f = await folder.getEntry(PENDING_NORMAL_FILE);
    var j = JSON.parse(await f.read());
    return j && j.promptId ? j : null;
  } catch (e) { return null; }
}
async function writePendingNormalPrompt(id, backend) {
  try {
    var folder = await fsLocal.getDataFolder();
    var f = await folder.createFile(PENDING_NORMAL_FILE, { overwrite: true });
    await f.write(JSON.stringify({ promptId: id, backend: backend, docKey: S.docKey, at: Date.now() }));
  } catch (e) {}
}
async function clearPendingNormalPrompt() {
  try {
    var folder = await fsLocal.getDataFolder();
    var f = await folder.getEntry(PENDING_NORMAL_FILE);
    if (f) await f.remove();
  } catch (e) {}
}

async function computeNormalsWithComfy() {
  var d = activeDoc();
  if (!d) {
    setStatus("请先打开一个文档", "err");
    return;
  }
  if (S.comfyRunning) {
    setStatus("法线正在计算中，等这一轮结束（ComfyUI 里那串 relight_normals 就是它）", "err");
    return;
  }
  S.comfyRunning = true;
  var sourceId = d.id;
  var sourceName = d.name;
  S.suppressWatch = true;
  S.busy = true;
  var t0 = Date.now();
  try {
    setStatus("① 导出图片给 ComfyUI…");
    var size = docSize(d);
    // 1024 produced a visibly soft normal map once stretched back to a camera
    // file; 2048 keeps ridges and hair readable at a bearable inference cost
    var maxSide = S.comfyExport || COMFY_EXPORT_MAX;
    var sc = Math.min(1, maxSide / Math.max(size.w, size.h));
    var ew = Math.max(16, Math.round(size.w * sc));
    var eh = Math.max(16, Math.round(size.h * sc));
    var shot = await core.executeAsModal(
      async function () {
        var px = await imaging.getPixels({ documentID: d.id, targetSize: { width: ew, height: eh }, componentSize: 8, colorSpace: "RGB" });
        var idata = px.imageData;
        var bytes = await imageBytes(idata);
        return { w: idata.width, h: idata.height, comps: idata.components || 3, data: bytes };
      },
      { commandName: "Relight 导出" }
    );
    var rgb = new Uint8Array(shot.w * shot.h * 3);
    for (var i = 0; i < shot.w * shot.h; i++) {
      rgb[i * 3] = shot.data[i * shot.comps];
      rgb[i * 3 + 1] = shot.data[i * shot.comps + 1];
      rgb[i * 3 + 2] = shot.data[i * shot.comps + 2];
    }
    // sanity: a blank / uniform export produces a flat purple normal map and a
    // dozen useless queue entries — catch it here instead
    var mn = 255;
    var mx = 0;
    var sum = 0;
    var sum2 = 0;
    var cnt = shot.w * shot.h;
    for (var qi = 0; qi < cnt; qi++) {
      var v = (rgb[qi * 3] * 299 + rgb[qi * 3 + 1] * 587 + rgb[qi * 3 + 2] * 114) / 1000;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v;
      sum2 += v * v;
    }
    var mean = sum / cnt;
    var sd = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
    if (sd < 6) {
      S.comfyRunning = false;
      setStatus("导出的图几乎是纯色（均值 " + Math.round(mean) + "，标准差 " + sd.toFixed(1) +
        "）；请确认图层没被隐藏、文档里有画面后再算法线", "err");
      return;
    }
    var png = PNG.encode(shot.w, shot.h, rgb, false);

    // A workflow exported from ComfyUI (Workflow → Export (API)) wins over the
    // built-in templates: whatever model pack the user has installed, the panel
    // runs *their* graph. Put it in the plugin data folder as comfy-workflow.json
    var custom = null;
    try {
      var folderC = await fsLocal.getDataFolder();
      var entryC = await folderC.getEntry("comfy-workflow.json");
      var textC = await entryC.read();
      var parsed = JSON.parse(textC);
      custom = parsed && parsed.prompt ? parsed.prompt : parsed;
    } catch (eCustom) {
      custom = null;
    }
    S.comfyCustom = !!custom;

    setStatus("② 检查 ComfyUI 装了什么…");
    var oi = null;
    try {
      oi = await Comfy.objectInfo(S.comfyUrl);
    } catch (eOi) {
      throw new Error("连不上 " + S.comfyUrl + "（ComfyUI 没启动？）");
    }
    var backend = custom ? "custom" : Comfy.detectBackend(oi);
    S.comfyBackend = backend;
    if (!backend) {
      throw new Error(
        "没找到法线后端：可以把 ComfyUI 里的工作流「导出(API)」存成 comfy-workflow.json 放进插件数据目录"
      );
    }
    if (backend === "da3") {
      throw new Error("DA3 只能出深度图；法线请用 Marigold(预测=normals) 或 DSINE");
    }

    setStatus("③ 上传到 " + S.comfyUrl + " …");
    var name = await Comfy.uploadImage(S.comfyUrl, png, "relight_input.png");
    var wf = custom || S.comfyWorkflow || Comfy.buildWorkflow(backend, name, oi);
    var wfText = JSON.stringify(wf).replace(/__IMAGE__/g, name);
    wf = JSON.parse(wfText);
    if (!S.comfyWorkflow) {
      var loadKey = Object.keys(wf).find(function (k) {
        return wf[k].class_type === "LoadImage";
      });
      if (loadKey) wf[loadKey].inputs.image = name;
    }
    var backendLabel = backend === "marigold" ? "Marigold V2"
      : backend === "moge" ? "MoGe" : backend === "dsine" ? "DSINE" : backend;
    if (backend === "moge") {
      var mk = Object.keys(wf).find(function (k) {
        return wf[k].class_type === "LoadMoGeModel";
      });
      if (mk && !wf[mk].inputs.model_name) {
        throw new Error("MoGe 权重没下载：把 moge-2-vitl-normal.pt 放进 ComfyUI/models/geometry_estimation/");
      }
    }

    // 上次提交过、但没等到结果的法线任务（超时/重载）：先把它接回来，而不是重新排队
    var promptId = null;
    var image = null;
    var pending = null;
    try { pending = await readPendingNormalPrompt(); } catch (ePend) {}
    // 只有"同一张文档"的上次任务才能接回来 —— 换了图还去接旧结果，
    // 会把上一张图的法线装到新图上（用户："我用新图算法线，你咋读之前的图去了？"）
    if (pending && pending.promptId && pending.docKey !== S.docKey) {
      previewLog("pending normal prompt belongs to another document (" + pending.docKey +
        "), current is " + S.docKey + " — ignoring it");
      pending = null;
    }
    if (pending && pending.promptId) {
      try {
        previewLog("resuming pending normal prompt " + pending.promptId + " (doc " + pending.docKey + ")");
        var ph = await comfyJson("/history/" + pending.promptId);
        var pe = ph && ph[pending.promptId];
        if (pe && pe.status && pe.status.status_str === "error") {
          pending = null;
        } else if (pe) {
          var pimg = Comfy.firstImage(pe);
          if (pimg) {
            image = pimg;
            promptId = pending.promptId;
            setStatus("⑤ 上次提交的法线已经算完（" + promptId.slice(0, 8) + "），直接取结果…");
          }
        }
        if (!image && pending) {
          var qNow = await comfyJson("/queue");
          var inQueue2 = JSON.stringify(qNow || {}).indexOf(pending.promptId) >= 0;
          if (inQueue2) {
            promptId = pending.promptId;
            setStatus("⑤ 上次提交的法线还在算（" + promptId.slice(0, 8) + "），不超时，继续等…");
          }
        }
      } catch (ePend2) {}
    }
    if (!image && !promptId) {
      setStatus("④ 排队计算法线（" + backendLabel + "）…");
      promptId = await Comfy.queuePrompt(S.comfyUrl, wf);
      await writePendingNormalPrompt(promptId, backendLabel);
      setStatus("⑤ 等待 ComfyUI 出图（" + promptId.slice(0, 8) + "）…");
    }
    if (!image) {
      // **不设超时**：法线只是慢，等到出结果为止；等多久都行
      var _tickN = setInterval(function () {
        try {
          setStatus("⑤ 等待 ComfyUI 计算法线（" + promptId.slice(0, 8) + "）… " +
            Math.round((Date.now() - t0) / 1000) + " 秒（不超时）");
        } catch (eTickN) {}
      }, 5000);
      try {
        image = await Comfy.waitForPrompt(S.comfyUrl, promptId, undefined, { timeoutMs: 0, intervalMs: 1500 });
      } finally { clearInterval(_tickN); }
    }
    await clearPendingNormalPrompt();
    var outBytes = await Comfy.fetchImage(S.comfyUrl, image);
    if (!outBytes || outBytes.length < 200) throw new Error("取回的法线图是空的，检查工作流是否接到了 SaveImage");

    setStatus("⑥ 把法线图放回 Photoshop…");
    var folder = await fsLocal.getDataFolder();
    var file = await folder.createFile("comfy_normals.png", { overwrite: true });
    await file.write(outBytes);

    var layersBeforeImport = 0;
    try {
      layersBeforeImport = d.layers.length;
    } catch (eLB) {
      layersBeforeImport = 0;
    }

    // The PNG never touches the clipboard, a second document or a place
    // session: it is read through the Imaging API and written straight into a
    // fresh layer of the picture. Clipboard/duplicate/placeEvent all proved
    // unreliable here (unknown-command alerts, wedged modal scopes).
    await core.executeAsModal(
      async function () {
        var target = app.documents.find(function (x) {
          return x.id === d.id;
        }) || d;
        var tmp = null;
        var read = null;
        try {
          tmp = await app.open(file);
          var px = await imaging.getPixels({
            documentID: tmp.id,
            targetSize: { width: target.width, height: target.height },
            componentSize: 8,
            colorSpace: "RGB"
          });
          var idata = px.imageData;
          read = {
            w: idata.width,
            h: idata.height,
            comps: idata.components || 3,
            bytes: await imageBytes(idata)
          };
        } finally {
          try {
            if (tmp && tmp.closeWithoutSaving) tmp.closeWithoutSaving();
          } catch (eClose) {
            /* keep going */
          }
        }
        app.activeDocument = target;
        if (!read || !read.bytes || !read.bytes.length) throw new Error("法线图读取失败");

        await action.batchPlay(
          [{ _obj: "make", _target: [{ _ref: "layer" }], using: { _obj: "layer", name: "Relight 法线" }, _options: { dialogOptions: "dontDisplay" } }],
          {}
        );
        var lay = app.activeDocument.activeLayers && app.activeDocument.activeLayers[0];
        if (!lay) throw new Error("无法新建法线图层");
        var imgData = await imaging.createImageDataFromBuffer(read.bytes, {
          width: read.w,
          height: read.h,
          components: read.comps,
          componentSize: 8,
          colorSpace: "RGB",
          chunky: true
        });
        await imaging.putPixels({ documentID: target.id, layerID: lay.id, imageData: imgData, replace: true });
      },
      { commandName: "Relight 写入法线图层" }
    );

    var landed = false;
    try {
      landed = app.activeDocument.layers.length > layersBeforeImport;
    } catch (eLanded) {
      landed = false;
    }
    if (!landed) {
      // automated transfer failed on this Photoshop build: save the file, show
      // it in Finder, and adopt whatever layer the user drops in
      S.awaitingNormalLayer = true;
      S.normalFile = file.nativePath;
      try {
        var shell = require("uxp").shell;
        if (shell && shell.openPath) await shell.openPath(folder.nativePath);
      } catch (eShell) {
        /* finding the folder is a convenience */
      }
      setStatus(
        "法线图已保存：" + file.name + "（已打开所在文件夹）。把它拖进画面，插件会自动接住并当成法线",
        "ok"
      );
      return;
    }
    await loadDepthFromLayer();
    await sleepMs(200);
    // the PNG has done its job once the layer exists
    if (S.normals || S.depth) await cleanTempFiles({ keepNormal: false });
    var gotNormals = !!S.normals;
    var outInfo = S.src ? S.src.w + "×" + S.src.h : "";
    setStatus(
      (gotNormals ? "法线图" : "深度图") + "已自动生成并应用 · 用时 " +
        Math.round((Date.now() - t0) / 1000) + " 秒 · 后端 " + (S.comfyBackend || "?") +
        (gotNormals ? "" : "（工作流输出的是深度，照样能用）") +
        " · 法线 " + ew + "×" + eh + " → 光场按全分辨率 " + outInfo + " 应用",
      "ok"
    );
  } catch (e) {
    setStatus("ComfyUI 失败：" + errText(e) + "（确认 8188 已启动、工作流节点已安装）", "err");
  } finally {
    // hand control back to the picture, whatever happened above
    S.busy = false;
    S.comfyRunning = false;
    S.suppressWatch = false;
    try {
      var back = app.documents.find(function (x) {
        return x.id === sourceId;
      });
      if (back) app.activeDocument = back;
      S.docKey = "";
      await refreshSource(true);
    } catch (eBack) {
      /* ignore */
    }
  }
}

async function oneClickPortrait() {
  if (!S.src) {
    setStatus("先打开一张照片", "err");
    return;
  }
  var done = [];
  var noMask = false;
  if (!S.subject) {
    await useSelectionAsSubject();
    if (S.subject) {
      done.push("主体蒙版 " + Math.round((S.subject.coverage || 0) * 100) + "%");
    } else {
      // no selection and no layer mask: keep going without one, but say so —
      // the whole picture will be relit and there will be no cast shadow
      noMask = true;
      done.push("无主体蒙版（整幅打光）");
    }
  } else {
    done.push("主体蒙版（已有）");
  }

  // normals are only usable if the layer they came from still exists: deleting
  // that layer used to leave a stale field in memory and 一键打光 said "已有"
  var normalsLayerAlive = true;
  if (S.depthLayerId) {
    normalsLayerAlive = false;
    try {
      var dNow = activeDoc();
      var lNow = (dNow && dNow.layers) || [];
      for (var li2 = 0; li2 < lNow.length; li2++) {
        if (lNow[li2] && lNow[li2].id === S.depthLayerId) {
          normalsLayerAlive = true;
          break;
        }
      }
    } catch (eAlive) {
      normalsLayerAlive = true;
    }
  }
  var normalsUsable = !!(S.normals && !S.normals.flat && normalsLayerAlive);
  if (S.normals && !normalsLayerAlive) {
    traceMark("normals layer gone → recompute");
    S.normals = null;
    S.depthLayerId = 0;
  }
  if (!normalsUsable && !S.depth) {
    // 先看看文档里是不是已经有「Relight 法线」层（重载面板后内存里没了，
    // 但图层还在）。不做这一步的话，每点一次「一键打光」都会重新调 ComfyUI。
    S.normals = null;
    setStatus("② 没有法线，先看文档里有没有现成的法线层…");
    try {
      var adoptedAgain = await adoptDocumentAssets();
      if (adoptedAgain && (S.normals || S.depth)) {
        traceMark("oneClick: adopted existing normal layer instead of calling ComfyUI");
      }
    } catch (eAdopt2) {}
  }
  if (!S.normals && !S.depth) {
    setStatus("② 没有法线，正在调用 ComfyUI（可能要 1–3 分钟）…");
    await computeNormalsWithComfy();
    if (!S.normals && !S.depth) return; // the failure message is already shown
    done.push(S.normals ? "法线（ComfyUI）" : "深度（ComfyUI）");
  } else {
    done.push(S.normals ? "法线（已有）" : "深度（已有）");
  }

  if (S.normals && !S.subjectNormals) {
    toggleSubjectNormals();
    done.push("法线只算主体");
  }
  if (Math.round(S.params.shadow) === 0) {
    S.params.shadow = 55;
    if (ctl.shadow) paintSlider(ctl.shadow);
    done.push(noMask ? "投影已预设 55%（无蒙版时不生效）" : "投影 55%（随光位渐显）");
  }
  if (S.params.ambient > 45) {
    S.params.ambient = 35;
    if (ctl.ambient) paintSlider(ctl.ambient);
    done.push("环境光回到 35%");
  }
  // start from the picture as it is: the dial then moves away from the original
  S.sourceAz = S.params.az;
  S.sourceEl = S.params.el;
  paintSphere();
  renderPreview();
  setStatus("一键完成：" + done.join(" → ") + "。现在拖方向盘/改色温，直到满意再点「应用」", "ok");
}

function toggleSubjectNormals() {
  if (!S.normals) {
    setStatus("先载入或算一张法线图，再点这里", "err");
    return;
  }
  if (!S.subject) {
    setStatus("先用「选择 → 主体」和「用当前选区」拿到主体蒙版", "err");
    return;
  }
  S.subjectNormals = !S.subjectNormals;
  if (dom.btnSubNorm) dom.btnSubNorm.className = "btn small" + (S.subjectNormals ? " on" : "");
  applySubjectNormals();
  renderPreview();
  setStatus(
    S.subjectNormals
      ? "法线已裁剪到主体：背景保持原样，只有主体被重新打光"
      : "法线恢复为全图（背景也会被光影响）",
    "ok"
  );
}

/**
 * Place a normal field inside the document frame according to the layer bounds.
 * Without this, a normal map that is not exactly canvas-sized (or not at 0,0)
 * shades a region that does not correspond to the photo.
 */
function padFieldToFrame(field, bounds, docSz) {
  var outW = field.w;
  var outH = field.h;
  // keep the field's resolution; compute where its content sits in frame space
  var sx = new Float32Array(outW * outH);
  var sy = new Float32Array(outW * outH);
  var fw = Math.max(1, bounds.width);
  var fh = Math.max(1, bounds.height);
  for (var y = 0; y < outH; y++) {
    var ly = (y / outH) * docSz.h;
    var fy = (ly - bounds.top) / fh;
    for (var x = 0; x < outW; x++) {
      var lx = (x / outW) * docSz.w;
      var fx = (lx - bounds.left) / fw;
      var i = y * outW + x;
      // 法线层没铺满画布时，边界外**夹取最近的边缘值**（不是填 0）：
      // 填 0 会在图层边缘留下一条笔直的明暗接缝。
      var cx2 = Math.min(1, Math.max(0, fx));
      var cy2 = Math.min(1, Math.max(0, fy));
      var gx2 = Math.min(field.w - 1, Math.max(0, Math.round(cx2 * (field.w - 1))));
      var gy2 = Math.min(field.h - 1, Math.max(0, Math.round(cy2 * (field.h - 1))));
      var j = gy2 * field.w + gx2;
      sx[i] = field.sx[j];
      sy[i] = field.sy[j];
    }
  }
  return { sx: sx, sy: sy, w: outW, h: outH, flat: false, fromNormals: true };
}

/** 日志用：法线/深度图里"有内容"的那一块，占画幅多少（用来核对是否与照片对得上） */
function mapContentBox(field, docSz) {
  try {
    if (!field || !field.sx) return "none";
    var w = field.w, h = field.h;
    var minX = w, minY = h, maxX = -1, maxY = -1, n = 0;
    for (var y = 0; y < h; y += Math.max(1, Math.floor(h / 240))) {
      for (var x = 0; x < w; x += Math.max(1, Math.floor(w / 240))) {
        var i = y * w + x;
        if (Math.abs(field.sx[i]) > 0.02 || Math.abs(field.sy[i]) > 0.02) {
          n++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return "empty";
    return Math.round((minX / w) * 100) + "%.." + Math.round((maxX / w) * 100) + "% x " +
      Math.round((minY / h) * 100) + "%.." + Math.round((maxY / h) * 100) + "% (" + n + " samples)";
  } catch (e) {
    return "err";
  }
}

function applySubjectNormals() {
  if (!S.normals) return;
  if (!S.normalsRaw) {
    S.normalsRaw = { sx: S.normals.sx.slice(0), sy: S.normals.sy.slice(0), w: S.normals.w, h: S.normals.h };
  }
  var raw = S.normalsRaw;
  var m = S.subject;
  if (!S.subjectNormals || !m) {
    S.normals = { sx: raw.sx.slice(0), sy: raw.sy.slice(0), w: raw.w, h: raw.h, flat: false, fromNormals: true };
    return;
  }
  var w = raw.w;
  var h = raw.h;
  var sx = raw.sx.slice(0);
  var sy = raw.sy.slice(0);
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var gx = Math.min(m.w - 1, Math.max(0, Math.round((x / w) * (m.w - 1))));
      var gy = Math.min(m.h - 1, Math.max(0, Math.round((y / h) * (m.h - 1))));
      var v = m.data[gy * m.w + gx];
      if (v < 0.5) {
        var i = y * w + x;
        sx[i] = 0;
        sy[i] = 0;
      }
    }
  }
  S.normals = { sx: sx, sy: sy, w: w, h: h, flat: false, fromNormals: true };
}

function toggleNormalY() {
  S.flipNormalY = !S.flipNormalY;
  if (S.normals) {
    for (var i = 0; i < S.normals.sy.length; i++) S.normals.sy[i] = -S.normals.sy[i];
    renderPreview();
  }
  setStatus(
    "法线 Y 轴：" + (S.flipNormalY ? "已翻转（G 通道取反）" : "标准（+Y 向下）") +
      (S.normals ? "" : " · 下次载入法线时生效"),
    "ok"
  );
}

/**
 * Read the subject mask.
 *
 * `imaging.getSelection` returns an all-white buffer on this Photoshop build
 * (verified with four call shapes, and with a selection that ExtendScript
 * confirmed at 200,400..600,1200), and filling a temporary layer hit the same
 * wall. `imaging.getLayerMask`, however, returns the exact mask — so the panel
 * reads the *layer mask* the user already made from their selection.
 */
async function readSelectionMask() {
  var d = activeDoc();
  if (!d || !imaging.getLayerMask) return null;
  var MAX = 1024;
  var size = docSize(d);
  var sc = Math.min(1, MAX / Math.max(size.w, size.h));
  var tw = Math.max(16, Math.round(size.w * sc));
  var th = Math.max(16, Math.round(size.h * sc));
  var layer = d.activeLayers && d.activeLayers[0];
  if (!layer) return null;

  var got = await core.executeAsModal(
    async function () {
      try {
        var res = await imaging.getLayerMask({ documentID: d.id, layerID: layer.id, targetSize: { width: tw, height: th } });
        if (!res || !res.imageData) return null;
        var idata = res.imageData;
        var comps = idata.components || 1;
        var bytes = await imageBytes(idata);
        var w = idata.width;
        var h = idata.height;
        var n = w * h;
        var out = new Float32Array(n);
        var covered = 0;
        for (var i = 0; i < n; i++) {
          var v = bytes[i * comps] / 255;
          out[i] = v;
          if (v > 0.5) covered++;
        }
        return { w: w, h: h, data: out, coverage: covered / n, fromLayerMask: true };
      } catch (e) {
        return null;
      }
    },
    { commandName: "Relight 读取图层蒙版" }
  );
  return got;
}

/**
 * `imaging.getLayerMask` 返回的是**图层自己的蒙版**，尺寸跟着图层走。
 * 图层不在画布左上角、或比画布小（例如「图层 1」是 4882×5193 @ 2298,1143）时，
 * 直接把它拉满整幅，人物就会整体缩放+平移 —— 表现就是"边界差一点点"、
 * "光斑落在蒙版外"。这里按图层实际 bounds 把蒙版放回画幅坐标。
 */
function placeMaskInFrame(mask, bounds, doc) {
  if (!mask || !bounds || !doc) return mask;
  var bw = Math.abs(bounds.right - bounds.left);
  var bh = Math.abs(bounds.bottom - bounds.top);
  if (!bw || !bh) return mask;
  // `imaging.getLayerMask` 返回的蒙版**已经是画幅坐标**（尺寸≈文档），
  // 这种情况绝不能再按图层 bounds 变换一次 —— 那会把 33% 的蒙版压成 7%。
  if (Math.abs(bw - doc.w) <= Math.max(2, doc.w * 0.01) &&
      Math.abs(bh - doc.h) <= Math.max(2, doc.h * 0.01)) return mask;
  var maskLooksFrameSpace =
    Math.abs(mask.w - doc.w) <= Math.max(2, doc.w * 0.02) &&
    Math.abs(mask.h - doc.h) <= Math.max(2, doc.h * 0.02);
  if (maskLooksFrameSpace) {
    previewLog("mask already in frame space (" + mask.w + "x" + mask.h + "), no placement needed");
    return mask;
  }
  // 蒙版尺寸和图层 bounds 接近 → 它才是"图层自己的蒙版"，需要放回画幅
  var maskLooksLayerSpace =
    Math.abs(mask.w - bw) <= Math.max(2, bw * 0.05) &&
    Math.abs(mask.h - bh) <= Math.max(2, bh * 0.05);
  if (!maskLooksLayerSpace) {
    previewLog("mask " + mask.w + "x" + mask.h + " matches neither frame nor layer bounds " + bw + "x" + bh + " — using as-is");
    return mask;
  }
  var out = new Float32Array(doc.w * doc.h);
  for (var y = 0; y < doc.h; y++) {
    var ly = doc.h <= 1 ? 0 : y / (doc.h - 1);
    for (var x = 0; x < doc.w; x++) {
      var lx = doc.w <= 1 ? 0 : x / (doc.w - 1);
      var px = (lx * doc.w - bounds.left) / bw;
      var py = (ly * doc.h - bounds.top) / bh;
      if (px < 0 || px > 1 || py < 0 || py > 1) continue;   // 图层外 = 0
      var mx = Math.min(mask.w - 1, Math.max(0, Math.round(px * (mask.w - 1))));
      var my = Math.min(mask.h - 1, Math.max(0, Math.round(py * (mask.h - 1))));
      out[y * doc.w + x] = mask.data[my * mask.w + mx];
    }
  }
  var covered = 0;
  for (var i = 0; i < out.length; i++) if (out[i] > 0.5) covered++;
  previewLog("mask placed in frame: layer " + bw + "x" + bh + "@" + bounds.left + "," + bounds.top +
    " -> frame " + doc.w + "x" + doc.h + " coverage=" + (Math.round((covered / out.length) * 100)) + "%");
  return { w: doc.w, h: doc.h, data: out, coverage: covered / out.length, fromLayerMask: true };
}

async function useSelectionAsSubject() {
  try {
    var _d = activeDoc();
    var _l = _d && _d.activeLayers && _d.activeLayers[0];
    previewLog("mask: active layer='" + (_l ? _l.name : "none") + "' id=" + (_l ? _l.id : 0) +
      " hasMaskProp=" + (_l ? !!_l.mask : "n/a"));
    var mask = await readSelectionMask();
    previewLog("mask: read result=" + (mask ? mask.w + "x" + mask.h + " coverage=" +
      Math.round(mask.coverage * 100) + "%" : "null"));
    if (!mask) {
      setStatus("没读到主体蒙版。这个 PS 版本的「选区读取」接口有 bug，请：选择→主体，然后点图层面板底部的「添加图层蒙版」，再点这里", "err");
      return;
    }
    if (mask.coverage > 0.99) {
      setStatus("当前没有选区（整幅都被选中）；先自己套索/主体/快速选择，或给图层加个蒙版", "err");
      return;
    }
    if (mask.coverage < 0.01) {
      setStatus("蒙版是全黑的（没有可用区域）", "err");
      return;
    }
    try {
      var dNow = activeDoc();
      var lNow = dNow && dNow.activeLayers && dNow.activeLayers[0];
      var bNow = lNow && lNow.bounds;
      if (dNow && bNow) mask = placeMaskInFrame(mask, bNow, docSize(dNow));
    } catch (ePlace) {
      previewLog("placeMaskInFrame failed: " + errText(ePlace));
    }
    S.subject = mask;
    S.subjectDocKey = S.docKey;      // 这份蒙版属于哪张文档
    if (S.params.subjectOnly < 50) S.params.subjectOnly = 100;
    paintSlider(ctl.subjectOnly);
    if (S.subjectNormals) applySubjectNormals();
    updateSelInfo();
    schedulePreview(0);
    setStatus(
      (mask.fromLayerMask ? "已用图层蒙版" : "已用选区") +
        "作主体蒙版（覆盖 " + Math.round(mask.coverage * 100) + "% 画面），只在该区域打光",
      "ok"
    );
  } catch (e) {
    if (S.subject) {
      setStatus("读取选区失败：" + errText(e) + "；继续沿用上一次的主体蒙版（覆盖 " + Math.round((S.subject.coverage || 0) * 100) + "%）", "err");
    } else {
      setStatus("读取选区失败：" + errText(e), "err");
    }
  }
}

/** Ask Photoshop to select the subject, then use that selection. */
/**
 * Ask the user to run Photoshop's own subject selection.
 *
 * The scripted equivalent (`autoCutout`) proved unreliable — on a plain
 * single-layer document it can wedge Photoshop, so the panel does not call it.
 * The menu command is one click and exactly the same algorithm.
 */
function selectSubjectThenUse() {
  setStatus("按 选择 → 主体（快捷键可在菜单里看），选好后点「用当前选区」", "ok");
}

async function loadDepthFromLayer(targetLayer) {
  var d = activeDoc();
  if (!d) {
    setStatus("请先打开一个文档", "err");
    return;
  }
  if (!imaging) {
    setStatus("该版本 Photoshop 不支持 Imaging API", "err");
    return;
  }
  var layer = targetLayer || (d.activeLayers && d.activeLayers[0]);
  if (!layer) {
    setStatus("请先选中深度图所在的图层", "err");
    return;
  }
  try {
    if (d.layers.length < 2 || /^(背景|Background)$/i.test(layer.name || "")) {
      setStatus("选中的是背景层；请选中那张深度/法线图所在的图层", "err");
      return;
    }
  } catch (eGuard) {
    /* keep going if the layer list is unavailable */
  }
  // A depth map must cover the WHOLE frame: with a layer mask the masked area
  // reads back as black, which the plugin then treats as "infinitely far".
  try {
    if (layer.mask) {
      setStatus("这张图带图层蒙版：蒙版外会被读成最远，深度会错。请先删除蒙版再读", "err");
      return;
    }
  } catch (eMask) {
    /* layer.mask unavailable: keep going */
  }
  var size = docSize(d);
  var fit = normalFit(size.w, size.h);
  setStatus("正在读取深度图…");
  try {
    var res = await core.executeAsModal(
      async function () {
        var px = await imaging.getPixels({
          documentID: d.id,
          layerID: layer.id,
          targetSize: { width: fit.w, height: fit.h },
          componentSize: 8,
          colorSpace: "RGB"
        });
        return px;
      },
      { commandName: "Relight 读取深度图" }
    );
    var idata = res.imageData;
    var comps = idata.components || 3;
    var depthBytes = await imageBytes(idata);

    // one line of evidence for the trace: is this a normal map or a depth map?
    try {
      var probeN = 0, probeBlue = 0, probeLo = 255, probeHi = 0;
      var probeStep = Math.max(1, Math.floor((idata.width * idata.height) / 4000));
      for (var pi = 0; pi < idata.width * idata.height; pi += probeStep) {
        var pq = pi * comps;
        var pr = depthBytes[pq], pg = depthBytes[pq + 1], pb = depthBytes[pq + 2];
        probeN++;
        if (pb > pr + 20 && pb > pg + 20) probeBlue++;
        var pv = Math.round(0.299 * pr + 0.587 * pg + 0.114 * pb);
        if (pv < probeLo) probeLo = pv;
        if (pv > probeHi) probeHi = pv;
      }
      traceMark(
        "layer '" + (layer.name || "?") + "' " + idata.width + "x" + idata.height +
          " blue%=" + Math.round((100 * probeBlue) / Math.max(1, probeN)) +
          " gray=" + probeLo + "-" + probeHi +
          " → " + (RL.looksLikeNormals(depthBytes, idata.width, idata.height, comps) ? "normals" : "depth")
      );
    } catch (eProbe) {}

    var isNrm = RL.looksLikeNormals(depthBytes, idata.width, idata.height, comps);
    previewLog(
      "load map '" + (layer.name || "?") + "' " + idata.width + "x" + idata.height +
        " → " + (isNrm ? "normals" : "depth") +
        " blue%=" + Math.round((100 * probeBlue) / Math.max(1, probeN)) +
        " gray=" + probeLo + "-" + probeHi
    );
    if (isNrm) {
      // a real normal map: no derivative estimation, no polarity guessing
      var nf = RL.fieldFromNormals(depthBytes, idata.width, idata.height, comps);
      // 法线图在暗部常有斑点（Marigold 等模型），材质感一高就被放大成脏交界线；
      // 先做可分离中值去噪，脊线保留、斑点去掉（2731x4096 约 0.3 s，只在载入时做一次）
      try {
        nf = RL.denoiseNormals(nf);
      } catch (eDen) {
        previewLog("denoise failed: " + errText(eDen));
      }
      // A normal layer that sits at an offset (or covers only part of the canvas)
      // makes the shading land somewhere else than the photo — the "the mouth in
      // the light patch is not the mouth in the mask" artifact. Record its bounds
      // and pad the field so its content lines up with the document.
      try {
        var lb = layer.bounds;
        var docSz2 = docSize(d);
        previewLog("normal layer bounds " + JSON.stringify(lb) + " layer " +
          idata.width + "x" + idata.height + " doc " + docSz2.w + "x" + docSz2.h);
        if (lb && (Math.abs(lb.left) > 1 || Math.abs(lb.top) > 1 ||
            Math.abs(lb.width - docSz2.w) > 1 || Math.abs(lb.height - docSz2.h) > 1)) {
          nf = padFieldToFrame(nf, lb, docSz2);
          setStatus("法线图层不在画布左上角（" + lb.left + "," + lb.top + " " +
            lb.width + "×" + lb.height + "），已按实际位置对齐", "");
        }
      } catch (eBounds) {
        previewLog("bounds read failed: " + errText(eBounds));
      }
      if (S.flipNormalY) {
        for (var fi = 0; fi < nf.sy.length; fi++) nf.sy[fi] = -nf.sy[fi];
      }
      await hideLayer(layer);
      S.normals = nf;
      previewLog("normals content=" + mapContentBox(nf, docSize(d)) + " field=" + nf.w + "x" + nf.h +
        " frame=" + docSize(d).w + "x" + docSize(d).h);
      S.depth = null;
      S.depthLayerId = layer.id;
      S.depthRaw = null;
      S.depthRange = null;
      S.depthInvert = false;
      calibrateFromNormals();
      updateDepthInfo();
      renderPreview();
      setStatus(
        "法线图 " + nf.w + "×" + nf.h + " 已载入 · 原光向 " +
          Math.round(S.sourceAz) + "° / " + Math.round(S.sourceEl) + "°（图层已隐藏）",
        "ok"
      );
      return;
    }
    S.normals = null;
    var raw = grayFromPixels(depthBytes, idata.width, idata.height, comps);
    // A blank (or nearly flat) layer is not a depth map. Deriving normals from
    // it yields a flat field and a garbage light estimate — that is exactly how
    // a leftover white "Relight 法线" layer used to break 一键打光.
    var loB = 255;
    var hiB = 0;
    for (var qi = 0; qi < raw.length; qi++) {
      var qv = raw[qi];
      if (qv < loB) loB = qv;
      if (qv > hiB) hiB = qv;
    }
    if (hiB - loB < 6) {
      setStatus(
        "「" + (layer.name || "当前图层") + "」几乎是纯色（灰度 " + loB + "–" + hiB +
          "），不是深度/法线图。请点「算新法线」重新生成，或换一张图层。",
        "err"
      );
      return;
    }
    // A depth map is monochrome. A colour photo has saturation everywhere, so
    // it must never be accepted as depth — that is how an ordinary photo layer
    // used to be mistaken for "已算好法线".
    if (comps >= 3) {
      var sampleStep = Math.max(1, Math.floor((idata.width * idata.height) / 6000));
      var sampleN = 0, sampleGray = 0;
      for (var gq = 0; gq < idata.width * idata.height; gq += sampleStep) {
        var gb = gq * comps;
        var gr = depthBytes[gb], gg = depthBytes[gb + 1], gbl = depthBytes[gb + 2];
        sampleN++;
        if (Math.abs(gr - gg) <= 6 && Math.abs(gg - gbl) <= 6) sampleGray++;
      }
      var grayRatio = sampleGray / Math.max(1, sampleN);
      traceMark("depth check '" + (layer.name || "?") + "' grayRatio=" + grayRatio.toFixed(2));
      if (grayRatio < 0.85) {
        setStatus(
          "「" + (layer.name || "当前图层") + "」是彩色图层（灰阶像素仅 " +
            Math.round(grayRatio * 100) + "%），不是深度图。点「算新法线」重新生成。",
          "err"
        );
        return;
      }
    }
    // The neural filter usually writes the depth into a narrow slice of the
    // 0..255 range; without a stretch the normals come out almost flat.
    var hist = new Uint32Array(256);
    for (var hi = 0; hi < raw.length; hi++) hist[raw[hi]]++;
    var total = raw.length, acc = 0, lo0 = 0, hi0 = 255;
    for (var b0 = 0; b0 < 256; b0++) {
      acc += hist[b0];
      if (acc >= total * 0.01) { lo0 = b0; break; }
    }
    acc = 0;
    for (var b1 = 255; b1 >= 0; b1--) {
      acc += hist[b1];
      if (acc >= total * 0.01) { hi0 = b1; break; }
    }
    var span0 = hi0 - lo0;
    var stretched = raw;
    if (span0 > 4 && span0 < 250) {
      stretched = new Uint8Array(raw.length);
      var k0 = 255 / span0;
      for (var si = 0; si < raw.length; si++) {
        var v0 = (raw[si] - lo0) * k0;
        stretched[si] = v0 < 0 ? 0 : v0 > 255 ? 255 : (v0 | 0);
      }
    }
    S.depthRange = [lo0, hi0];
    S.depthRaw = stretched;
    await hideLayer(layer);
    S.depth = { w: idata.width, h: idata.height, data: S.depthRaw };
    S.depthLayerId = layer.id;
    S.depthInvert = false;
    calibrateDepth();
    updateDepthInfo();
    renderPreview();
    setStatus(
      "深度图 " + idata.width + "×" + idata.height +
        " · 灰阶 " + (S.depthRange ? S.depthRange[0] + "–" + S.depthRange[1] : "?") +
        " · 原光向 " + Math.round(S.sourceAz) + "° / " + Math.round(S.sourceEl) + "°（图层已隐藏）",
      "ok"
    );
  } catch (e) {
    setStatus("读取深度图失败：" + errText(e), "err");
  }
}

/**
 * Load a lighting reference from the selected layer.
 *
 * The reference is a second version of the same picture lit differently —
 * typically what a generative model returned. Only its low-frequency shading is
 * borrowed: the result is the original pixels times that light, so the texture
 * of the real photo is never repainted.
 */
async function loadRefFromLayer(which) {
  var d = activeDoc();
  if (!d) {
    setStatus("请先打开一个文档", "err");
    return;
  }
  if (!imaging) {
    setStatus("该版本 Photoshop 不支持 Imaging API", "err");
    return;
  }
  var layer = which || (d.activeLayers && d.activeLayers[0]);
  if (!layer) {
    setStatus("请先选中光照参考所在的图层", "err");
    return;
  }
  var size = docSize(d);
  var fit = previewFit(size.w, size.h);
  setStatus("正在读取光照参考…");
  try {
    var res = await core.executeAsModal(
      async function () {
        var px = await imaging.getPixels({
          documentID: d.id,
          layerID: layer.id,
          targetSize: { width: fit.w, height: fit.h },
          componentSize: 8,
          colorSpace: "RGB"
        });
        try {
          layer.visible = false; // keep the reference out of the photo below it
        } catch (e) {
          /* not fatal */
        }
        return px;
      },
      { commandName: "Relight 读取光照参考" }
    );
    var idata = res.imageData;
    var comps = idata.components || 3;
    var bytes = await imageBytes(idata);
    S.ref = { w: idata.width, h: idata.height, data: grayFromPixels(bytes, idata.width, idata.height, comps) };
    S.refLayerId = layer.id;
    updateRefInfo();
    await refreshSource(true);
    setStatus("光照参考 " + idata.width + "×" + idata.height + " 已载入（该图层已隐藏，纹理取自原图）", "ok");
  } catch (e) {
    setStatus("读取光照参考失败：" + errText(e), "err");
  }
}

function clearRef() {
  var layer = null;
  try {
    var d = activeDoc();
    if (d && S.refLayerId) {
      var ls = d.layers;
      for (var i = 0; i < ls.length; i++) if (ls[i].id === S.refLayerId) layer = ls[i];
    }
  } catch (e) {
    layer = null;
  }
  if (layer) {
    try {
      layer.visible = true;
    } catch (e2) {
      /* cosmetic */
    }
  }
  S.ref = null;
  S.refLayerId = 0;
  updateRefInfo();
  refreshSource(true);
}

function updateRefInfo() {
  if (!dom.refInfo) return;
  if (!S.ref) {
    dom.refInfo.textContent = "光照参考：未载入 · 把模型重打光的图放一层，选中它再点左边（只借它的光，纹理用原图）";
    dom.refInfo.className = "toolhint";
    return;
  }
  dom.refInfo.textContent =
    "光照参考：" + S.ref.w + "×" + S.ref.h + " 已载入 · 只取其光照，纹理仍来自原图";
  dom.refInfo.className = "toolhint loaded";
}

function toggleDepthInvert() {
  if (!S.depthRaw) return;
  S.depthInvert = !S.depthInvert;
  var src = S.depthRaw;
  var out = new Uint8Array(src.length);
  for (var i = 0; i < src.length; i++) out[i] = 255 - src[i];
  S.depth = { w: S.depth.w, h: S.depth.h, data: S.depthInvert ? out : src };
  updateDepthInfo();
  schedulePreview(0);
}

function clearDepth() {
  S.depth = null;
  S.depthRaw = null;
  S.depthLayerId = 0;
  S.depthInvert = false;
  S.depthSolved = false;
  S.depthScale = 1;
  // a loaded NORMAL map lives in S.normals: without clearing it the button
  // looked dead ("这张图明明还写着法线图 2731×4096")
  S.normals = null;
  S.normalsRaw = null;
  S.subjectNormals = false;
  S.depthFitScore = 0;
  updateDepthInfo();
  if (S.src) renderPreview();
}

function updateDepthInfo() {
  var n = dom.depthInfo;
  if (!n) return;
  var srcGone = false;
  if (S.normals && S.depthLayerId) {
    srcGone = true;
    try {
      var dl = (activeDoc() && activeDoc().layers) || [];
      for (var di = 0; di < dl.length; di++) {
        if (dl[di] && dl[di].id === S.depthLayerId) {
          srcGone = false;
          break;
        }
      }
    } catch (eG) {
      srcGone = false;
    }
  }
  if (S.normals && srcGone) {
    n.textContent = "法线来源图层已被删除（" + S.normals.w + "×" + S.normals.h + "）· 点「算新法线」重算";
    n.className = "toolhint";
    return;
  }
  if (S.normals) {
    n.textContent =
      "法线图 " + S.normals.w + "×" + S.normals.h +
      (S.depthSolved ? " · 原光向 " + Math.round(S.sourceAz) + "°/" + Math.round(S.sourceEl) + "°" : "") +
      " · 直接用它算明暗";
    n.className = "toolhint loaded";
    if (dom.btnDepthClear) dom.btnDepthClear.style.display = "block";
    if (dom.btnDepth) dom.btnDepth.textContent = "重新读取法线/深度";
    return;
  }
  if (!S.depth) {
    n.textContent = "深度：未载入 · 滤镜 → 神经滤镜 → 深度模糊，输出「深度图」后选中该层点上方按钮";
    n.className = "toolhint";
    if (dom.btnDepthClear) dom.btnDepthClear.style.display = "none";
    if (dom.btnDepth) dom.btnDepth.textContent = "用所选图层作为深度图";
    return;
  }
  n.textContent =
    "深度 " + S.depth.w + "×" + S.depth.h +
    (S.depthRange ? " · 灰阶 " + S.depthRange[0] + "–" + S.depthRange[1] : "") +
    " · 白=" + (S.depthInvert ? "远" : "近") +
    (S.depthSolved ? " · 原光向 " + Math.round(S.sourceAz) + "°/" + Math.round(S.sourceEl) + "° · 拟合 " + (S.depthFitScore || 0).toFixed(2) : "") +
    "（点此反相）";
  n.className = "toolhint loaded";
  if (dom.btnDepthClear) dom.btnDepthClear.style.display = "block";
  if (dom.btnDepth) dom.btnDepth.textContent = "重新读取所选图层";
}

function renderSoftPreview() {
  // greyscale lighting layer from the normals, soft-light composited
  var prep = RL.prepare(coreParams(), S.src.w, S.src.h);
  var field;
  if (S.normals) {
    // 法线就是法线（明暗细节）；深度图不走这里 —— 它的活是前后光强/雾/遮挡
    field = S.normals;
  } else if (S.depth) {
    field = depthFieldAt(S.depth.data, S.depth.w, S.depth.h, S.params.relief / 100);
  }
  else {
    var lum = RL.luminance(S.src.data, S.src.w, S.src.h, S.src.comps);
    field = RL.fieldFromLuminance(lum, S.src.w, S.src.h, prep);
  }
  // 3.62：回到柔光内核（受光面最自然的那套）+ 合成后单独叠一层高光
  // （暗衣服的褶皱反光），黑位由柔光本身保住。
  //
  // 拖动滑杆时用"降采样源"渲染（合成是主要开销：507x760 时 234 ms）：
  // 拖的时候用 60% 尺寸 → 约 1/3 时间；松手仍用完整尺寸出清晰图。
  var quick = !!S.quickPreview && S.srcSmall && S.srcSmall.w < S.src.w;
  if (quick) {
    var qs = S.srcSmall;
    var qprep = RL.prepare(coreParams(), qs.w, qs.h);
    var qfield = RL.fieldDownsample(field, qs.w);
    var qmap = RL.buildSoftLightMap(qfield, qprep);
    var smallOut = RL.applySoftLight(qs.data, qs.w, qs.h, qs.comps, qmap, qprep);
    // 上采样回完整尺寸再交给 <img>：图片尺寸保持不变，
    // 避免拖动时"新旧两张不同尺寸的图"交替（UXP 会出现竖向撕裂/接缝）。
    var full = new Uint8Array(S.src.w * S.src.h * S.src.comps);
    for (var uy = 0; uy < S.src.h; uy++) {
      var sy3 = Math.min(qs.h - 1, Math.floor((uy + 0.5) * qs.h / S.src.h));
      for (var ux = 0; ux < S.src.w; ux++) {
        var sx3 = Math.min(qs.w - 1, Math.floor((ux + 0.5) * qs.w / S.src.w));
        var qa2 = (sy3 * qs.w + sx3) * qs.comps;
        var qb2 = (uy * S.src.w + ux) * S.src.comps;
        for (var cc2 = 0; cc2 < S.src.comps; cc2++) full[qb2 + cc2] = smallOut[qa2 + cc2];
      }
    }
    return { data: full, w: S.src.w, h: S.src.h, comps: S.src.comps };
  }
  var map = RL.buildSoftLightMap(RL.fieldDownsample(field, S.src.w), prep);
  return {
    data: RL.applySoftLight(S.src.data, S.src.w, S.src.h, S.src.comps, map, prep),
    w: S.src.w, h: S.src.h, comps: S.src.comps
  };
}

function normalFit(w, h) {
  var s = Math.min(1, NORMALS_MAX / Math.max(w, h));
  return { w: Math.max(32, Math.round(w * s)), h: Math.max(32, Math.round(h * s)) };
}

function previewFit(w, h) {
  var big = (w * h) / 1e6 > BIG_DOC_MP;
  var maxW = big ? PREVIEW_SMALL_W : PREVIEW_MAX_W;
  var maxH = big ? PREVIEW_SMALL_H : PREVIEW_MAX_H;
  var s = Math.min(maxW / w, maxH / h, 1);
  return { w: Math.max(32, Math.round(w * s)), h: Math.max(32, Math.round(h * s)) };
}

function renderPreview() {
  if (!S.src) return;
  var t0 = Date.now();
  var res;
  try {
    // 只剩一条渲染路径（3.47 删掉倍率模式后，其余分支都是死代码）
    res = renderSoftPreview();
  } catch (e) {
    setStatus("预览失败：" + errText(e), "err");
    return;
  }
  var out = res.data;
  S.lastSig = bufferSignature(out);
  S.afterURL = PNG.dataURL(res.w, res.h, packRGB(out, res.comps), false);
  S.lastRender = Date.now();
  S.lastMs = S.lastRender - t0;
  S.lastFullMs = S.lastMs;
  dom.preview.src = S.afterURL;
  dom.preview.style.display = "block";
  dom.previewTag.style.display = "block";
  dom.previewEmpty.style.display = "none";
  var extra = S.bigDoc ? " · 大图模式" : "";
  if (S.subject) extra += " · 主体 " + Math.round((S.subject.coverage || 0) * 100) + "%";
  else if (S.params.subjectOnly > 0) extra += " · 无主体蒙版（全幅打光）";
  if (S.softMode) {
    extra += " · 柔光 · 不透明度 " + Math.round(Math.min(1, (S.params.relief / 100) * 0.75) * 100) + "%";
  } else if (S.params.material > 0) {
    var what = materialSummary();
    if (what) extra += " · " + what;
  }
  var dev = lightAngleFromSource();
  if (dev >= 60 && !S.softMode) {
    extra += " · 光位偏离原光向 " + Math.round(dev) + "°，暗部容易出黑圈/漩涡，可先「对齐原光向」";
  }
  paintLightPin();
  paintSourceLine();
  setStatus("预览 " + S.src.w + "×" + S.src.h + " · " + (S.lastRender - t0) + " ms" + extra);
}

/** Cheap order-sensitive fingerprint of a rendered buffer. */
function bufferSignature(buf) {
  var h = 0;
  var step = Math.max(1, Math.floor(buf.length / 4096));
  for (var i = 0; i < buf.length; i += step) {
    h = (h * 31 + buf[i]) % 1000000007;
  }
  return h;
}

/**
 * In-panel self test. Runs the *real* preview and canvas passes for every
 * slider and writes what actually changed. Triggered by a file in the plugin
 * data folder so it never runs during normal use:
 *
 *   <PluginData>/relight-selftest.json  →  { "run": true }
 *   <PluginData>/relight-selftest-result.json  ← results
 */
async function runSelfTestIfAsked() {
  try {
    var folder = await fsLocal.getDataFolder();
    var trigger = null;
    try {
      trigger = await folder.getEntry("relight-selftest.json");
    } catch (eNo) {
      return false;
    }
    var cfg = {};
    try {
      cfg = JSON.parse(await trigger.read());
    } catch (eParse) {}
    // take the trigger away *before* running: a failure halfway through must not
    // leave the panel re-running the sweep every few seconds (it froze the UI)
    try {
      await trigger.delete();
    } catch (eDel0) {}
    var rows = [];
    var keys = [];
    for (var i = 0; i < SLIDERS.length; i++) keys.push(SLIDERS[i].key);
    var saved = {};
    for (var k2 in S.params) if (Object.prototype.hasOwnProperty.call(S.params, k2)) saved[k2] = S.params[k2];
    var savedSoft = S.softMode;

    var mode = cfg.mode === "ratio" ? false : true;
    S.softMode = mode;
    var pass = cfg.pass || "preview";
    var restoreAll = function () {
      for (var kk in saved) {
        if (Object.prototype.hasOwnProperty.call(saved, kk)) S.params[kk] = saved[kk];
      }
      S.softMode = savedSoft;
      paintAllSliders();
    };

    setStatus("自检进行中…");
    try {
    for (var ki = 0; ki < keys.length; ki++) {
      var spec = SLIDERS[ki];
      var lo = spec.min;
      var hi = spec.max;
      if (lo === hi) continue;
      var mid = saved[spec.key];
      S.params[spec.key] = lo;
      var a = await selfTestRender(pass);
      S.params[spec.key] = hi;
      var b = await selfTestRender(pass);
      S.params[spec.key] = mid;
      rows.push({ key: spec.key, lo: lo, hi: hi, a: a, b: b, changed: a !== b });
    }
    } finally {
      restoreAll();
    }

    var result = { build: BUILD, mode: mode ? "soft" : "ratio", pass: pass, rows: rows };
    var outEntry = null;
    try {
      outEntry = await folder.getEntry("relight-selftest-result.json");
    } catch (eNo2) {
      outEntry = await folder.createFile("relight-selftest-result.json", { overwrite: true });
    }
    await outEntry.write(JSON.stringify(result, null, 1));
    try {
      await trigger.delete();
    } catch (eDel) {}
    renderPreview();
    setStatus("自检完成：" + (mode ? "柔光" : "倍率") + " / " + pass, "ok");
    return true;
  } catch (e) {
    setStatus("自检失败：" + errText(e), "err");
    return false;
  }
}

/** Render one pass for the self test and return a comparable number. */
async function selfTestRender(pass) {
  if (pass === "canvas") {
    S.lastRenderDelta = null;
    var d0 = activeDoc();
    if (!d0) return null;
    try {
      await core.executeAsModal(async function () {
        var layer = await ensurePreviewLayer(d0);
        await renderInto(d0, layer, "Relight 自检");
      }, { commandName: "Relight 自检" });
    } catch (e) {
      return null;
    }
    return typeof S.lastRenderDelta === "number" ? Math.round(S.lastRenderDelta * 1000) : null;
  }
  renderPreview();
  return typeof S.lastSig === "number" ? S.lastSig : null;
}

function schedulePreview(delay) {
  if (S.timer) clearTimeout(S.timer);
  S.timer = setTimeout(function () {
    S.timer = 0;
    renderPreview();
  }, delay || 0);
}

function onParamChange(key, commit) {
  if (key === "headZ") {
    var hz = Number(S.params.headZ) || 0;
    setStatus("景深 " + (hz > 0 ? "前 +" : hz < 0 ? "后 " : "") + Math.abs(Math.round(hz)) +
      "%（" + (hz > 0 ? "灯在主体前，正面光" : hz < 0 ? "灯在主体后，逆光/轮廓" : "与主体同层") + "）");
  }
  scheduleSaveState();
  if (key === "az" || key === "el") {
    paintSphere();
    // the yellow guide must follow the head immediately, otherwise it shows the
    // previous angle while the sliders show the new one
    paintLightPin();
  }
  // Always the same resolution — drag and release must look identical. Only the
  // *rate* is limited while dragging (90 ms), never the quality.
  S.fastDrag = false;
  // 拖动中（commit=false）用降采样预览；松手/显式刷新用完整尺寸
  S.quickPreview = !commit;
  var wait = 0;
  if (!commit) {
    var since = Date.now() - S.lastRender;
    // 预览更大后单帧更贵，拖动时限流放宽到 120 ms，松手仍然立即出图
    wait = since > 120 ? 0 : 120 - since;
  }
  schedulePreview(wait);
  // canvas preview is a full-resolution pass (60 Mpx here): only refresh it when
  // the user lets go of a slider, and wait long enough that they have really
  // stopped. Dragging updates the small preview only.
  if (commit) {
    scheduleCanvasPreview(900);
    // 松手：把预览从"拖动用的降采样"重画成完整尺寸
    schedulePreview(60);
  }
}

/* ------------------------------------------------------------------ *
 * photoshop io
 * ------------------------------------------------------------------ */

function readPixels(d, tw, th) {
  return core.executeAsModal(
    async function () {
      var base = {
        documentID: d.id,
        targetSize: { width: tw, height: th },
        componentSize: 8,
        colorSpace: "RGB"
      };
      try {
        return await imaging.getPixels(base);
      } catch (e) {
        var layer = d.activeLayers && d.activeLayers[0];
        if (!layer) throw e;
        base.layerID = layer.id;
        return await imaging.getPixels(base);
      }
    },
    { commandName: "Relight 读取像素" }
  );
}

function estimateSource() {
  if (!S.src || S.depth) return;
  var lum = RL.luminance(S.src.data, S.src.w, S.src.h, S.src.comps);
  var est = RL.estimateLight(lum, S.src.w, S.src.h, { az: S.sourceAz, el: S.sourceEl });
  S.sourceAz = est.az;
  S.sourceEl = est.el;
  S.params.az = est.az;
  S.params.el = est.el;
  paintSlider(ctl.az);
  paintSlider(ctl.el);
  paintSphere();
}

async function refreshSource(forceEstimate) {
  var d = activeDoc();
  if (!d) {
    emptyState();
    return;
  }
  if (!imaging) {
    emptyState();
    setStatus("该版本 Photoshop 不支持 Imaging API（需要 24.4 及以上）", "err");
    return;
  }
  var size = docSize(d);
  if (!size.w || !size.h) {
    emptyState();
    return;
  }
  if (docBits(d) !== 8) {
    emptyState();
    setStatus("当前文档是 " + docBits(d) + " 位/通道，请先「图像 → 模式 → 8 位/通道」", "err");
    return;
  }
  var key = d.id + ":" + size.w + "x" + size.h;
  var sameDoc = key === S.docKey;
  var hadDoc = !!S.docKey;
  S.bigDoc = (size.w * size.h) / 1e6 > BIG_DOC_MP;
  S.docKey = key;
  // 恢复出来的蒙版如果属于**另一张文档**，必须丢掉：
  // 拿竖图的蒙版去套横图，光的范围会错位（表现：脸上一道直边、背景被照亮）
  if (S.subject && S.subjectDocKey && S.subjectDocKey !== key) {
    previewLog("drop stale mask (from " + S.subjectDocKey + ", now " + key + ")");
    S.subject = null;
    S.subjectRaw = null;
    S.subjectDocKey = "";
    updateSelInfo();
  }
  // 蒙版的**长宽比**必须和文档一致：竖图蒙版套到横图上会把边界拉伸到脸中间。
  // 旧版本存下来的状态没有 docKey，只靠 docKey 判断会漏掉，所以这里再按比例兜一层。
  if (S.subject && S.subject.w > 1 && S.subject.h > 1) {
    var mAsp = S.subject.w / S.subject.h;
    var dAsp = size.w / size.h;
    if (Math.abs(mAsp - dAsp) / dAsp > 0.02) {
      previewLog("drop mask with wrong aspect (mask " + S.subject.w + "x" + S.subject.h +
        " vs doc " + size.w + "x" + size.h + ")");
      S.subject = null;
      S.subjectRaw = null;
      S.subjectDocKey = "";
      updateSelInfo();
    }
  }
  // 合成里如果有"只占一块"的可见图层，预览会带出它的边缘 —— 提醒一下
  try {
    var partial = partialVisibleLayers(d);
    if (partial.length) {
      previewLog("visible partial layers: " + partial.join(" | "));
      setStatus("注意：图层 " + partial[0] + " 不是整幅且可见，预览里会出现它的边缘（隐藏它即可）", "warn");
    }
  } catch (ePart) {}
  if (!sameDoc) {
    // 上一次会话留下的「Relight 预览」是临时图层：接上新文档时删掉
    try {
      var droppedStale = await removeStalePreviewLayers(d);
      if (droppedStale) setStatus("已清理上次留下的 " + droppedStale + " 个预览图层", "ok");
    } catch (eStale) {}
  }
  if (!sameDoc && hadDoc) {
    // switching documents: nothing computed for the previous picture may be
    // reused (that is why 一键打光 used to claim "法线已有" on a fresh photo)
    S.normals = null;
    S.normalsRaw = null;
    S.depth = null;
    S.depthRaw = null;
    S.depthLayerId = 0;
    S.depthInvert = false;
    S.depthRange = null;
    S.subjectNormals = false;
    S.subject = null;
    S.subjectRaw = null;
    S.depthFitScore = 0;
    S.fullSrc = null;
    S.fullDirty = true;
    traceMark("document changed → cleared normals/depth/mask");
  }
  var fit = previewFit(size.w, size.h);
  try {
    var res = await readPixels(d, fit.w, fit.h);
    var idata = res.imageData;
    var comps = idata.components || (idata.hasAlpha ? 4 : 3);
    var bytes = await imageBytes(idata);
    S.src = { w: idata.width, h: idata.height, comps: comps, data: bytes };
    // 拖动滑杆时用的 60% 降采样副本（合成是主要开销）
    try {
      var sw = Math.max(64, Math.round(idata.width * 0.6));
      var sh = Math.max(64, Math.round(idata.height * 0.6));
      var sm = new Uint8Array(sw * sh * comps);
      for (var sy2 = 0; sy2 < sh; sy2++) {
        var srcY = Math.min(idata.height - 1, Math.floor((sy2 + 0.5) * idata.height / sh));
        for (var sx2 = 0; sx2 < sw; sx2++) {
          var srcX = Math.min(idata.width - 1, Math.floor((sx2 + 0.5) * idata.width / sw));
          var qa = (srcY * idata.width + srcX) * comps;
          var qb = (sy2 * sw + sx2) * comps;
          for (var cc = 0; cc < comps; cc++) sm[qb + cc] = bytes[qa + cc];
        }
      }
      S.srcSmall = { w: sw, h: sh, comps: comps, data: sm };
    } catch (eSmall) {
      S.srcSmall = null;
    }
    // a blank read is the #1 reason "nothing changes": every preview/canvas render
    // would then be identical to the source. Say so instead of rendering silently.
    (function () {
      var n2 = Math.min(60000, idata.width * idata.height);
      var step2 = Math.max(1, Math.floor((idata.width * idata.height) / n2));
      var sum = 0, sum2 = 0, cnt = 0, mn = 255, mx = 0;
      for (var q3 = 0; q3 < idata.width * idata.height; q3 += step2) {
        var v3 = bytes[q3 * comps];
        sum += v3; sum2 += v3 * v3; cnt++;
        if (v3 < mn) mn = v3;
        if (v3 > mx) mx = v3;
      }
      var m3 = sum / cnt;
      var sd3 = Math.sqrt(Math.max(0, sum2 / cnt - m3 * m3));
      S.srcStats = { mean: m3, sd: sd3, mn: mn, mx: mx };
      previewLog("source read " + idata.width + "x" + idata.height + " mean=" + m3.toFixed(1) +
        " sd=" + sd3.toFixed(1) + " range=" + mn + "-" + mx);
      if (sd3 < 3) {
        setStatus("读到的画面几乎是纯色（均值 " + m3.toFixed(0) + "，标准差 " + sd3.toFixed(1) +
          "）：检查图层是否被隐藏、或活动图层是空的", "err");
      }
    })();
    S.mat = null;
    S.matKey = "";
    S.beforeURL = PNG.dataURL(S.src.w, S.src.h, packRGB(S.src.data, comps), false);
    if (!sameDoc || forceEstimate || S.sourceAz === null) estimateSource();

    var restored = false;
    try {
      restored = await restoreState();
    } catch (eR) {}
    if (restored) {
      setStatus("已恢复上次的进度");
      paintAllSliders();
      paintDirPad();
    }
    if (!S.lightX0 || typeof S.lightX0 !== "number") {
      S.lightX0 = typeof S.lightX === "number" ? S.lightX : 0.5;
    }
    if (typeof S.lightY0 !== "number") {
      S.lightY0 = typeof S.lightY === "number" ? S.lightY : 0.2;
    }
    if (!restored && (typeof S.lightX !== "number" || typeof S.lightY !== "number")) {
      // One fixed default, *inside* the frame above the subject. It used to be
      // projected onto the frame edge from the estimated source direction, which
      // parked the lamp at a grazing angle and made the relight almost invisible
      // (measured: 0.025 vs 0.104 mean light change). After this the dial never
      // moves the source again.
      S.lightX = 0.5;
      S.lightY = 0.2;
      // the lamp that lit the *original* photo is frozen here; the wheel may not
      // move it, only the head aim
      S.lightX0 = S.lightX;
      S.lightY0 = S.lightY;
    }
    else {
      paintSlider(ctl.az);
      paintSlider(ctl.el);
      paintSphere();
    }
    renderPreview();
    setDocInfo(d, size);
    setButtonsEnabled(true);
    try {
      var adopted = await adoptDocumentAssets();
      if (adopted) {
        renderPreview();
        setStatus(
          "已自动接上文档里的" +
            (S.normals ? "法线" : S.depth ? "深度" : "") +
            (S.subject ? " + 图层蒙版" : "") +
            "，可以直接打光了"
        );
      }
    } catch (eAdopt) {}
    autoAdoptSelection(d);
    if (looksLikeNormalDocument(d)) {
      setStatus("当前文档看起来是一张法线图（蓝紫为主），不是照片 —— 请切回你的照片再打光", "err");
    }
  } catch (e) {
    setStatus("读取图像失败：" + errText(e), "err");
    setButtonsEnabled(false);
  }
}

/** If the user already has a selection, use it as the subject without asking. */
async function autoAdoptSelection(d) {
  if (S.subject || S.autoSelBusy) return;
  if (!d || !imaging.getSelection) return;
  S.autoSelBusy = true;
  try {
    var mask = await readSelectionMask();
    if (mask && mask.coverage > 0.02 && mask.coverage < 0.95) {
      S.subject = mask;
      S.subjectDocKey = S.docKey;
      if (S.params.subjectOnly < 50) S.params.subjectOnly = 100;
      if (ctl.subjectOnly) paintSlider(ctl.subjectOnly);
      if (S.subjectNormals) applySubjectNormals();
      updateSelInfo();
      setStatus(
        "检测到已有选区，已自动作为主体蒙版（覆盖 " + Math.round(mask.coverage * 100) + "% 画面）",
        "ok"
      );
      schedulePreview(0);
    }
  } catch (eAuto) {
    /* no selection is the normal case */
  }
  S.autoSelBusy = false;
}

/** Keep the hint under the buttons honest about the mask in use. */
function updateSelInfo() {
  if (!dom.selInfo) return;
  if (S.subject) {
    dom.selInfo.textContent =
      "主体蒙版：" + Math.round((S.subject.coverage || 0) * 100) + "% 画面" +
      "（图层蒙版）" +
      " · 换蒙版后再点一次「用图层蒙版」";
    dom.selInfo.className = "toolhint loaded";
  } else {
    dom.selInfo.textContent = "主体蒙版：未使用 · 先「选择 → 主体」，再点「用当前选区」";
    dom.selInfo.className = "toolhint";
  }
}

/**
 * Remove the temporary files the panel writes.
 *
 * The normal-map PNG is only a carrier between ComfyUI and Photoshop; once the
 * layer exists it is dead weight. Debug reports left over from troubleshooting
 * go too, but user-facing files (the prompt text) are kept.
 */
async function cleanTempFiles(opts) {
  var keepNormal = !!(opts && opts.keepNormal);
  try {
    var folder = await fsLocal.getDataFolder();
    var entries = await folder.getEntries();
    var removed = 0;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (!e || e.isFolder) continue;
      var n = e.name || "";
      // user data must survive every cleanup pass
      if (/^(relight-prompt\.txt|relight-state\.json|subject-mask\.bin)$/i.test(n)) continue;
      var isNormal = /^comfy_normals.*\.png$/i.test(n);
      var isUpload = /^relight_input.*\.png$/i.test(n);
      var isReport = /^(align|selbug|comfyfail|apply|native|fill|maskapi|lm|dup|dup2|click|oneclick|range|hide|nodlg|sharp|boot|alive|api|inten|arc|sel|ui|en|soft|prompt2|comfy|comfy2|comfy3|doc|imp|pin|nrm|nrm2|depth|depth2|layers|get|mask2|save|shading|mat|cleanup|arc|auto|big|psd|report|src|zoom|fuse|clip|sel2|sel3|nodlg|alive2)\d*\.json$/i.test(n);
      var isDebugPng = /^(before|big|psd_|sel_|photo_real|mask|panel_|relief_truth|_test_big|_panel_preview|depth_relight|demo_|material|photo|relight|subject|trace)/i.test(n) && /\.(png|raw|txt)$/i.test(n);
      var isDebugJson = /^(probe|prompt|promptdbg|shell|canvas|custom|drag|full|gen|layout|pb)\d*\.json$/i.test(n);
      if (isNormal && keepNormal) continue;
      if (isNormal || isUpload || isReport || isDebugPng || isDebugJson) {
        try {
          await e.delete();
          removed++;
        } catch (eDel) {
          /* locked or already gone */
        }
      }
    }
    return removed;
  } catch (e) {
    return 0;
  }
}

/**
 * Where is the scene "far away"? 1 = distant, 0 = near.
 *
 * With a depth map this is exact (our depth convention is white = near). With
 * only a subject mask the background stands in for distance. Either way the
 * light shafts get thicker in the distance and thinner up close, which is how
 * volumetric light actually behaves.
 */
function buildHazeMap() {
  try {
    if (S.depth && S.depth.data) {
      var src = S.depth.data;
      var dw = S.depth.w;
      var dh = S.depth.h;
      var tw = Math.min(256, dw);
      var th = Math.max(8, Math.round((dh / dw) * tw));
      var out = new Float32Array(tw * th);
      for (var y = 0; y < th; y++) {
        var sy = Math.min(dh - 1, Math.floor(((y + 0.5) * dh) / th));
        for (var x = 0; x < tw; x++) {
          var sx = Math.min(dw - 1, Math.floor(((x + 0.5) * dw) / tw));
          out[y * tw + x] = 1 - src[sy * dw + sx] / 255;
        }
      }
      return { w: tw, h: th, data: out };
    }
    if (S.subject) {
      var mw = S.subject.w;
      var mh = S.subject.h;
      var o2 = new Float32Array(mw * mh);
      for (var i = 0; i < o2.length; i++) o2[i] = 1 - S.subject.data[i];
      return { w: mw, h: mh, data: o2 };
    }
  } catch (e) {
    /* fall through */
  }
  return null;
}

/**
 * Remember where the user was, so reloading the panel does not throw the work
 * away (params, light position, subject mask).
 */
async function saveState() {
  try {
    var folder = await fsLocal.getDataFolder();
    var st = {
      v: BUILD,
      docKey: S.docKey,
      params: S.params,
      softMode: S.softMode,
      sourceAz: S.sourceAz,
      sourceEl: S.sourceEl,
      lightX: S.lightX,
      lightY: S.lightY,
      lightX0: S.lightX0,
      lightY0: S.lightY0,
      comfyExport: S.comfyExport,
      subjectNormals: S.subjectNormals
      // 蒙版**不持久化**：它永远是文档的一部分（图层蒙版），重载后重读即可。
      // 以前把它写进 subject-mask.bin，结果是"上一张竖图的蒙版"被恢复到横图上，
      // 拉伸后边界切在人脸、背景被照亮 —— 一类本可避免的事故。
    };
    var f = await folder.createFile("relight-state.json", { overwrite: true });
    await f.write(JSON.stringify(st));
    // 老版本留下的缓存文件也一并删掉，避免它再被任何旧逻辑读到
    try {
      var oldMask = await folder.getEntry("subject-mask.bin");
      if (oldMask) await oldMask.remove();
    } catch (eNoMaskFile) {}
  } catch (e) {
    /* remembering is a convenience, never fatal */
  }
}

var SAVE_TIMER = 0;
/**
 * fieldDownsample is pure and deterministic, and the canvas preview hits the same
 * size over and over — cache the last two results so a drag does not re-downsample
 * 4096×2731 normals on every frame.
 */
var DOWNSAMPLE_CACHE = [];
function downsampleCached(field, size) {
  if (!field) return field;
  for (var i = 0; i < DOWNSAMPLE_CACHE.length; i++) {
    var c = DOWNSAMPLE_CACHE[i];
    if (c.field === field && c.size === size && c.out.w === size && c.out.h === Math.max(16, Math.round(size * field.h / field.w))) {
      return c.out;
    }
  }
  var out = RL.fieldDownsample(field, size);
  DOWNSAMPLE_CACHE.unshift({ field: field, size: size, out: out });
  if (DOWNSAMPLE_CACHE.length > 2) DOWNSAMPLE_CACHE.pop();
  return out;
}

function scheduleSaveState() {
  if (SAVE_TIMER) clearTimeout(SAVE_TIMER);
  SAVE_TIMER = setTimeout(function () {
    SAVE_TIMER = 0;
    saveState();
  }, 1200);
}

/** Restore the remembered state for this document. */
async function restoreState() {
  try {
    var folder = await fsLocal.getDataFolder();
    var entry = null;
    try {
      entry = await folder.getEntry("relight-state.json");
    } catch (eNo) {
      return false;
    }
    var text = await entry.read();
    var st = JSON.parse(text);
    if (!st || st.docKey !== S.docKey) return false;
    if (st.params) {
      for (var k in st.params) {
        if (Object.prototype.hasOwnProperty.call(st.params, k) && Object.prototype.hasOwnProperty.call(S.params, k)) {
          S.params[k] = st.params[k];
        }
      }
    }
    if (typeof st.softMode === "boolean") S.softMode = st.softMode;
    if (typeof st.sourceAz === "number") S.sourceAz = st.sourceAz;
    if (typeof st.sourceEl === "number") S.sourceEl = st.sourceEl;
    if (typeof st.lightX === "number") S.lightX = st.lightX;
    if (typeof st.lightY === "number") S.lightY = st.lightY;
    if (typeof st.lightX0 === "number") S.lightX0 = st.lightX0;
    if (typeof st.lightY0 === "number") S.lightY0 = st.lightY0;
    if (typeof st.comfyExport === "number") S.comfyExport = st.comfyExport;
    if (typeof st.subjectNormals === "boolean") S.subjectNormals = st.subjectNormals;

    // 蒙版不再从磁盘恢复：它是文档里的图层蒙版，重载后由 adopt 重新读取。
    // 保留这段的唯一作用是把旧缓存删干净。
    try {
      var mfOld = await folder.getEntry("subject-mask.bin");
      if (mfOld) {
        await mfOld.remove();
        previewLog("removed legacy subject-mask.bin (masks are read from the layer mask now)");
      }
    } catch (eOldMask) {}

    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 列出"可见但不是整幅"的图层。预览读的是**合成**，所以这类图层（比如只覆盖一块的
 * 拷贝层）会连同它的边缘一起出现在预览里，看起来像"渲染出了接缝"。
 */
function partialVisibleLayers(d) {
  var out = [];
  try {
    var sz = docSize(d);
    var ls = d.layers || [];
    for (var i = 0; i < ls.length; i++) {
      var L = ls[i];
      if (!L || !L.visible) continue;
      var nm = String(L.name || "");
      if (/^Relight 预览$/.test(nm)) continue;   // 我们自己的预览层
      var b = L.bounds;
      if (!b) continue;
      var bw = Math.abs(b.right - b.left);
      var bh = Math.abs(b.bottom - b.top);
      if (bw < sz.w - 2 || bh < sz.h - 2) {
        out.push(nm + " " + bw + "x" + bh);
      }
    }
  } catch (e) {}
  return out;
}

/**
 * Adopt whatever the document already carries, so a reload does not make the
 * user redo the normal pass or re-pick the mask.
 */
/**
 * 图层有没有蒙版 —— 不能只看 `layer.mask`：
 * 在 PS 2027 上，某些图层的蒙版不会出现在那个属性里（用户实测「图层 1」带蒙版却读不到），
 * 于是面板以为"没有蒙版"。这里直接问 batchPlay 要 layerMask。
 */
async function layerHasMask(d, layer) {
  if (!layer) return false;
  if (layer.mask) return true;          // 属性可用就用，最省事
  // 不向 PS 发 "get layerMask"：图层没有蒙版时它会弹「命令"获取"当前不可用」的模态窗，
  // 把整个界面卡住。改成直接试读蒙版像素（imaging.getLayerMask），读不到就是没有。
  if (!imaging.getLayerMask) return false;
  try {
    var res = await imaging.getLayerMask({
      documentID: d.id,
      layerID: layer.id,
      targetSize: { width: 32, height: 32 },
      componentSize: 8,
      colorSpace: "RGB"
    });
    if (!res || !res.imageData) return false;
    try {
      if (res.imageData.dispose) res.imageData.dispose();
    } catch (eD) {}
    return true;
  } catch (e) {
    return false;
  }
}

async function adoptDocumentAssets(force) {
  if (force) {
    S.maskProbeDocKey = "";
    S.subject = null;
    S.normals = null;
    S.depth = null;
    S.depthFitScore = 0;
    updateSelInfo();
  }
  var d = activeDoc();
  if (!d) return false;
  var didSomething = false;

  // 1) subject mask from a layer mask, if the panel has none yet.
  //    Several layers can carry masks (gradient fills, adjustment layers…), so
  //    pick the one whose mask actually looks like a subject: a plausible area,
  //    not a full-frame gradient.
  // 只探测一次：否则每次轮询刷新都会重跑"逐个试选图层"，
  // 用户的图层选中会被不断抢走（表现：点别的图层时画面/选中乱动）。
  if (!S.subject && S.maskProbeDocKey !== S.docKey) {
    S.maskProbeDocKey = S.docKey;
    try {
      // 按 AGENTS 6.3b 的定案：**逐个图层设为选中 → 试读蒙版**，
      // 找到第一个有蒙版的就用它，读完把用户原来的选中状态恢复。
      // （3.69.3 之所以失败是 executeAsModal 的参数写法错了，不是这个思路错；
      //  3.70.3 我误判成"思路错"，退回只看当前选中图层，导致 mask=none。）
      var ls0 = d.layers || [];
      var savedSel = null;
      try { savedSel = d.activeLayers && d.activeLayers[0]; } catch (eSel0) {}
      var found = null;
      for (var mi = 0; mi < ls0.length; mi++) {
        var cand = ls0[mi];
        if (!cand) continue;
        if (/^Relight 预览$/.test(String(cand.name || ""))) continue;
        if (/^背景$|^Background$/i.test(String(cand.name || ""))) continue;
        var probe = cand;                       // 先捕获，再进模态闭包
        try {
          await core.executeAsModal(
            async function () { d.activeLayers = [probe]; },
            { commandName: "Relight 试选图层" }
          );
        } catch (eAct) {
          continue;
        }
        // 探测也用**实测可用的那条路**：直接调用 readSelectionMask()（全尺寸读 1024 长边），
        // 而不是 32×32 的 layerHasMask —— 后者对「图层 1」恒返回失败。
        var probed = null;
        try { probed = await readSelectionMask(); } catch (eProbe) { probed = null; }
        previewLog("probe layer '" + (cand.name || "?") + "' -> " +
          (probed ? probed.w + "x" + probed.h + " cov=" + Math.round(probed.coverage * 100) + "%" : "null"));
        if (probed && probed.coverage >= 0.02 && probed.coverage <= 0.7) { found = cand; break; }
      }
      if (found) {
        var target2 = found;
        try {
          await core.executeAsModal(
            async function () { d.activeLayers = [target2]; },
            { commandName: "Relight 选中蒙版层" }
          );
        } catch (eSel2) {}
        await useSelectionAsSubject();
        if (S.subject) didSomething = true;
      }
      // 不要恢复"原来的选中"：它还回去的那一层往往是「Relight 法线」，
      // 于是随后手动/自动读蒙版读的是法线层 → mask=none → 光斑 + 边缘。
      // 保持"带蒙版的图层"处于选中状态，手动「读蒙版」才读得到。
      previewLog("adopt: mask found=" + (found ? found.name : "none"));
    } catch (eMask) {}
  }

  // 2) normals: a layer named like a normal map (or anything that looks like one)
  if (!S.normals && !S.depth) {
    var target = null;
    try {
      var all = d.layers || [];
      var mapName = /法线|normal|nrm|深度|depth|disp|disparity|高度|height/i;
      // 优先用"当前选中的那一层"：你刚放进来一张深度图时，选中的就是它，
      // 不该被列表里更靠前的旧法线图抢走
      try {
        var act = d.activeLayers && d.activeLayers[0];
        if (act && mapName.test(String(act.name || ""))) target = act;
      } catch (eAct) {}
      if (!target) {
        for (var j = 0; j < all.length; j++) {
          var nm = String((all[j] && all[j].name) || "");
          if (mapName.test(nm)) {
            target = all[j];
            break;
          }
        }
      }
      if (!target && all.length > 1) {
        // fall back to the top non-background layer: it is usually the added map
        for (var k = all.length - 1; k >= 0; k--) {
          var cand = all[k];
          if (cand && !/^(背景|Background)$/i.test(cand.name || "")) {
            target = cand;
            break;
          }
        }
      }
    } catch (eList) {}
    previewLog("adopt: layers=" + ((d.layers || []).length) + " target=" + (target ? target.name : "none"));
    if (target) {
      try {
        await loadDepthFromLayer(target);
      } catch (eLoad) {
        previewLog("adopt: loadDepthFromLayer failed: " + errText(eLoad));
      }
      if (S.normals || S.depth) didSomething = true;
      previewLog("adopt: result normals=" + (S.normals ? S.normals.w + "x" + S.normals.h : "0") +
        " depth=" + (S.depth ? S.depth.w + "x" + S.depth.h : "0") +
        " content=" + mapContentBox(S.normals || S.depth, size) +
        " frame=" + size.w + "x" + size.h);
    }
  } else {
    previewLog("adopt: skipped (normals/depth already loaded)");
  }
  return didSomething;
}

/**
 * ComfyUI writes every SaveImage result into its output folder, so retries pile
 * up as dead normal maps. Locate that folder so the panel can clean up.
 */
var COMFY_OUTPUT_DIRS = [
  "ComfyUI-Shared/output",
  "ComfyUI-Installs/ComfyUI/ComfyUI/output",
  "ComfyUI/output"
];

async function findComfyOutput() {
  var fsMod = require("uxp").storage.localFileSystem;
  var home = null;
  try {
    home = await fsMod.getFolder();
  } catch (eHome) {
    home = null;
  }
  var roots = ["~"];
  if (home) roots = [home.nativePath || "~"];
  for (var r = 0; r < roots.length; r++) {
    for (var i = 0; i < COMFY_OUTPUT_DIRS.length; i++) {
      var pathGuess = roots[r] + "/" + COMFY_OUTPUT_DIRS[i];
      try {
        var folder = await fsMod.getEntryWithUrl("file:" + pathGuess);
        if (folder && folder.isFolder) return { folder: folder, path: pathGuess };
      } catch (eTry) {
        /* try the next candidate */
      }
    }
  }
  return null;
}

/** Delete generated normal maps, keeping the newest `keep` files. */
async function cleanComfyNormals(keep) {
  var found = await findComfyOutput();
  if (!found) {
    setStatus("没找到 ComfyUI 的输出目录（试过 ~/ComfyUI-Shared/output 等）", "err");
    return;
  }
  setStatus("正在清理 " + found.path + " 里的旧法线图…");
  var entries;
  try {
    entries = await found.folder.getEntries();
  } catch (eList) {
    setStatus("无法读取输出目录：" + errText(eList), "err");
    return;
  }
  var keepN = typeof keep === "number" ? keep : 1;
  var victims = [];
  for (var i = 0; i < entries.length; i++) {
    var en = entries[i];
    if (!en || en.isFolder) continue;
    if (!/^relight_normals.*\.png$/i.test(en.name || "")) continue;
    victims.push(en);
  }
  victims.sort(function (a, b) {
    return String(a.name).localeCompare(String(b.name));
  });
  var removed = 0;
  for (var k = 0; k < victims.length - keepN; k++) {
    try {
      await victims[k].delete();
      removed++;
    } catch (eDel) {
      /* locked */
    }
  }
  setStatus(
    removed
      ? "已清理 " + removed + " 张旧法线图（保留最新 " + keepN + " 张）"
      : "输出目录里没有可清理的旧法线图（共 " + victims.length + " 张）"
  );
}

/** Hide a layer for real: UXP drops `visible = false` unless a modal is open. */
async function hideLayer(layer) {
  if (!layer) return false;
  try {
    if (layer.visible === false) return true;
  } catch (eV) {
    /* fall through */
  }
  try {
    await core.executeAsModal(
      async function () {
        layer.visible = false;
      },
      { commandName: "Relight 隐藏图层" }
    );
    return true;
  } catch (eHide) {
    return false;
  }
}

/** Hide every auxiliary layer the plugin creates (normal map, preview). */
async function hideAuxLayers() {
  var d = activeDoc();
  if (!d) return;
  var hidden = 0;
  try {
    var ls = d.layers;
    for (var i = 0; i < ls.length; i++) {
      var nm = ls[i].name || "";
      if (/^Relight 法线$|^comfy_normals$|^Relight 预览$/.test(nm)) {
        if (await hideLayer(ls[i])) hidden++;
      }
    }
  } catch (e) {
    /* ignore */
  }
  setStatus(hidden ? "已隐藏 " + hidden + " 个辅助图层（法线/预览）" : "没有需要隐藏的辅助图层", "ok");
}

function looksLikeNormalDocument(d) {
  // a normal map is dominated by blue with a mid-grey red/green spread; a photo
  // essentially never looks like that at the document level
  try {
    if (!S.src || !S.src.data) return false;
    var n = Math.min(4000, S.src.w * S.src.h);
    var step = Math.max(1, Math.floor((S.src.w * S.src.h) / n));
    var bluish = 0;
    var total = 0;
    for (var i = 0; i < S.src.w * S.src.h; i += step) {
      var q = i * S.src.comps;
      var r = S.src.data[q];
      var g = S.src.data[q + 1];
      var b = S.src.data[q + 2];
      total++;
      if (b > r + 20 && b > g + 20) bluish++;
    }
    // 法线图的特征不只是"偏蓝"，还有：红/绿在中间值附近（不是 0），蓝很亮。
    // 夜景照片同样"偏蓝"，但红绿往往很低 —— 以前就会把照片误判成法线图。
    var rgMid = 0;
    for (var k = 0; k < S.src.w * S.src.h; k += step) {
      var q2 = k * S.src.comps;
      var r2 = S.src.data[q2];
      var g2 = S.src.data[q2 + 1];
      if (r2 > 40 && g2 > 40 && r2 < 220 && g2 < 220) rgMid++;
    }
    var rgRatio = total > 0 ? rgMid / total : 0;
    return total > 0 && bluish / total > 0.6 && rgRatio > 0.5;
  } catch (e) {
    return false;
  }
}

var BUILD = "3.72.3";

function setDocInfo(d, size) {
  if (!dom.docInfo) return;
  var mode = "";
  try {
    var m = String(d.mode || "");
    if (/RGB/i.test(m)) mode = "RGB";
    else if (/gray/i.test(m)) mode = "灰度";
    else if (/CMYK/i.test(m)) mode = "CMYK";
    else if (/lab/i.test(m)) mode = "Lab";
    else if (/index/i.test(m)) mode = "索引";
  } catch (e) {
    mode = "";
  }
  var parts = [size.w + "×" + size.h];
  if (mode) parts.push(mode);
  parts.push(docBits(d) + " 位");
  if ((size.w * size.h) / 1e6 > BIG_DOC_MP) parts.push("大图");
  parts.push("v" + BUILD);
  dom.docInfo.textContent = parts.join(" · ");
}

function emptyState() {
  S.src = null;
  S.docKey = "";
  dom.preview.style.display = "none";
  dom.previewTag.style.display = "none";
  dom.previewEmpty.style.display = "flex";
  dom.docInfo.textContent = "未打开文档 · v" + BUILD;
  clearDepth();
  setButtonsEnabled(false);
  setStatus("就绪");
}

function setButtonsEnabled(on) {
  [dom.btnAdopt, dom.btnApply, dom.btnSave, dom.btnReset, dom.btnEstimate, dom.btnAlign, dom.btnDepth, dom.btnCanvas, dom.btnPrompt, dom.btnFuse, dom.btnUseSel, dom.btnComfy, dom.btnFlipY, dom.btnSubNorm, dom.btnNormSize, dom.btnOneClick, dom.btnHideAux, dom.btnReload].forEach(function (b) {
    if (b) b.disabled = !on || S.busy;
  });
}

/* ------------------------------------------------------------------ *
 * apply / save
 * ------------------------------------------------------------------ */

/**
 * Persistent diagnostics. The panel's status line is invisible to anyone but the
 * user, so the render path also appends facts to a small log file we can read
 * afterwards (that is how "canvas preview shows nothing" gets explained).
 */
var PREVIEW_LOG_MAX = 64 * 1024;
/**
 * Short diagnostic for the status line: where the lamp is, which way the light
 * travels, and how much the subject changed — so "方向和结果对不上" can be read
 * off a screenshot instead of guessed.
 */
function lightDiag() {
  try {
    var lx = typeof S.lightX === "number" ? S.lightX : 0.5;
    var ly = typeof S.lightY === "number" ? S.lightY : 0.2;
    var dx = 0.5 - lx;
    var dy = 0.55 - ly;
    var len = Math.sqrt(dx * dx + dy * dy) || 1;
    var dir = (dx / len) > 0 ? "→" : "←";
    var dirY = (dy / len) > 0 ? "↓" : "↑";
    var hz = Number(S.params.headZ) || 0;
    var d = typeof S.lastRenderDelta === "number" ? S.lastRenderDelta : -1;
    return " · 灯(" + Math.round(lx * 100) + "%," + Math.round(ly * 100) + "%·" +
      (hz < 0 ? "后" : hz > 0 ? "前" : "同层") + ") 主光" + dir + dirY +
      " · 主体平均变化 " + (d >= 0 ? d.toFixed(1) : "?");
  } catch (e) {
    return "";
  }
}

// 日志写入串行化：两个 previewLog 同时读-改-写同一个文件会互相覆盖，
// 表现出来就是"日志里少了某一行 / 出现半截行"。
var logChain = Promise.resolve();

async function previewLog(msg) {
  var run = function () { return writeLogLine(msg); };
  logChain = logChain.then(run, run);
  return logChain;
}

async function writeLogLine(msg) {
  try {
    var folder = await fsLocal.getDataFolder();
    var name = "relight-preview.log";
    var entry = null;
    try {
      entry = await folder.getEntry(name);
    } catch (eNo) {
      entry = await folder.createFile(name, { overwrite: true });
      await entry.write(BUILD + " log start\n");
    }
    var old = "";
    try {
      old = await entry.read();
    } catch (eRead) {
      old = "";
    }
    if (old.length > PREVIEW_LOG_MAX) old = old.slice(old.length - PREVIEW_LOG_MAX / 2);
    var line = new Date().toISOString().slice(11, 19) + " [" + BUILD + "] " + msg + "\n";
    await entry.write(old + line);
  } catch (e) {
    /* logging must never break the preview */
  }
}

/** Is a layer with this id still in the document? */
function layerExists(d, id) {
  if (!d || !id) return false;
  var ls = d.layers || [];
  for (var i = 0; i < ls.length; i++) {
    if (ls[i] && ls[i].id === id) return true;
  }
  return false;
}

function traceMark(m) {
  if (!S.trace) S.trace = [];
  S.trace.push(m);
  if (S.onTrace) {
    try {
      S.onTrace(m);
    } catch (e) {
      /* tracing must never break the panel */
    }
  }
}

function layerCount(d) {
  try {
    var ls = d.layers;
    return ls ? ls.length : -1;
  } catch (e) {
    return -1;
  }
}

async function stampVisible(d) {
  /* Create the layer the result is written into.
   *
   * This used to "stamp visible" (mergeVisible + rename) because that keeps the
   * layer look. But we overwrite every pixel anyway, and mergeVisible is the one
   * command that reliably wedges Photoshop: on a single-layer document it tries
   * to show a "command unavailable" alert inside executeAsModal (which cannot
   * display, so it deadlocks), and it also fails oddly on documents with groups.
   * An empty layer plus putPixels is equivalent and safe. */
  traceMark("stamp:start");
  var before = layerCount(d);

  // 1. empty layer above the current one — the normal path
  try {
    await bp(
      [
        {
          _obj: "make",
          _target: [{ _ref: "layer" }],
          using: { _obj: "layer", name: "Relight 打光" },
          _options: { dialogOptions: "dontDisplay" }
        }
      ],
      {}
    );
    var made = d.activeLayers && d.activeLayers[0];
    if (made && layerCount(d) > before) {
      traceMark("stamp:made-empty");
      // verify the layer really landed: writing pixels into a layer that does not
  // exist looks exactly like "canvas preview does nothing"
  try {
    var found = null;
    var ls2 = d.layers || [];
    for (var vi = 0; vi < ls2.length; vi++) {
      if (made && ls2[vi] && ls2[vi].id === made.id) {
        found = ls2[vi];
        break;
      }
    }
    if (!found) {
      previewLog("preview layer MISSING after make (name=" + (made && made.name) + ")");
      setStatus("画布预览图层没建成（make 没生效）——请确认没有锁定全部图层", "err");
      return null;
    }
    return found;
  } catch (eVerify) {
    return made;
  }
    }
  } catch (eMake) {
    traceMark("stamp:make-err " + errText(eMake));
  }

  // 2. last resort: duplicate the current layer (keeps the document size right)
  try {
    await bp(
      [
        {
          _obj: "duplicate",
          _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
          name: "Relight 打光",
          _options: { dialogOptions: "dontDisplay" }
        }
      ],
      {}
    );
    var dup = d.activeLayers && d.activeLayers[0];
    if (dup && layerCount(d) > before) {
      traceMark("stamp:duplicated");
      return dup;
    }
  } catch (eDup) {
    traceMark("stamp:duplicate-err " + errText(eDup));
  }

  throw new Error("无法创建用于打光的新图层（当前文档不支持新建图层）");
}

/**
 * Luminance at the light-map resolution, without ever materialising a
 * full-resolution float buffer (a 60 MP file would need 240 MB for that alone).
 * The RGB buffer is box-filtered down first, then luminance is taken there.
 */
function shadingAtMapSize(src, w, h, comps, lw, lh) {
  if (lw === w && lh === h) return RL.luminance(src, w, h, comps);
  var small = RL.downscaleRGB(src, w, h, comps, lw, lh);
  return RL.luminance(small, lw, lh, 3);
}

/**
 * Render the current settings at full resolution into `layer`.
 *
 * Shared by "应用到新图层" and by the on-canvas preview, so what you see on the
 * canvas is produced by exactly the same code as what gets applied.
 */
async function renderInto(d, layer, label, force, cap) {
  // Read the *composite* rather than the stamped layer: the stamped layer
  // may be a copy of whatever was selected (a hidden depth or lighting
  // reference, an adjustment layer...), while the composite is always the
  // picture the user is looking at. Hidden leftovers (depth map, lighting
  // reference) are already switched off, and the new layer is hidden for
  // the read so it cannot contribute either.
  var wasVisible = true;
  try {
    wasVisible = layer.visible !== false;
    layer.visible = false;
  } catch (eHide) {
    /* not fatal */
  }
  traceMark("apply:read-composite");
  var src = null;
  var w = 0;
  var h = 0;
  var comps = 3;
  if (S.fullSrc && S.fullSrc.id === d.id && !S.fullDirty) {
    // the composite (with our layer hidden) does not change between slider
    // moves, so re-reading 180 MB every time was the main source of lag
    src = S.fullSrc.data;
    w = S.fullSrc.w;
    h = S.fullSrc.h;
    comps = S.fullSrc.comps;
    traceMark("apply:read-cached");
  } else {
    // Photoshop may hand back a REDUCED image when no targetSize is given
    // (seen on 60 MP docs). Writing that smaller buffer into a full-size layer
    // puts a miniature copy in the top-left corner — the "ghost" artifact.
    var docSz = docSize(d);
    var px = await imaging.getPixels({
      documentID: d.id,
      targetSize: { width: docSz.w, height: docSz.h },
      componentSize: 8,
      colorSpace: "RGB"
    });
    var idata = px.imageData;
    w = idata.width;
    h = idata.height;
    comps = idata.components || (idata.hasAlpha ? 4 : 3);
    src = await imageBytes(idata);
    if (Math.abs(w - docSz.w) > 1 || Math.abs(h - docSz.h) > 1) {
      previewLog("READ SIZE MISMATCH doc=" + docSz.w + "x" + docSz.h + " got=" + w + "x" + h);
      try {
        layer.visible = wasVisible;
      } catch (eVisSz) {}
      throw new Error("读到的画布是 " + w + "×" + h + "，和文档 " + docSz.w + "×" + docSz.h +
        " 不一致；直接写入会在左上角产生重影，已中止");
    }
    S.fullSrc = { id: d.id, w: w, h: h, comps: comps, data: src };
    S.fullDirty = false;
  }
  traceMark("apply:read-done");

  // the caller decides the working resolution: apply wants detail (up to
  // APPLY_LIGHTMAP_MAX), the canvas preview wants speed
  var applyCap = S.applyCapOverride || cap || APPLY_LIGHTMAP_MAX;
  // keep the working set bounded: 8192×5461 measured 1.5 GB / 8.7 s in node, so
  // cap the pixel count and let the caller stay responsive
  var budgetScale = Math.sqrt(APPLY_PIXEL_BUDGET / Math.max(1, w * h));
  if (budgetScale < 1) applyCap = Math.min(applyCap, Math.max(1, Math.round(applyCap * budgetScale)));
  // never work below the normal map's own resolution: beyond it there is no more
  // detail to compute, and below it we would be throwing detail away
  var nativeW = (S.normals && S.normals.w) || (S.depth && S.depth.w) || 0;
  if (nativeW > applyCap) applyCap = Math.min(APPLY_LIGHTMAP_MAX, nativeW);
  var outLightSize = "";
  var sc = Math.min(1, applyCap / Math.max(w, h));
  var lw = Math.max(16, Math.round(w * sc));
  var lh = Math.max(16, Math.round(h * sc));
  var out = null;
  var depthLow = null;

  if (S.softMode) {
    // same algorithm as the preview: a greyscale lighting layer, soft-light
    // composited (this used to fall through to the ratio path, which is why the
    // applied picture looked different from the preview)
    var sPrep = RL.prepare(coreParams(), lw, lh);
    var sField = S.normals || null;
    if (!sField && S.depth && S.depthLayerId) {
      try {
        var sdres = await imaging.getPixels({
          documentID: d.id,
          layerID: S.depthLayerId,
          targetSize: { width: lw, height: lh },
          componentSize: 8,
          colorSpace: "RGB"
        });
        var sdid = sdres.imageData;
        var sdb = await imageBytes(sdid);
        var sdw = sdid.width;
        var sdh = sdid.height;
        var sdc = sdid.components || 3;
        var sdg = new Uint8Array(sdw * sdh);
        for (var qi = 0; qi < sdw * sdh; qi++) sdg[qi] = sdb[qi * sdc];
        sField = depthFieldAt(sdg, sdw, sdh, S.params.relief / 100);
      } catch (eDepthSoft) {
        sField = null;
      }
    }
    if (!sField) {
      sField = RL.fieldFromLuminance(shadingAtMapSize(src, w, h, comps, lw, lh), lw, lh, sPrep);
    }
    outLightSize = lw + "x" + lh;
    out = RL.applySoftLight(src, w, h, comps,
      RL.buildSoftLightMap(downsampleCached(sField, lw), sPrep), sPrep);
  }

  if (!out) {
    // 兜底：仍然用柔光，不再走已删除的倍率路径
    out = RL.renderSoftFallback(src, w, h, comps, coreParams());
  }

  // did the render actually change anything? "nothing shows on the canvas" is
  // almost always an identity render, so measure it and say so.
  var changedMean = 0;
  try {
    var acc = 0;
    for (var qi2 = 0; qi2 < out.length; qi2 += comps) {
      acc += Math.abs(out[qi2] - src[qi2]) + Math.abs(out[qi2 + 1] - src[qi2 + 1]) + Math.abs(out[qi2 + 2] - src[qi2 + 2]);
    }
    changedMean = acc / ((out.length / comps) * 3);
  } catch (eDiff) {}
  S.lastRenderDelta = changedMean;
  // A relight that changes every pixel by ~90 grey levels is not a relight: it is
  // a blown-out wash (usually a size/mask misalignment). Refuse to write it and
  // log every size involved so the next run can be diagnosed.
  var srcSd = (S.srcStats && S.srcStats.sd) || 99;
  if (changedMean > 80 && srcSd >= 3 && w * h > 1e6) {
    previewLog("RENDER REJECTED meanΔ=" + changedMean.toFixed(1) +
      " doc=" + w + "x" + h +
      " lightmap=" + (outLightSize ? outLightSize : "?") +
      " normals=" + (S.normals ? S.normals.w + "x" + S.normals.h : "none") +
      " mask=" + (S.subject ? S.subject.w + "x" + S.subject.h : "none") +
      " src=" + (S.src ? S.src.w + "x" + S.src.h : "none") +
      " cone=" + Math.round(S.params.beamCone) + " el=" + Math.round(S.params.el) +
      " inten=" + Math.round(S.params.intensity));
    try {
      layer.visible = wasVisible;
    } catch (eVisR) {}
    throw new Error("渲染结果异常（平均变化 " + changedMean.toFixed(0) + " 灰阶），已中止写入");
  }
  // do NOT invalidate the full-res cache here: the source is read with this
  // layer hidden, so our own write does not change it. Invalidating here
  // defeated the cache entirely (every canvas render re-read 180 MB).
  // Identical renders are skipped before the expensive putPixels.
  var outSig = bufferSignature(out);
  // `force` is set when the preview layer was just created: skipping the write
  // would leave a brand-new EMPTY layer behind (the "空图层" bug)
  if (!force && S.lastCanvasSig === outSig) {
    previewLog("canvas skipped (identical)");
    // this early return used to leave the layer hidden (it is hidden for the
    // composite read at the top of this function)
    try {
      layer.visible = wasVisible;
    } catch (eVis0) {}
    return;
  }
  S.lastCanvasSig = outSig;
  S.suppressHistoryUntil = Date.now() + 1200;
  var cp = coreParams();
  previewLog(
    (label || "render") + " " + w + "x" + h + " meanΔ=" + changedMean.toFixed(2) +
      " soft=" + (S.softMode ? 1 : 0) +
      " az=" + Math.round(S.params.az) + " src=" + Math.round(S.sourceAz) +
      " inten=" + Math.round(S.params.intensity) +
      " headZ=" + Math.round(S.params.headZ || 0) +
      " op=" + (cp.softOpacity || 0) +
      " subjOnly=" + Math.round(S.params.subjectOnly) +
      " mask=" + (S.subject ? Math.round((S.subject.coverage || 0) * 100) + "%@" + S.subject.w + "x" + S.subject.h : "none") +
      " normals=" + (S.normals ? 1 : 0) + " depth=" + (S.depth ? 1 : 0) +
      " mat=" + Math.round(S.params.material) +
      // 复现问题需要的其它滑杆，一行打全
      " el=" + Math.round(S.params.el) +
      " cone=" + Math.round(S.params.beamCone) +
      " range=" + Math.round(S.params.coneDeg) +
      " amb=" + Math.round(S.params.ambient) +
      " spec=" + Math.round(S.params.specular) +
      " struct=" + Math.round(S.params.structure) +
      " relief=" + Math.round(S.params.relief) +
      " haze=" + Math.round(S.params.hazeDepth) +
      " tyn=" + Math.round(S.params.tyndall) +
      " shadow=" + Math.round(S.params.shadow) +
      " exp=" + (S.params.exposure || 0).toFixed(2)
  );
  traceMark("apply:render-done " + w + "x" + h);
  var opts = {
    width: w,
    height: h,
    components: comps,
    componentSize: 8,
    colorSpace: "RGB",
    chunky: true
  };
  if (comps === 4) opts.hasAlpha = true;
  // PS 28 wants the typed array itself; PS <= 26 want the underlying buffer.
  var imgData;
  try {
    imgData = await imaging.createImageDataFromBuffer(out, opts);
  } catch (eBuf) {
    traceMark("apply:buffer-fallback " + errText(eBuf));
    imgData = await imaging.createImageDataFromBuffer(out.buffer, opts);
  }
  traceMark("apply:imgdata");
  traceMark("apply:put");
  await imaging.putPixels({
    documentID: d.id,
    layerID: layer.id,
    imageData: imgData,
    replace: true
  });
  traceMark("apply:put-done");
  try {
    layer.visible = true;
  } catch (eShow) {
    /* not fatal */
  }
  try {
    layer.name = label;
  } catch (e) {
    /* renaming is cosmetic */
  }
}

/**
 * 重载面板后，上一次会话留下的「Relight 预览」图层还在文档里。
 * 它是临时图层，应当在接上新文档时删掉（保留当前会话正在用的那一层）。
 */
async function removeStalePreviewLayers(d) {
  try {
    var ls = d && d.layers ? d.layers : [];
    var stale = [];
    for (var i = 0; i < ls.length; i++) {
      if (!ls[i]) continue;
      if (String(ls[i].name || "") !== "Relight 预览") continue;
      if (ls[i].id === S.previewLayerId) continue;
      stale.push(ls[i].id);
    }
    if (!stale.length) return 0;
    await core.executeAsModal(
      async function () {
        for (var k = 0; k < stale.length; k++) {
          try {
            await bp(
              [{ _obj: "delete", _target: [{ _ref: "layer", _id: stale[k] }], _options: { dialogOptions: "dontDisplay" } }],
              {}
            );
          } catch (eOne) {}
        }
      },
      { commandName: "Relight 清理旧预览层" }
    );
    previewLog("removed " + stale.length + " stale preview layer(s)");
    return stale.length;
  } catch (e) {
    previewLog("stale preview cleanup failed: " + errText(e));
    return 0;
  }
}

/** The layer that shows the live result on the canvas. */
async function ensurePreviewLayer(d) {
  var id = S.previewLayerId;
  if (id) {
    try {
      var ls = d.layers;
      for (var i = 0; i < ls.length; i++) {
        if (ls[i].id === id) {
          // 旧预览层可能继承了蒙版：删掉重建（用 batchPlay 判，别只信 layer.mask）
          if (ls[i].mask || await layerHasMask(d, ls[i])) {
            // an old preview layer may carry an inherited mask: drop it and
            // fall through so a clean one gets made below
            try {
              await bp(
                [{ _obj: "delete", _target: [{ _ref: "layer", _id: id }], _options: { dialogOptions: "dontDisplay" } }],
                {}
              );
            } catch (eOld) {
              traceMark("preview:delete-old-err " + errText(eOld));
            }
            S.previewLayerId = 0;
            break;
          }
          return ls[i];
        }
      }
    } catch (e) {
      /* fall through and make a new one */
    }
  }
  // A *new empty* layer, not a duplicate: duplicating the selected layer also
  // duplicates its layer mask, which clipped the canvas preview to the subject
  // and hid everything outside it (the light shafts live out there).
  var made = null;
  try {
    await bp(
      [
        {
          _obj: "make",
          _target: [{ _ref: "layer" }],
          using: { _obj: "layer", name: "Relight 预览" },
          _options: { dialogOptions: "dontDisplay" }
        }
      ],
      {}
    );
    made = d.activeLayers && d.activeLayers[0];
  } catch (e2) {
    made = null;
  }
  if (!made) throw new Error("无法创建预览图层");
  S.previewLayerId = made.id;
  return made;
}

async function removePreviewLayer(d) {
  var id = S.previewLayerId;
  S.previewLayerId = 0;
  if (!id) return;
  try {
    await bp(
      [{ _obj: "delete", _target: [{ _ref: "layer", _id: id }], _options: { dialogOptions: "dontDisplay" } }],
      {}
    );
  } catch (e) {
    traceMark("preview:delete-err " + errText(e));
  }
}

/** Refresh the on-canvas result (throttled, so dragging does not queue work). */
function scheduleCanvasPreview(delay) {
  if (!S.canvasPreview) return;
  // Manual mode: dragging a slider no longer kicks off a multi-second canvas
  // render. We only mark the canvas stale and light up the button.
  if (!S.canvasAuto) {
    if (S.canvasStale) return;
    S.canvasStale = true;
    if (dom.btnCanvas) {
      dom.btnCanvas.textContent = "画布预览 · 有改动";
      dom.btnCanvas.className = "btn small on";
    }
    return;
  }
  if (S.canvasTimer) clearTimeout(S.canvasTimer);
  S.canvasTimer = setTimeout(function () {
    S.canvasTimer = 0;
    updateCanvasPreview();
  }, delay || 0);
}

async function updateCanvasPreview(forceWrite) {
  if (!S.canvasPreview || S.busy) return;
  var d = activeDoc();
  if (!d || !S.src || docBits(d) !== 8) return;
  S.busy = true;
  var t0 = Date.now();
  setStatus("正在更新画布预览…");
  try {
    await core.executeAsModal(
      async function () {
        // Always start from a brand-new layer: writing into a layer that already
        // held a previous preview could composite the two (the "ghost copy of the
        // subject" artifact). Deleting is cheap next to the render itself.
        if (S.previewLayerId) {
          try {
            await removePreviewLayer(d);
          } catch (eRmPrev) {}
          S.previewLayerId = 0;
        }
        var freshLayer = true;
        var layer = await ensurePreviewLayer(d);
        try {
          previewLog("preview layer bounds " + JSON.stringify(layer.bounds) +
            " doc " + docSize(d).w + "x" + docSize(d).h);
        } catch (eB) {}
        if (!layer) throw new Error("预览图层未建立");
        try {
          await renderInto(d, layer, "Relight 预览", freshLayer || !!forceWrite, CANVAS_LIGHTMAP_MAX);
        } catch (eRender) {
          // never leave an empty 「Relight 预览」 layer behind — and *always*
          // delete it, not only when it was created this call: a stale empty
          // layer from an earlier failure looked like "又造出来一个空图层"
          previewLog("canvas render FAILED: " + errText(eRender) + " | " + (eRender && eRender.stack || ""));
          try {
            await layer.delete();
          } catch (eDelLayer) {}
          S.previewLayerId = 0;
          S.lastCanvasSig = null;
          throw eRender;
        } finally {
          // the render hides the layer to read the composite; if it throws in
          // between, the preview layer used to stay hidden ("预览不见了")
          try {
            layer.visible = true;
          } catch (eVis2) {}
        }
      },
      { commandName: "Relight 画布预览" }
    );
    S.suppressUntil = Date.now() + 600;
    if (typeof S.lastRenderDelta === "number" && S.lastRenderDelta < 0.5) {
      var why = "预览没有产生任何变化（meanΔ " +
        Number(S.lastRenderDelta).toFixed(2) + "）";
      if (!S.softMode) {
        why += "：当前是「倍率」模式——它按比例放大原有亮度，暗的地方乘多少还是暗。" +
          "点一下算法按钮切到「柔光」再试";
      } else if (Math.abs((S.params.az || 0) - (S.sourceAz || 0)) < 0.5 && Math.abs((S.params.el || 0) - (S.sourceEl || 0)) < 0.5) {
        why += "：当前灯头角度就是原光角度（拖一下方向盘或改色温再看）";
      } else if (S.subject && (S.subject.coverage || 0) > 0 && S.params.subjectOnly > 50) {
        why += "：主体蒙版覆盖 " + Math.round((S.subject.coverage || 0) * 100) + "%，可能没盖到要打光的地方";
      } else {
        why += "：检查「强度」与「不透明度」，诊断已写入 relight-preview.log";
      }
      setStatus("画布预览已更新，但" + why, "err");
    } else {
      setStatus("画布预览已更新 · " + (Date.now() - t0) + " ms（图层「Relight 预览」）" + lightDiag(), "ok");
    }
  } catch (e) {
    setStatus("画布预览失败：" + errText(e), "err");
  }
  S.busy = false;
  if (S.pendingApply) {
    S.pendingApply = false;
    apply();
  }
}

/**
 * One click: fuse the top layer into the picture.
 *
 * Workflow it serves: generate a relit version with a model (buzzystar,
 * Firefly, ComfyUI…), drop it on top of the original as its own layer, then let
 * this button borrow its lighting and keep the real photo's texture.
 */

/* ------------------------------------------------------------------ *
 * ComfyUI: generative relight
 *
 * The analytic engine can only re-shade what the photo already contains. For a
 * picture that was lit in a way the pixels cannot explain (a night scene, a
 * hazy background) the light has to be *invented* — that is a job for a model.
 * This bridge posts the current composite plus the panel's prompt to a local
 * ComfyUI (Qwen-Image-Edit + a relight LoRA), takes the result back, drops it
 * on its own layer, and then fuses it with the untouched photo.
 * ------------------------------------------------------------------ */

var COMFY = {
  host: "http://127.0.0.1:8188",
  unet: "qwen_image_edit_2509_fp8_e4m3fn.safetensors",
  clip: "qwen_2.5_vl_7b_fp8_scaled.safetensors",
  vae: "qwen_image_vae.safetensors",
  loraRelight: "Qwen-Image-Edit-2509-Relight.safetensors",
  loraFast: "Qwen-Image-Edit-2509-Lightning-4steps-V1.0-bf16.safetensors",
  steps: 4,
  cfg: 1.0,
  maxSide: 1024,
  timeoutMs: 900000,
  lastId: null
};

async function comfyJson(path) {
  var r = await fetch(COMFY.host + path);
  if (!r.ok) throw new Error(path + " → HTTP " + r.status);
  return await r.json();
}

/** Is a ComfyUI reachable, and what is it? */
async function comfyPing() {
  var st = await comfyJson("/system_stats");
  if (!st || !st.system) throw new Error("ComfyUI 返回异常");
  return st.system;
}

/** Hand-built multipart body — UXP has no FormData for binary uploads. */
function comfyMultipart(png, filename) {
  var enc = new TextEncoder();
  var boundary = "----psrelight" + Date.now();
  var head = enc.encode(
    "--" + boundary + "\r\n" +
    'Content-Disposition: form-data; name="image"; filename="' + filename + '"\r\n' +
    "Content-Type: image/png\r\n\r\n"
  );
  var tail = enc.encode("\r\n--" + boundary + "--\r\n");
  var bytes = new Uint8Array(head.length + png.length + tail.length);
  bytes.set(head, 0);
  bytes.set(png, head.length);
  bytes.set(tail, head.length + png.length);
  return { boundary: boundary, bytes: bytes };
}

async function comfyUpload(png, filename) {
  var mp = comfyMultipart(png, filename);
  var r = await fetch(COMFY.host + "/upload/image", {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data; boundary=" + mp.boundary },
    body: mp.bytes
  });
  if (!r.ok) throw new Error("上传失败 HTTP " + r.status);
  var j = await r.json();
  return j.name || filename;
}

/** Qwen-Image-Edit + relight LoRA, 4 steps through the Lightning accelerator. */
function comfyGraph(promptText, imageName, w, h) {
  return {
    "10": { class_type: "UNETLoader", inputs: { unet_name: COMFY.unet, weight_dtype: "default" } },
    "11": { class_type: "LoraLoaderModelOnly", inputs: { model: ["10", 0], lora_name: COMFY.loraRelight, strength_model: 1.0 } },
    "12": { class_type: "LoraLoaderModelOnly", inputs: { model: ["11", 0], lora_name: COMFY.loraFast, strength_model: 1.0 } },
    "13": { class_type: "ModelSamplingAuraFlow", inputs: { model: ["12", 0], shift: 3.1 } },
    "20": { class_type: "CLIPLoader", inputs: { clip_name: COMFY.clip, type: "qwen_image" } },
    "21": { class_type: "VAELoader", inputs: { vae_name: COMFY.vae } },
    "30": { class_type: "LoadImage", inputs: { image: imageName } },
    "31": { class_type: "TextEncodeQwenImageEditPlus", inputs: { clip: ["20", 0], prompt: promptText, vae: ["21", 0], image1: ["30", 0] } },
    "32": { class_type: "TextEncodeQwenImageEditPlus", inputs: { clip: ["20", 0], prompt: "", vae: ["21", 0], image1: ["30", 0] } },
    "40": { class_type: "EmptySD3LatentImage", inputs: { width: w, height: h, batch_size: 1 } },
    "50": {
      class_type: "KSampler",
      inputs: {
        model: ["13", 0], seed: Math.floor(Math.random() * 1e9), steps: COMFY.steps, cfg: COMFY.cfg,
        sampler_name: "euler", scheduler: "simple",
        positive: ["31", 0], negative: ["32", 0], latent_image: ["40", 0], denoise: 1.0
      }
    },
    "60": { class_type: "VAEDecode", inputs: { samples: ["50", 0], vae: ["21", 0] } },
    "70": { class_type: "SaveImage", inputs: { images: ["60", 0], filename_prefix: "ps_relight" } }
  };
}

/** Submit, wait, and hand back the decoded result image. */
async function comfyRun(promptText, png, w, h, onStage) {
  var name = "ps_relight_" + Date.now() + ".png";
  await onStage("上传到 ComfyUI…");
  var uploaded = await comfyUpload(png, name);

  await onStage("提交生成任务…");
  var r = await fetch(COMFY.host + "/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: comfyGraph(promptText, uploaded, w, h), client_id: "ps-relight-panel" })
  });
  var submitted = await r.json();
  if (!submitted.prompt_id) throw new Error("提交失败：" + JSON.stringify(submitted).slice(0, 180));
  var id = submitted.prompt_id;
  COMFY.lastId = id;

  var t0 = Date.now();
  for (;;) {
    if (Date.now() - t0 > COMFY.timeoutMs) throw new Error("等待 ComfyUI 超时");
    await comfyWait(2500);
    var hist = await comfyJson("/history/" + id);
    if (hist[id]) {
      var outs = hist[id].outputs || {};
      var img = null;
      for (var k in outs) {
        if (outs[k].images && outs[k].images[0]) img = outs[k].images[0];
      }
      if (!img) throw new Error("ComfyUI 没有输出图");
      await onStage("取回结果…");
      var url = COMFY.host + "/view?filename=" + encodeURIComponent(img.filename) +
        "&subfolder=" + encodeURIComponent(img.subfolder || "") +
        "&type=" + encodeURIComponent(img.type || "output");
      var resp = await fetch(url);
      var buf = new Uint8Array(await resp.arrayBuffer());
      return PNG.decode(buf);
    }
    await onStage("生成中… " + Math.round((Date.now() - t0) / 1000) + " 秒");
  }
}

function comfyWait(ms) {
  return new Promise(function (res) {
    setTimeout(res, ms);
  });
}

/** Read the composite at a size the model likes (multiple of 16, <= maxSide). */
async function readForComfy(d) {
  var size = docSize(d);
  var scale = Math.min(1, COMFY.maxSide / Math.max(size.w, size.h));
  var tw = Math.max(64, Math.round((size.w * scale) / 16) * 16);
  var th = Math.max(64, Math.round((size.h * scale) / 16) * 16);
  return await core.executeAsModal(
    async function () {
      var px = await imaging.getPixels({ documentID: d.id, targetSize: { width: tw, height: th }, componentSize: 8, colorSpace: "RGB" });
      var idata = px.imageData;
      var bytes = await imageBytes(idata);
      var comps = idata.components || 3;
      return { w: idata.width, h: idata.height, comps: comps, data: bytes };
    },
    { commandName: "Relight 读取本图" }
  );
}

/** Put a plain RGB image into a fresh layer. */
async function writeResultLayer(d, img, label) {
  var comps = img.comps || 3;
  return await core.executeAsModal(
    async function () {
      await bp(
        [{ _obj: "make", _target: [{ _ref: "layer" }], _options: { dialogOptions: "dontDisplay" } }],
        {}
      );
      var layer = app.activeDocument.activeLayers[0];
      var opts = { width: img.w, height: img.h, components: 3, componentSize: 8, colorSpace: "RGB", chunky: true };
      var data = img.data;
      if (comps !== 3) {
        var n = Math.floor(data.length / comps);
        var rgb = new Uint8Array(n * 3);
        for (var i = 0; i < n; i++) {
          rgb[i * 3] = data[i * comps];
          rgb[i * 3 + 1] = data[i * comps + 1];
          rgb[i * 3 + 2] = data[i * comps + 2];
        }
        data = rgb;
      }
      var imageData;
      try {
        imageData = await imaging.createImageDataFromBuffer(data, opts);
      } catch (e) {
        imageData = await imaging.createImageDataFromBuffer(data.buffer, opts);
      }
      await imaging.putPixels({ documentID: d.id, layerID: layer.id, imageData: imageData, replace: true });
      try {
        layer.name = label;
        layer.visible = true;
      } catch (e2) {
        /* cosmetic */
      }
      return layer;
    },
    { commandName: "Relight 写入生成结果" }
  );
}

/**
 * One click: generate a relit version with ComfyUI, then fuse it with the photo.
 */


function stripAlpha(data, comps) {
  var n = Math.floor(data.length / comps);
  var out = new Uint8Array(n * 3);
  for (var i = 0; i < n; i++) {
    out[i * 3] = data[i * comps];
    out[i * 3 + 1] = data[i * comps + 1];
    out[i * 3 + 2] = data[i * comps + 2];
  }
  return out;
}

async function autoFuse() {
  if (S.busy) {
    S.pendingApply = true;
    setStatus("正在处理上一个操作，稍候自动融合…");
    return;
  }
  var d = activeDoc();
  if (!d) {
    setStatus("请先打开一个文档", "err");
    return;
  }
  if (docBits(d) !== 8) {
    setStatus("当前文档是 " + docBits(d) + " 位/通道，请先转为 8 位/通道", "err");
    return;
  }
  var ls;
  try {
    ls = d.layers;
  } catch (e) {
    setStatus("读取图层失败：" + errText(e), "err");
    return;
  }
  if (!ls || ls.length < 2) {
    setStatus("需要两个图层：上层放模型生成的重打光图，下层是原图", "err");
    return;
  }
  var ref = ls[0];
  try {
    setStatus("正在读取光照参考「" + ref.name + "」…");
    await loadRefFromLayer(ref);
    if (!S.ref) throw new Error("参考层读取失败");

    var target = null;
    try {
      await core.executeAsModal(
        async function () {
          await bp(
            [
              {
                _obj: "duplicate",
                _target: [{ _ref: "layer", _id: ref.id }],
                name: "Relight 融合",
                _options: { dialogOptions: "dontDisplay" }
              }
            ],
            {}
          );
          target = app.activeDocument.activeLayers[0];
        },
        { commandName: "Relight 融合图层" }
      );
    } catch (eDup) {
      target = null;
    }

    await apply(target ? { layer: target } : undefined);
    // apply() names its target "Relight 打光"; the fused one gets its own name.
    // Renaming a layer needs a modal scope in UXP, hence the extra wrapper.
    try {
      await core.executeAsModal(
        async function () {
          var result = app.activeDocument.activeLayers[0];
          if (result) result.name = "Relight 融合";
        },
        { commandName: "Relight 命名融合层" }
      );
    } catch (e2) {
      /* cosmetic */
    }
    setStatus("已融合：「" + ref.name + "」提供光照，纹理来自原图（参考层已隐藏）", "ok");
  } catch (e3) {
    setStatus("自动融合失败：" + errText(e3), "err");
  }
}

async function toggleCanvasPreview() {
  // clicking while preview already exists = "re-render it now"
  if (S.canvasPreview && !S.busy) {
    S.canvasStale = false;
    if (dom.btnCanvas) {
      dom.btnCanvas.textContent = "画布预览";
      dom.btnCanvas.className = "btn small on";
    }
    // explicit click = regenerate, even if the result would be identical
    await updateCanvasPreview(true);
    return;
  }
  S.canvasPreview = !S.canvasPreview;
  if (!S.canvasPreview) {
    var d = activeDoc();
    if (d) {
      try {
        await core.executeAsModal(
          async function () {
            await removePreviewLayer(d);
          },
          { commandName: "Relight 关闭画布预览" }
        );
      } catch (e) {
        /* cosmetic */
      }
    }
    setStatus("画布预览已关闭", "");
    return;
  }
  S.canvasStale = false;
  if (dom.btnCanvas) {
    dom.btnCanvas.textContent = "画布预览";
    dom.btnCanvas.className = "btn small on";
  }
  await updateCanvasPreview();
}

async function apply(opts) {
  if (S.busy) {
    // A canvas preview is probably still rendering; run this straight after it.
    S.pendingApply = true;
    setStatus("正在更新画布预览，完成后自动应用…");
    return;
  }
  if (S.canvasTimer) {
    clearTimeout(S.canvasTimer);
    S.canvasTimer = 0;
  }
  var d = activeDoc();
  if (!d) {
    setStatus("请先打开一个文档", "err");
    return;
  }
  if (!imaging) {
    setStatus("该版本 Photoshop 不支持 Imaging API", "err");
    return;
  }
  if (docBits(d) !== 8) {
    setStatus("当前文档是 " + docBits(d) + " 位/通道，请先转为 8 位/通道再应用", "err");
    return;
  }
  var size = docSize(d);
  if ((size.w * size.h) / 1e6 > MAX_MEGAPIXELS) {
    setStatus("文档超过 " + MAX_MEGAPIXELS + " 百万像素，超出这个插件能安全处理的范围", "err");
    return;
  }
  S.busy = true;
  setButtonsEnabled(false);
  setStatus("正在以 " + size.w + "×" + size.h + " 渲染，请稍候…");
  var done = false;
  try {
    await core.executeAsModal(
      async function () {
        if (S.previewLayerId) await removePreviewLayer(d);
        try {
          var lsAll = d.layers;
          for (var li = 0; li < lsAll.length; li++) {
            var nm = lsAll[li].name || "";
            if (/Relight 法线|comfy_normals|Relight 预览/i.test(nm) && lsAll[li].visible) {
              lsAll[li].visible = false;
            }
          }
        } catch (eHideAux) {
          /* not fatal */
        }
        traceMark("apply:stamp");
        var layer = (opts && opts.layer) || (await stampVisible(d));
        try {
          // force: a fresh layer + the same signature as the last canvas preview
          // used to skip the write and leave this layer EMPTY
          await renderInto(d, layer, "Relight 打光", true);
        } catch (eBig) {
          // a 5000+ px light map can blow UXP's memory; retry once at preview
          // resolution instead of leaving an EMPTY 「Relight 打光」 layer behind
          previewLog("apply big render FAILED: " + errText(eBig) + " | " + (eBig && eBig.stack || ""));
          try {
            S.applyCapOverride = LIGHTMAP_MAX;
            await renderInto(d, layer, "Relight 打光", true);
            setStatus("高分辨率渲染失败，已按 " + LIGHTMAP_MAX + " 分辨率应用（内存不足导致）", "ok");
          } catch (eSmall) {
            previewLog("apply fallback FAILED: " + errText(eSmall) + " | " + (eSmall && eSmall.stack || ""));
            try {
              await layer.delete();
            } catch (eDelA) {}
            throw eBig;
          } finally {
            S.applyCapOverride = 0;
          }
        }
      },
      { commandName: "Relight 应用" }
    );
    done = true;
  } catch (e) {
    setStatus("应用失败：" + errText(e), "err");
  }
  S.busy = false;
  setButtonsEnabled(true);
  if (done && S.canvasPreview) {
    S.canvasPreview = false;
    if (dom.btnCanvas) {
      dom.btnCanvas.textContent = "画布预览";
      dom.btnCanvas.className = "btn small";
    }
  }
  if (done) {
    S.suppressUntil = Date.now() + 1800;
    setStatus("已生成新图层「Relight 打光」" + lightDiag() + "；撤销后可继续调整", "ok");
  }
}

async function savePreview() {
  var d = activeDoc();
  if (!d || !S.src) return;
  var size = docSize(d);
  var w = 1600;
  var h = Math.round((1600 * size.h) / size.w);
  if (h > 1600) {
    h = 1600;
    w = Math.round((1600 * size.w) / size.h);
  }
  setStatus("正在生成 " + w + "×" + h + " 预览…");
  try {
    var res = await readPixels(d, w, h);
    var idata = res.imageData;
    var comps = idata.components || (idata.hasAlpha ? 4 : 3);
    var px = await imageBytes(idata);
    var out = RL.renderSoftFallback(px, idata.width, idata.height, comps, coreParams());
    var bytes = PNG.encode(idata.width, idata.height, packRGB(out, comps), false);
    var ab = bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;

    var file = await fsLocal.getFileForSaving("relight-preview.png", { types: ["png"] });
    if (!file) {
      setStatus("已取消");
      return;
    }
    await file.write(ab, { format: formats.binary });
    setStatus("已保存 " + file.name, "ok");
  } catch (e) {
    setStatus("保存失败：" + errText(e), "err");
  }
}

/* ------------------------------------------------------------------ *
 * panel plumbing
 * ------------------------------------------------------------------ */

function resetParams() {
  for (var i = 0; i < SLIDERS.length; i++) {
    var spec = SLIDERS[i];
    S.params[spec.key] = spec.def;
  }
  S.params.az = S.sourceAz;
  S.params.el = S.sourceEl;
  paintAllSliders();
  paintSphere();
  schedulePreview(0);
}

function onNotify(evt) {
  // our own putPixels also raises a history event; ignoring those for a moment
  // keeps the full-res cache alive (otherwise it was invalidated every render)
  if (S.suppressHistoryUntil && Date.now() < S.suppressHistoryUntil) return;
  S.fullDirty = true;
  var name = evt && evt.event ? String(evt.event) : String(evt);
  if (name !== "historyStateChanged" && name !== "open" && name !== "close" && name !== "select") return;
  if (Date.now() < S.suppressUntil) return;
  if (S.pending) clearTimeout(S.pending);
  S.pending = setTimeout(function () {
    S.pending = 0;
    refreshSource(false);
  }, 320);
}

/** Read the version of the build that is actually on disk (not the cached one). */
async function onDiskVersion() {
  try {
    var folder = await uxp.storage.localFileSystem.getPluginFolder();
    var entry = await folder.getEntry("manifest.json");
    var text = await entry.read();
    var m = JSON.parse(text);
    return (m && m.version) || null;
  } catch (e) {
    return null;
  }
}

/**
 * UXP keeps the panel's JS from the snapshot taken when the plugin loaded, so a
 * reload can bring back an older build. Compare what is running with what is on
 * disk and say so plainly instead of letting the version line lie.
 */
async function checkBuildFreshness() {
  var disk = await onDiskVersion();
  if (!disk) return;
  S.diskVersion = disk;
  if (disk === BUILD) return;
  setStatus(
    "面板运行的是 " + BUILD + "，磁盘上已经是 " + disk +
      " —— 点「重载面板」，若版本不变就关掉面板再打开（或重启 Photoshop）",
    "err"
  );
  traceMark("stale build: running=" + BUILD + " disk=" + disk);
}

/** Button captions. They live in index.html, but if a DOM update ever wipes
 *  them the panel becomes unusable — so they are also applied here. */
var BUTTON_LABELS = {
  "btn-canvas": "画布预览",
  "btn-zoom": "放大",
  "btn-mode": "算法 柔光",
  "btn-oneclick": "一键人物打光",
  "btn-usesel": "读蒙版",
  "btn-adopt": "重接法线/蒙版",
  "btn-comfy": "算新法线",
  "btn-more": "更多 ▾",
  "btn-reload": "重载面板",
  "btn-subnorm": "法线只算主体",
  "btn-flipy": "法线 Y 翻转",
  "btn-hideaux": "隐藏法线层",
  "btn-fuse": "自动融合（上层当光照）",
  "btn-prompt": "复制提示词",
  "btn-clean-comfy": "清理旧法线图",
  "btn-depth": "用所选图层作为深度图",
  "btn-depth-clear": "×",
  "btn-apply": "应用到新图层",
  "btn-save": "另存预览"
};

function restoreButtonLabels() {
  for (var id in BUTTON_LABELS) {
    if (!Object.prototype.hasOwnProperty.call(BUTTON_LABELS, id)) continue;
    var b = el(id);
    if (!b) continue;
    var cur = String(b.textContent || "").trim();
    if (cur === "") b.textContent = BUTTON_LABELS[id];
  }
}

function setupUi() {
  restoreButtonLabels();
  if (S.built) return;
  S.built = true;

  dom.sliders = el("sliders");
  dom.preview = el("preview");
  dom.previewEmpty = el("preview-empty");
  dom.previewWrap = el("preview-wrap");
  dom.preview.addEventListener("load", function () {
    paintLightPin();
  });
  dom.lightPin = el("light-pin");
  dom.previewTag = el("preview-tag");
  dom.docInfo = el("doc-info");
  dom.status = el("status");
  dom.btnApply = el("btn-apply");
  dom.btnSave = el("btn-save");
  dom.btnReset = el("btn-reset");
  dom.btnEstimate = el("btn-estimate");
  dom.btnAlign = el("btn-align");
  dom.btnDepth = el("btn-depth");
  dom.btnDepthClear = el("btn-depth-clear");
  dom.btnOneClick = el("btn-oneclick");
  dom.btnMore = el("btn-more");
  dom.btnNormSize = el("btn-normsize");
  dom.btnSubNorm = el("btn-subnorm");
  dom.btnComfy = el("btn-comfy");
  dom.btnFlipY = el("btn-flipy");
  dom.btnUseSel = el("btn-usesel");
  dom.btnAdopt = el("btn-adopt");
  dom.btnCleanComfy = el("btn-clean-comfy");
  dom.btnFuse = el("btn-fuse");
  dom.btnHideAux = el("btn-hideaux");
  dom.btnReload = el("btn-reload");
  dom.moreTools = el("more-tools");
  dom.promptBox = el("prompt-box");
  dom.selInfo = el("sel-info");
  dom.depthInfo = el("depth-info");
  dom.btnZoom = el("btn-zoom");
  dom.btnCanvas = el("btn-canvas");
  dom.btnPrompt = el("btn-prompt");

  if (dom.btnHideAux) {
    dom.btnHideAux.addEventListener("click", function () {
      hideAuxLayers();
    });
  }
  if (dom.btnReload) {
    dom.btnReload.addEventListener("click", function () {
      setStatus("正在重新加载面板…");
      window.__rlPending = 1;
      // UXP serves the panel's JS from the snapshot it took at plugin load, so
      // the order matters: force-reload first, then a cache-busted document
      // load, and only then a plain reload.
      var tried = 0;
      try {
        window.location.reload(true);
        tried = 1;
      } catch (e0) {
        tried = 0;
      }
      if (!tried) {
        try {
          window.location.replace("index.html?bust=" + Date.now());
        } catch (e1) {
          try {
            window.location.reload();
          } catch (e2) {
            /* nothing left to try */
          }
        }
      }
      setTimeout(function () {
        if (window.__rlPending) {
          try {
            window.location.reload();
          } catch (e3) {
            /* ignore */
          }
        }
      }, 800);
      setTimeout(function () {
        if (window.__rlPending) {
          window.__rlPending = 0;
          var msg = "热重载没换到新代码 —— 关掉这个面板再打开（或退出 Photoshop 重开）";
          if (S.diskVersion && S.diskVersion !== BUILD) {
            msg = "运行 " + BUILD + "，磁盘 " + S.diskVersion + "：请关掉面板再打开，或退出 Photoshop 重开";
          }
          setStatus(msg, "err");
        }
      }, 2600);
    });
  }
  if (dom.btnOneClick) {
    dom.btnOneClick.addEventListener("click", function () {
      if (!S.src) {
        setStatus("请先打开一个文档", "err");
        return;
      }
      oneClickPortrait();
    });
  }
  if (dom.btnMore && dom.moreTools) {
    dom.btnMore.addEventListener("click", function () {
      var open = dom.moreTools.style.display !== "none";
      dom.moreTools.style.display = open ? "none" : "block";
      dom.btnMore.textContent = open ? "更多 ▾" : "收起 ▴";
      setStatus(open ? "更多工具已收起" : "更多工具已展开（法线尺寸、Y 翻转、隐藏法线层…）");
    });
  }
  if (dom.btnNormSize) {
    dom.btnNormSize.textContent = "法线尺寸 " + (S.comfyExport || 2048);
    dom.btnNormSize.addEventListener("click", function () {
      var sizes = [8192, 4096, 3072, 2048, 1536, 1024];
      var idx = sizes.indexOf(S.comfyExport || 2048);
      S.comfyExport = sizes[(idx + 1) % sizes.length];
      dom.btnNormSize.textContent = "法线尺寸 " + S.comfyExport;
      setStatus("取法线的图尺寸改为 " + S.comfyExport + "（只影响法线精度与算力，成片始终是全分辨率）", "ok");
    });
  }
  if (dom.btnSubNorm) {
    dom.btnSubNorm.addEventListener("click", function () {
      toggleSubjectNormals();
    });
  }
  if (dom.btnComfy) {
    dom.btnComfy.addEventListener("click", function () {
    if ((S.normals || S.depth) && !S.comfyForce) {
      S.comfyForce = true;
      setStatus("已经有法线了；确实要重算就再点一次「算新法线」");
      return;
    }
    S.comfyForce = false;
      computeNormalsWithComfy();
    });
  }
  if (dom.btnFlipY) {
    dom.btnFlipY.addEventListener("click", function () {
      toggleNormalY();
    });
  }
  if (dom.btnCleanComfy) {
    dom.btnCleanComfy.addEventListener("click", function () {
      cleanComfyNormals(1);
    });
  }
  if (dom.btnAdopt) {
    dom.btnAdopt.addEventListener("click", async function () {
      setStatus("正在重新读取文档里的法线与蒙版…");
      try {
        var got = await adoptDocumentAssets(true);
        renderPreview();
        setStatus(
          got
            ? "已接上：" + (S.normals ? "法线" : S.depth ? "深度" : "（无）") + (S.subject ? " + 图层蒙版" : "")
            : "没找到法线图层或图层蒙版 —— 法线图层名建议叫「Relight 法线」，蒙版请用「添加图层蒙版」",
          got ? undefined : "err"
        );
      } catch (e) {
        setStatus("重新读取失败：" + errText(e), "err");
      }
    });
  }
  if (dom.btnUseSel) {
    dom.btnUseSel.addEventListener("click", function () {
      if (!S.src) {
        setStatus("请先打开一个文档", "err");
        return;
      }
      useSelectionAsSubject();
    });
  }
  if (dom.btnFuse) {
    dom.btnFuse.addEventListener("click", function () {
      autoFuse();
    });
  }
  if (dom.btnPrompt) {
    dom.btnPrompt.addEventListener("click", function () {
      copyPrompt();
    });
  }
  if (dom.btnCanvas) {
    dom.btnCanvas.textContent = S.canvasPreview ? "画布预览 开" : "画布预览";
    dom.btnCanvas.className = "btn tiny strong" + (S.canvasPreview ? " on" : "");
    dom.btnCanvas.className = "btn small" + (S.canvasPreview ? " on" : "");
  }

  for (var i = 0; i < SLIDERS.length; i++) S.params[SLIDERS[i].key] = SLIDERS[i].def;

  if (!dom.lightFine) dom.lightFine = el("light-fine");
  buildSliders();
  paintAllSliders();
  paintSphere();
  attachSphere();

  dom.preview.style.display = "none";
  dom.previewTag.style.display = "none";

  dom.btnApply.addEventListener("click", function () {
    apply();
  });
  dom.btnSave.addEventListener("click", function () {
    savePreview();
  });
  dom.btnReset.addEventListener("click", function () {
    resetParams();
    setStatus("参数已重置为默认值");
  });
  dom.btnDepth.addEventListener("click", function () {
    loadDepthFromLayer();
  });
  dom.btnDepthClear.addEventListener("click", function () {
    clearDepth();
  });
  dom.depthInfo.addEventListener("click", function () {
    toggleDepthInvert();
  });
  dom.btnAlign.addEventListener("click", function () {
    // The estimate is only a guess; let the user point at where the light
    // really came from. Setting the source equal to the current direction makes
    // the preview identical to the picture, so it can be matched by eye.
    S.sourceAz = Math.round(S.params.az);
    S.sourceEl = Math.round(S.params.el);
    schedulePreview(0);
    setStatus("原光向已对齐到 " + S.sourceAz + "° / " + S.sourceEl + "°（此时画面应等于原图）");
  });
  dom.btnEstimate.addEventListener("click", function () {
    if (!S.src) return;
    estimateSource();
    schedulePreview(0);
    setStatus("已按画面重新估算原光向：" + Math.round(S.sourceAz) + "° / " + Math.round(S.sourceEl) + "°");
  });

  // click / drag on the picture to say where the light comes from
  var lightDrag = false;
  /**
   * A click on the picture only moves the lamp. Direction is a separate thing
   * (the sun on the ring), so clicking must not silently re-aim the light.
   */
  function setLightFromEvent(e, alsoAim) {
    var x = pointerX(e);
    var y = pointerY(e);
    if (x === null || y === null) return;
    var d = lightFromImagePoint(x, y);
    if (!d) return;
    if (alsoAim) {
      S.sourceAz = d.az;
      S.sourceEl = d.el;
      // Point the beam AT the subject: clicking places the lamp, and the light
      // must land on the person, not somewhere along the previous aim.
      var tgtX = 0.5;
      var tgtY = 0.55;
      if (S.subject && S.subject.w > 1 && S.subject.data) {
        var mw2 = S.subject.w;
        var mh2 = S.subject.h;
        var ax2 = 0;
        var ay2 = 0;
        var aw2 = 0;
        for (var yy3 = 0; yy3 < mh2; yy3 += 4) {
          for (var xx3 = 0; xx3 < mw2; xx3 += 4) {
            var v3 = S.subject.data[yy3 * mw2 + xx3];
            if (v3 < 0.4) continue;
            ax2 += xx3 * v3;
            ay2 += yy3 * v3;
            aw2 += v3;
          }
        }
        if (aw2 > 1) {
          tgtX = ax2 / aw2 / mw2;
          tgtY = ay2 / aw2 / mh2;
        }
      }
      var wantX = tgtX - d.rawX;
      var wantY = tgtY - d.rawY;
      if (Math.abs(wantX) + Math.abs(wantY) > 1e-3) {
        var aimDeg = (Math.atan2(-wantX, wantY) * 180) / Math.PI;
        aimDeg = (aimDeg + 360) % 360;
        S.params.az = aimDeg;
        // steepness follows how close the lamp is to the subject horizontally
        var flat = Math.min(1, Math.sqrt(wantX * wantX + wantY * wantY) * 2.2);
        S.params.el = Math.round(20 + 50 * flat);
      } else {
        S.params.az = d.az;
        S.params.el = d.el;
      }
      paintSlider(ctl.az);
      paintSlider(ctl.el);
    }
    // the pin keeps its true position, even outside the picture: beams start there
    S.lightX = clamp(d.rawX, -0.6, 1.6);
    S.lightY = clamp(d.rawY, -0.6, 1.6);
    if (typeof S.lightX0 !== "number") {
      S.lightX0 = S.lightX;
      S.lightY0 = S.lightY;
    }
    scheduleSaveState();
    onParamChange("az", alsoAim ? false : true);
    var outside = S.lightX < 0 || S.lightX > 1 || S.lightY < 0 || S.lightY > 1;
    setStatus(
      "光源放在 " + Math.round(S.lightX * 100) + "% / " + Math.round(S.lightY * 100) + "%" +
        (outside ? "（画外，光柱从这里射入）" : "") +
        " · 拖着光环上的太阳转方向"
    );
  }

  var dialNode = null; // aiming moved to the picture; keep the block inert
  if (dialNode) {
    var dialDrag = false;
    function setFromDial(e) {
      var px = pointerX(e);
      var py = pointerY(e);
      if (px === null || py === null) return;
      var r = dialNode.getBoundingClientRect();
      if (!r || !r.width) return;
      var cx = r.left + r.width / 2;
      var cy = r.top + r.height / 2;
      var dx = px - cx;
      var dy = py - cy;
      var rad47 = 47;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (len > rad47) {
        dx = (dx / len) * rad47;
        dy = (dy / len) * rad47;
        len = rad47;
      }
      var el = Math.round((Math.acos(Math.min(1, len / rad47)) * 180) / Math.PI);
      var az = Math.round((Math.atan2(dx, -dy) * 180) / Math.PI);
      az = ((az % 360) + 360) % 360;
      if (az === S.params.az && el === S.params.el) return;
      S.params.az = az;
      S.params.el = clamp(el, 0, 90);
      paintSlider(ctl.az);
      paintSlider(ctl.el);
      paintDial();
      onParamChange("az", false);
    }
    dialNode.addEventListener("pointerdown", function (e) {
      dialDrag = true;
      document.addEventListener("pointermove", function onDialMove(ev) {
        if (dialDrag) setFromDial(ev);
      });
      document.addEventListener("pointerup", function onDialUp(ev) {
        if (!dialDrag) return;
        dialDrag = false;
        setFromDial(ev);
        onParamChange("az", true);
      });
      setFromDial(e);
      if (e.preventDefault) e.preventDefault();
    });
  }

  /**
   * The picture is the light control:
   *   click            → drop the lamp here (inside or outside the frame)
   *   drag             → aim the lamp: the cone follows the pointer
   * The dial was removed because reading an angle off a knob is harder than
   * pointing at where the light should go.
   */
  /**
   * The picture is the light control:
   *   click            → drop the lamp here (inside or outside the frame)
   *   grab the pin     → spin it: the azimuth follows the hand 1:1
   *   drag elsewhere   → place the lamp there and aim it from the pointer
   */
  /**
   * Dragging on the picture is a "scrub" control, not a pointing gesture:
   *   click           → drop the lamp here
   *   drag sideways   → turn the lamp (0.7° per pixel, no jump, no grabbing)
   *   drag up/down    → tilt the lamp (0.35° per pixel)
   *
   * While dragging only the cone and the numbers are repainted; the picture is
   * re-rendered at most every 90 ms, which is what removed the stutter.
   */
  /**
   * The ring is the light control: a dotted circle around the subject with a
   * "sun" you drag. Grabbing the sun turns the light 1:1 with your hand — no
   * jump at the start, no grabbing a tiny target, and while dragging only the
   * ring and the cone are repainted (the photo re-renders at most every 90 ms),
   * which is what makes it feel smooth.
   *
   * Clicking anywhere else still drops the lamp there (position ≠ direction).
   */
  // 点画面 = 放灯（球已删除，位置回到画面上直接点）
  (dom.previewWrap || dom.preview).addEventListener("pointerdown", function (e) {
    if (!S.src) return;
    var px0 = pointerX(e);
    var py0 = pointerY(e);
    var r0 = dom.preview.getBoundingClientRect();
    if (!r0 || !r0.width) return;
    var wr0 = dom.previewWrap ? dom.previewWrap.getBoundingClientRect() : r0;
    var ring = aimRingGeom(r0, wr0);
    var ringX = r0.left + ring.cxN * r0.width;
    var ringY = r0.top + ring.cyN * r0.height;
    var a0rad = ((S.params.az + 180) * Math.PI) / 180;
    var el0rad = (Math.max(1, Math.min(89, S.params.el)) * Math.PI) / 180;
    var dotR = ring.r * Math.max(0.06, Math.cos(el0rad));
    var dotX = ringX + Math.sin(a0rad) * dotR;
    var dotY = ringY - Math.cos(a0rad) * dotR;
    // the sun-on-the-ring drag is retired together with the ring; the sphere
    // widget is the single place to turn the head
    var spin = false;
    lightDrag = true;
    S.dragging = true;
    // pick the tier once: half resolution only if the last *full* render was slow
    S.dragFast = !!(S.bigDoc && (S.lastFullMs || S.lastMs || 0) > 90);
    var az0 = S.params.az;
    var lastAngle = Math.atan2(px0 - ringX, -(py0 - ringY));
    var turned = 0; // accumulated turn in radians, unwrapped
    var previewAt = 0;
    var startEvent = e;

    function onMoveEv(ev) {
      if (!lightDrag || !spin) return;
      var px = pointerX(ev);
      var py = pointerY(ev);
      if (px === null || py === null) return;
      // 3D sphere mapping: angle around the ring = 转角, distance from the
      // centre = 俯仰 (centre = overhead, ring = flat)
      var nx = (px - ringX) / Math.max(1, ring.r);
      var ny = (py - ringY) / Math.max(1, ring.r);
      var dist = Math.sqrt(nx * nx + ny * ny);
      if (dist > 1) { nx /= dist; ny /= dist; dist = 1; }
      var azDeg = Math.round((Math.atan2(nx, -ny) * 180) / Math.PI + 180);
      azDeg = ((azDeg % 360) + 360) % 360;
      var elDeg = Math.max(1, Math.min(89, Math.round(90 * (1 - dist))));
      if (azDeg === S.params.az && elDeg === S.params.el) return;
      S.params.az = azDeg;
      S.params.el = elDeg;
      paintSlider(ctl.az);
      paintSlider(ctl.el);
      paintDirPad();
      var now = Date.now();
      if (now - previewAt > 90) {
        previewAt = now;
        onParamChange("az", false);
      }
    }
    function up() {
      if (!lightDrag) return;
      lightDrag = false;
      S.dragging = false;
      S.fastDrag = false;
      document.removeEventListener("pointermove", onMoveEv);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      if (spin) {
        onParamChange("az", true);
        setStatus("光从 " + Math.round(S.params.az) + "° 来（拖着太阳绕圈，点图可换灯的位置）");
      } else {
        setLightFromEvent(startEvent);
      }
    }
    document.addEventListener("pointermove", onMoveEv);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    if (e.preventDefault) e.preventDefault();
  });

  // the tag toggles before/after instead of stealing the drag gesture
  if (dom.btnCanvas) {
    dom.btnCanvas.addEventListener("click", function () {
      if (!S.src) {
        setStatus("请先打开一个文档", "err");
        return;
      }
      toggleCanvasPreview();
    });
  }
  if (dom.btnZoom) {
    dom.btnZoom.addEventListener("click", function () {
      setZoom(!S.zoomed);
    });
  }

  dom.previewTag.addEventListener("click", function () {
    if (!S.beforeURL) return;
    S.showBefore = !S.showBefore;
    dom.preview.src = S.showBefore ? S.beforeURL : S.afterURL;
    dom.previewTag.textContent = S.showBefore ? "看打光后" : "对比原图";
    dom.previewTag.className = "preview-tag" + (S.showBefore ? " on" : "");
  });

  if (!imaging) setStatus("该版本 Photoshop 不支持 Imaging API（需要 24.4 及以上）", "err");
  else setStatus("就绪");
}

/**
 * Poll for document changes.
 *
 * UXP does not deliver the "open" notification reliably when a file is opened
 * while the panel is already up, so the panel watches the active document id
 * (cheaply) and refreshes when it changes.
 */
function maybeAdoptDroppedNormal(d) {
  if (!S.awaitingNormalLayer || !d) return;
  var ls = null;
  try {
    ls = d.layers;
  } catch (e) {
    return;
  }
  if (!ls || ls.length < 2) return;
  var top = ls[0];
  var name = (top && top.name) || "";
  if (/^背景$|^Background$/i.test(name) || /Relight/.test(name)) return;
  S.awaitingNormalLayer = false;
  setStatus("检测到新图层「" + name + "」，正在当作法线使用…");
  loadDepthFromLayer();
}

function startDocWatch() {
  if (S.watchTimer) return;
  S.watchTimer = setInterval(function () {
    // never follow a document that a long operation opened behind our back
    if (S.busy || S.suppressWatch) return;
    var d = activeDoc();
    maybeAdoptDroppedNormal(d);
    // while there is no subject mask yet, keep looking for a layer mask the user
    // adds after the panel loaded (cheap: one small read every ~6 s)
    if (!S.subject && !S.autoSelBusy) {
      S.watchTick = (S.watchTick || 0) + 1;
      if (S.watchTick % 5 === 0) autoAdoptSelection(d);
    }
    // pick up a self-test request while the panel is already open
    S.testTick = (S.testTick || 0) + 1;
    if (!S.busy && !S.selfTesting && S.testTick % 5 === 0) {
      S.selfTesting = true;
      runSelfTestIfAsked().then(function () {
        S.selfTesting = false;
      }, function () {
        S.selfTesting = false;
      });
    }
    var key = "";
    if (d) {
      var size = docSize(d);
      key = d.id + ":" + size.w + "x" + size.h;
    }
    if (key !== S.docKey) {
      S.docKey = key;
      refreshSource(true);
    }
  }, 1200);
}

function stopDocWatch() {
  if (!S.watchTimer) return;
  clearInterval(S.watchTimer);
  S.watchTimer = 0;
}

function addNotifications() {
  if (S.listening) return;
  try {
    action.addNotificationListener(
      [{ event: "historyStateChanged" }, { event: "open" }, { event: "close" }, { event: "select" }],
      onNotify
    );
    S.listening = true;
  } catch (e) {
    /* notifications are a nicety, not a requirement */
  }
}

function removeNotifications() {
  if (!S.listening) return;
  try {
    action.removeNotificationListener(
      [{ event: "historyStateChanged" }, { event: "open" }, { event: "close" }, { event: "select" }],
      onNotify
    );
  } catch (e) {
    /* ignore */
  }
  S.listening = false;
}

function onShow() {
  // A throw anywhere in here used to leave the panel stuck on "没有可预览的文档"
  // with no clue; log every step so the log file names the failing one.
  function step(name, fn) {
    try {
      fn();
    } catch (e) {
      // log and carry on: one broken step must not take the whole panel down
      previewLog("BOOT STEP FAILED [" + name + "]: " + errText(e) + " | " + (e && e.stack || ""));
      try {
        setStatus("面板初始化「" + name + "」失败：" + errText(e), "err");
      } catch (e2) {}
    }
  }
  try {
    step("setupUi", setupUi);
    step("addNotifications", addNotifications);
    step("startDocWatch", startDocWatch);
    step("cleanTempFiles", function () { cleanTempFiles({}); });
    step("refreshSource", function () { refreshSource(true); });
    step("checkBuildFreshness", checkBuildFreshness);
    setTimeout(function () {
      runSelfTestIfAsked();
    }, 1200);
  } catch (eBoot) {
    previewLog("BOOT ABORTED: " + errText(eBoot) + " | " + (eBoot && eBoot.stack || ""));
  }
}

// global hooks: any stray error (also inside async drawing) lands in the log
try {
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("error", function (ev) {
      previewLog("WINDOW ERROR: " + (ev && ev.message) + " @ " + (ev && ev.filename) + ":" + (ev && ev.lineno));
    });
    window.addEventListener("unhandledrejection", function (ev) {
      previewLog("UNHANDLED REJECTION: " + errText(ev && ev.reason));
    });
  }
} catch (eHooks) {}

function onHide() {
  removeNotifications();
  stopDocWatch();
  if (S.timer) {
    clearTimeout(S.timer);
    S.timer = 0;
  }
  if (S.pending) {
    clearTimeout(S.pending);
    S.pending = 0;
  }
}

/* ------------------------------------------------------------------ *
 * entry point
 * ------------------------------------------------------------------ */

require("uxp").entrypoints.setup({
  panels: {
    "relight.panel": {
      show: function () {
        onShow();
      },
      hide: function () {
        onHide();
      },
      destroy: function () {
        onHide();
      }
    }
  }
});
