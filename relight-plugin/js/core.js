/*
 * Relight core — pure image math, no Photoshop / UXP dependency.
 *
 * Works on 8-bit chunky sRGB buffers (Uint8Array / Uint8ClampedArray) with
 * 3 or 4 components per pixel (RGB / RGBA). Synchronous and deterministic so it
 * can be unit-tested in plain Node.
 *
 * How the relight works
 * ---------------------
 * A flat 2D image has no geometry, so we reconstruct a pseudo-normal map with a
 * closed-form shape-from-shading step:
 *
 *   1. sRGB -> linear luminance, then blur it. The blurred copy is the "form"
 *      (broad shape of the subject); what is left over is albedo/texture detail.
 *   2. Normalise the form into a shading estimate S in 0..1 (percentile based,
 *      so it adapts to exposure and contrast). For a Lambertian surface
 *      S = N.L0, i.e. S is the cosine of the angle between the surface normal
 *      and the *original* light L0.
 *   3. That fixes the angle but not the direction of that tilt. The image
 *      gradient supplies it: brightness increases toward the lit side, so the
 *      surface normal leans away from the gradient, inside the cone of
 *      half-angle acos(S) around L0. That yields a unit normal
 *
 *          N = cos(theta) * L0 + sin(theta) * V,   theta = acos(S)
 *
 *      where V is the screen gradient projected perpendicular to L0.
 *   4. Relight by dividing out the old shading and applying the new one:
 *
 *          mult = (ambient + intensity * N.L1) / (ambient + intensity * N.L0)
 *
 *      With L1 == L0 the multiplier is exactly 1 and the image is untouched,
 *      which is what makes the tool predictable.
 *   5. Add an optional Blinn specular sheen, the colour temperature and
 *      exposure of the new light, then encode back to sRGB.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.RelightCore = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * colour
   * ------------------------------------------------------------------ */

  var SRGB_TO_LIN = new Float32Array(256);
  (function () {
    for (var i = 0; i < 256; i++) {
      var c = i / 255;
      SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }
  })();

  var ENC_N = 2048;
  var ENC_MAX = 2.0;
  var LIN_TO_SRGB = new Float32Array(ENC_N + 2);
  (function () {
    for (var i = 0; i <= ENC_N + 1; i++) {
      var v = (i / ENC_N) * ENC_MAX;
      var s = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
      LIN_TO_SRGB[i] = clamp01(s) * 255;
    }
  })();
  var ENC_STEP = ENC_N / ENC_MAX;

  function clamp01(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function numOr(v, fallback) {
    return typeof v === "number" && isFinite(v) ? v : fallback;
  }

  function encodeLinear(v) {
    if (v <= 0) return 0;
    if (v >= ENC_MAX) return 255;
    var x = v * ENC_STEP;
    var i0 = x | 0;
    var f = x - i0;
    var a = LIN_TO_SRGB[i0];
    var b = LIN_TO_SRGB[i0 + 1];
    var r = (a + (b - a) * f + 0.5) | 0;
    return r > 255 ? 255 : r;
  }

  var LUMA_R = 0.2126;
  var LUMA_G = 0.7152;
  var LUMA_B = 0.0722;

  /* ------------------------------------------------------------------ *
   * tuning
   * ------------------------------------------------------------------ */

  var SPEC_GAIN = 0.55;  // additive specular energy at 100%
  var RATIO_MAX = 1.25;  // a bigger swing repaints the picture instead of relighting it


  var RATIO_MIN = 0.8;   // and the other end: a 3x swing repaints the texture
  var FLAT_RANGE = 0.004; // luminance range below which we call the image flat

  /* ------------------------------------------------------------------ *
   * buffers
   * ------------------------------------------------------------------ */

  /** Linear luminance of every pixel. `comps` is 3 or 4. */
  function luminance(data, w, h, comps) {
    var n = w * h;
    var out = new Float32Array(n);
    var p = 0;
    for (var i = 0; i < n; i++) {
      out[i] =
        LUMA_R * SRGB_TO_LIN[data[p]] +
        LUMA_G * SRGB_TO_LIN[data[p + 1]] +
        LUMA_B * SRGB_TO_LIN[data[p + 2]];
      p += comps;
    }
    return out;
  }

  /** Box-average downscale of a luminance buffer. */
  function downscaleLum(lum, w, h, tw, th) {
    var out = new Float32Array(tw * th);
    for (var y = 0; y < th; y++) {
      var y0 = (y * h / th) | 0;
      var y1 = Math.min(h, Math.max(y0 + 1, ((y + 1) * h / th) | 0));
      for (var x = 0; x < tw; x++) {
        var x0 = (x * w / tw) | 0;
        var x1 = Math.min(w, Math.max(x0 + 1, ((x + 1) * w / tw) | 0));
        var sum = 0;
        var cnt = 0;
        for (var yy = y0; yy < y1; yy++) {
          var row = yy * w;
          for (var xx = x0; xx < x1; xx++) {
            sum += lum[row + xx];
            cnt++;
          }
        }
        out[y * tw + x] = cnt ? sum / cnt : 0;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * blur
   * ------------------------------------------------------------------ */

  function boxH(src, dst, w, h, r) {
    var inv = 1 / (2 * r + 1);
    for (var y = 0; y < h; y++) {
      var row = y * w;
      var sum = 0;
      var x;
      for (x = -r; x <= r; x++) {
        sum += src[row + (x < 0 ? 0 : x >= w ? w - 1 : x)];
      }
      dst[row] = sum * inv;
      for (x = 1; x < w; x++) {
        var addI = x + r;
        var subI = x - r - 1;
        sum += src[row + (addI >= w ? w - 1 : addI)];
        sum -= src[row + (subI < 0 ? 0 : subI)];
        dst[row + x] = sum * inv;
      }
    }
  }

  function boxV(src, dst, w, h, r) {
    var inv = 1 / (2 * r + 1);
    for (var x = 0; x < w; x++) {
      var sum = 0;
      var y;
      for (y = -r; y <= r; y++) {
        sum += src[(y < 0 ? 0 : y >= h ? h - 1 : y) * w + x];
      }
      dst[x] = sum * inv;
      for (y = 1; y < h; y++) {
        var addI = y + r;
        var subI = y - r - 1;
        sum += src[(addI >= h ? h - 1 : addI) * w + x];
        sum -= src[(subI < 0 ? 0 : subI) * w + x];
        dst[y * w + x] = sum * inv;
      }
    }
    return dst;
  }

  /** Approximate gaussian (3 box iterations). Does not modify `src`. */
  function blur(src, w, h, radius) {
    var r = Math.round(radius);
    if (r < 1) return new Float32Array(src);
    var a = new Float32Array(src);
    var b = new Float32Array(src.length);
    var rr = Math.max(1, Math.round(r * 0.6));
    for (var it = 0; it < 3; it++) {
      boxH(a, b, w, h, rr);
      boxV(b, a, w, h, rr);
    }
    return a;
  }

  /** Low / high percentile of a float buffer (256 bin histogram). */
  function percentiles(arr, loP, hiP) {
    var n = arr.length;
    var min = Infinity;
    var max = -Infinity;
    var i;
    for (i = 0; i < n; i++) {
      var v = arr[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!(max > min)) return [min, max];
    var bins = new Uint32Array(256);
    var scale = 255 / (max - min);
    for (i = 0; i < n; i++) {
      bins[((arr[i] - min) * scale) | 0]++;
    }
    var loCount = Math.max(0, Math.floor(n * loP));
    var hiCount = Math.max(0, Math.floor(n * hiP));
    var acc = 0;
    var lo = min;
    var hi = max;
    var gotLo = false;
    for (i = 0; i < 256; i++) {
      acc += bins[i];
      if (!gotLo && acc >= loCount) {
        lo = min + i / scale;
        gotLo = true;
      }
      if (acc >= hiCount) {
        hi = min + i / scale;
        break;
      }
    }
    return [lo, hi];
  }

  /* ------------------------------------------------------------------ *
   * light plumbing
   * ------------------------------------------------------------------ */

  function dirFromAzEl(azDeg, elDeg, headZ) {
    var az = (azDeg * Math.PI) / 180;
    var el = (elDeg * Math.PI) / 180;
    var x = Math.sin(az) * Math.cos(el);
    var y = -Math.cos(az) * Math.cos(el);
    var z = Math.sin(el);
    var hz = numOr(headZ, 0);
    if (hz !== 0) {
      z += hz * 1.25;
      var l = Math.sqrt(x * x + y * y + z * z) || 1;
      x /= l;
      y /= l;
      z /= l;
    }
    return [x, y, z];
  }

  /** Kelvin -> nominal light RGB in 0..1 (Tanner Helland fit). */
  function kelvinRGB(K) {
    K = clamp(numOr(K, 5600), 800, 40000);
    var t = K / 100;
    var r;
    var g;
    var b;
    if (t <= 66) {
      r = 255;
      g = 99.4708025861 * Math.log(t) - 161.1195681661;
    } else {
      r = 329.698727446 * Math.pow(t - 60, -0.1332047592);
      g = 288.1221695283 * Math.pow(t - 60, -0.0755148492);
    }
    if (t >= 66) b = 255;
    else if (t <= 19) b = 0;
    else b = 138.5177312231 * Math.log(t - 10) - 305.0447927307;
    return [clamp(r, 0, 255) / 255, clamp(g, 0, 255) / 255, clamp(b, 0, 255) / 255];
  }

  // 5600K is treated as "no colour shift": the default has to leave the picture
  // exactly as it is, otherwise the panel would tint every image on open.
  var WB_NEUTRAL = 5600;
  var WB_REF = kelvinRGB(WB_NEUTRAL);

  /** Chromaticity of the new light, normalised to unit luminance. */
  /** A fully saturated colour at `deg` on the hue wheel. */
  function hueColour(deg, sat) {
    var h = (numOr(deg, 0) % 360) / 60;
    var s = clamp(numOr(sat, 0.55), 0, 1);
    var c = s;
    var x = c * (1 - Math.abs((h % 2) - 1));
    var r = 0;
    var g = 0;
    var b = 0;
    if (h < 1) { r = c; g = x; }
    else if (h < 2) { r = x; g = c; }
    else if (h < 3) { g = c; b = x; }
    else if (h < 4) { g = x; b = c; }
    else if (h < 5) { r = x; b = c; }
    else { r = c; b = x; }
    var m = 0.5 - c / 2;
    return [r + m, g + m, b + m];
  }

  /** Rotate an RGB triple's hue by `deg` (deg = 0 returns it unchanged). */
  function rotateHue(rgb, deg) {
    var d = numOr(deg, 0);
    if (!d) return rgb;
    var r = rgb[0];
    var g = rgb[1];
    var b = rgb[2];
    var max = Math.max(r, g, b);
    var min = Math.min(r, g, b);
    var l = (max + min) / 2;
    var s = max - min;
    if (s < 1e-6) return rgb;
    var h;
    if (max === r) h = ((g - b) / s + 6) % 6;
    else if (max === g) h = (b - r) / s + 2;
    else h = (r - g) / s + 4;
    h = h / 6 + d / 360;
    h = h - Math.floor(h);
    var c2 = 1 - Math.abs(2 * l - 1);
    var sat = c2 < 1e-6 ? 0 : ((max - min) / c2);
    var hh = h * 6;
    var x = c2 * (1 - Math.abs((hh % 2) - 1));
    var rr = 0;
    var gg = 0;
    var bb = 0;
    if (hh < 1) { rr = c2; gg = x; }
    else if (hh < 2) { rr = x; gg = c2; }
    else if (hh < 3) { gg = c2; bb = x; }
    else if (hh < 4) { gg = x; bb = c2; }
    else if (hh < 5) { rr = x; bb = c2; }
    else { rr = c2; bb = x; }
    var m = l - c2 / 2;
    return [rr + m, gg + m, bb + m];
  }

  function tintVector(tempK, tintScore, hueDeg) {
    var probe = kelvinRGB(tempK);
    var c = [
      probe[0] / WB_REF[0],
      probe[1] / WB_REF[1],
      probe[2] / WB_REF[2]
    ];
    var y = LUMA_R * c[0] + LUMA_G * c[1] + LUMA_B * c[2];
    if (y > 1e-4) {
      c[0] /= y;
      c[1] /= y;
      c[2] /= y;
    }
    for (var i = 0; i < 3; i++) c[i] = 1 + (c[i] - 1) * 0.75;

    var t = clamp(numOr(tintScore, 0), -100, 100) / 100;
    c[1] *= 1 + t * 0.18;

    y = LUMA_R * c[0] + LUMA_G * c[1] + LUMA_B * c[2];
    if (y > 1e-4) {
      c[0] /= y;
      c[1] /= y;
      c[2] /= y;
    }
    // 色相：直接把滤镜换成该色相的颜色（0 = 关，保持恒等）。色温仍然参与，
    // 两者的界限是"色相不为 0 时以色相为主"。
    var hueAmt = clamp(numOr(hueDeg, 0), 0, 360);
    if (hueAmt > 0.5) {
      var hc = hueColour(hueAmt, 0.55);
      var yh = LUMA_R * hc[0] + LUMA_G * hc[1] + LUMA_B * hc[2];
      if (yh > 1e-4) {
        hc[0] /= yh;
        hc[1] /= yh;
        hc[2] /= yh;
      }
      for (var hi2 = 0; hi2 < 3; hi2++) c[hi2] = 1 + (hc[hi2] - 1) * 0.9;
    }
    return [clamp(c[0], 0.45, 1.9), clamp(c[1], 0.45, 1.9), clamp(c[2], 0.45, 1.9)];
  }

  /**
   * Render context. `w`/`h` are the size of the light map; the blur radius
   * scales with them so a small preview matches the full resolution render.
   */
  /**
   * Where the lamp head points: from the lamp towards the frame, rotated by the
   * dial. The lamp itself never moves, only this vector does.
   */
  /**
   * Where the lamp head points.
   *
   * `az/el` describe where the light comes FROM (0° = from above). The head
   * therefore points the opposite way, into the scene: rays travel along
   * (−sin az·cos el, +cos az·cos el) in screen space (y down). A lamp placed
   * outside the frame is pulled slightly towards the middle so it still lights
   * the subject.
   */
  function lampAimFor(lx, ly, azDeg, elDeg, headZ) {
    var a = (azDeg * Math.PI) / 180;
    var e = (elDeg * Math.PI) / 180;
    var ce = Math.cos(e);
    var ax = -Math.sin(a) * ce;
    var ay = Math.cos(a) * ce;
    // headZ tilts the head along the depth axis: +1 toward the viewer (frontal
    // light), −1 away from it (light from behind → rim / back light)
    // keep the head inside the scene: at +100% the old formula pushed the aim
    // straight out of the frame, which made the whole light vanish (flat layer)
    var az2 = -Math.sin(e) * 0.6 + clamp(numOr(headZ, 0), -1, 1) * 0.95;
    az2 = az2 < -0.85 ? -0.85 : az2 > 0.3 ? 0.3 : az2;
    // no "pull toward the subject": the panel draws the yellow fan straight from
    // az, so bending the aim made the light land outside its own guide — which is
    // exactly what "光不在扇形里 / 没有光" looked like with a narrow cone.
    var tx = 0.5 - lx;
    var ty = 0.5 - ly;
    var tl = Math.sqrt(tx * tx + ty * ty) || 1e-6;
    var pull = 0;
    ax = ax * (1 - pull) + (tx / tl) * pull;
    ay = ay * (1 - pull) + (ty / tl) * pull;
    var len = Math.sqrt(ax * ax + ay * ay + az2 * az2) || 1;
    return [ax / len, ay / len, az2 / len];
  }

  function prepare(params, w, h) {
    var p = params || {};
    var structure = clamp(numOr(p.structure, 50), 0, 100);
    var relief = clamp(numOr(p.relief, 100), 0, 300) / 100;

    var s = structure / 100;
    // 材质感 also decides how crisp the shading is: soft/diffuse at 0, tight at
    // 100. Otherwise the slider only moved the highlight and read as dead.
    var matFeelR = clamp(numOr(p.material, 60) / 100, 0, 1);
    var radius = 1 + Math.pow(s, 1.5) * 0.09 * Math.min(w, h) * (1.35 - 0.7 * matFeelR);

    var az = numOr(p.az, 315);
    var el = clamp(numOr(p.el, 40), 1, 89);
    var az0 = numOr(p.az0, az);
    var el0 = clamp(numOr(p.el0, el), 1, 89);

    // headZ tilts the lamp head along the depth axis. It is applied to the light
    // direction (not just to the cone), so it can put the light behind the
    // subject — a real back light instead of a rim overlay.
    var headZ = clamp(numOr(p.headZ, 0), -1, 1);
    var L = dirFromAzEl(az, el);
    if (headZ !== 0) {
      L = [L[0], L[1], L[2] + headZ * 1.25];
      var lz = Math.sqrt(L[0] * L[0] + L[1] * L[1] + L[2] * L[2]) || 1;
      L = [L[0] / lz, L[1] / lz, L[2] / lz];
    }
    var L0 = dirFromAzEl(az0, el0);
    // The on-image fan (「灯头转角」/「灯头仰角」) is the control: the light must
    // come from the direction the fan points at, not from the opposite side.
    // dirFromAzEl returns the opposite of the fan direction, so flip x/y here —
    // both for the new light and for the reference, which keeps identity.
    // (removed) L used to be flipped here so that "光来向 = 扇形方向". That made
    // the lit side face away from the lamp: the user's report was "lamp on the
    // right, fan to the left, but the LEFT side lights up". L points toward the
    // light again, which is what N·L means.
    void 0;

    var hx = L[0];
    var hy = L[1];
    var hz = L[2] + 1;
    var hl = Math.sqrt(hx * hx + hy * hy + hz * hz);
    hx /= hl;
    hy /= hl;
    hz /= hl;

    var h0x = L0[0];
    var h0y = L0[1];
    var h0z = L0[2] + 1;
    var h0l = Math.sqrt(h0x * h0x + h0y * h0y + h0z * h0z);
    h0x /= h0l;
    h0y /= h0l;
    h0z /= h0l;

    // angle between the light the photo came with and the one being dialled in:
    // effects that only make sense *after* a light change (cast shadow) fade in
    // with it, so the identity stays exact
    var lxPos = numOr(p.lightX, NaN);
    var lyPos = numOr(p.lightY, NaN);
    if (!isFinite(lxPos) || !isFinite(lyPos)) {
      // a fixed default: inside the upper-left of the frame. The dial must never
      // be able to move the source, so this is a constant, not a projection.
      lxPos = 0.5;
      lyPos = 0.18;
    }

    // 锥体瞄准"主体重心"：没有蒙版时退回画面中心
    var aimU = 0.5;
    var aimV = 0.55;
    (function () {
      var m = params && params.subjectMask;
      if (!m || !m.data || !m.w || !m.h) return;
      var sx2 = 0;
      var sy2 = 0;
      var sw2 = 0;
      for (var yy = 0; yy < m.h; yy++) {
        var row = yy * m.w;
        for (var xx = 0; xx < m.w; xx++) {
          var v = m.data[row + xx];
          if (v > 0.35) { sx2 += xx * v; sy2 += yy * v; sw2 += v; }
        }
      }
      if (sw2 > 1) {
        aimU = sx2 / sw2 / m.w;
        aimV = sy2 / sw2 / m.h;
      }
    })();

    var dotL = L[0] * L0[0] + L[1] * L0[1] + L[2] * L0[2];
    dotL = dotL < -1 ? -1 : dotL > 1 ? 1 : dotL;
    var turn = (Math.acos(dotL) * 180) / Math.PI;

    return {
      radius: radius,
      L: L,
      L0: L0,
      H: [hx, hy, hz],
      H0: [h0x, h0y, h0z],
      // the 强度 slider goes to 400%, so clamping at 2 silently capped it
      intensity: clamp(numOr(p.intensity, 1), 0, 4),
      ambient: clamp(numOr(p.ambient, 0.35), 0, 1),
      relief: relief,
      specular: clamp(numOr(p.specular, 0), 0, 100) / 100,
      // 强度 enlarges the ratio band too, otherwise 215% and 400% both clamp to
      // the same ceiling and the slider looks dead in 倍率 mode
      ratioMin: clamp(
        numOr(p.ratioMin, 1 / (1 + 0.6 * Math.pow(Math.max(relief, 1e-4), 0.6))) *
          (1 - (clamp(numOr(p.intensity, 1), 0, 4) - 1) * 0.22),
        0.05,
        1
      ),
      ratioMax: clamp(
        numOr(p.ratioMax, 1 + 0.6 * Math.pow(Math.max(relief, 1e-4), 0.6)) *
          (1 + (clamp(numOr(p.intensity, 1), 0, 4) - 1) * 0.3),
        1,
        6
      ),
      ratioSoft: numOr(p.ratioSoft, 1),
      subjectOnly: clamp(numOr(p.subjectOnly, 0), 0, 1),
      subjectMask: p.subjectMask || null,
      maskFeather: clamp(numOr(p.maskFeather, 0.35), 0, 1),
      tyndall: clamp(numOr(p.tyndall, 0), 0, 1),
      // 材质感 = how closely the shading follows the normal map's micro geometry
      // (0 = smooth/plastic, 100 = every ridge shows). It used to be a highlight
      // tightness knob, which read as "nothing happened".
      softFine: numOr(p.softFine, 0.15 + 1.25 * clamp(numOr(p.material, 60) / 100, 0, 1)),
      softOpacity: clamp(numOr(p.softOpacity, 0.75), 0, 1),
      softGain: clamp(numOr(p.softGain, 0.6), 0.05, 3),
      beamCount: clamp(numOr(p.beamCount, 3), 1, 12),
      hazeMap: p.hazeMap || null,
      hazeStrength: clamp(numOr(p.hazeStrength, 0.6), 0, 1),
      lightX: 0.5,
      lightY: 0.5,
      lightTurn: turn,
      lightX0: isFinite(numOr(p.lightX0, NaN)) ? numOr(p.lightX0, NaN) : lxPos,
      lightY0: isFinite(numOr(p.lightY0, NaN)) ? numOr(p.lightY0, NaN) : lyPos,
      pointLight: p.pointLight !== false,
      lampHeight: numOr(p.lampHeight, 0.85),
      // 光照范围只改边界软硬：核心方向性固定，过渡带宽度随范围变
      corePow: 2.2,
      headZ: headZ,
      rim: clamp(numOr(p.rim, 0), 0, 1),
      softW: clamp(numOr(p.coneDeg, 50) / 100, 0, 1),
      // 光束张角：锥形张角（度），边缘柔和过渡，锥外只留溢光
      rimDir: [Math.sin((numOr(p.az, 0) * Math.PI) / 180), -Math.cos((numOr(p.az, 0) * Math.PI) / 180)],
      // the shafts read this value, so it must survive into prep
      beamCone: clamp(numOr(p.beamCone, 60), 5, 120),
      // squeezing the same light into a narrower cone has to make it brighter
      // (that is what a snoot/spot does); 60° is the neutral reference
      // a *mild* concentration: 0.55 exponent made 15° about 2.5x brighter than
      // 60°, which read as "widening the cone kills the light"
      beamFocus: (function (c) {
        var cc = Math.max(4, Math.min(150, numOr(c, 60)));
        // both sides get a little help: narrow cones concentrate, wide ones are
        // the case where "widening killed the light" was reported
        var f = Math.pow(60 / cc, 0.18);
        return f > 1.3 ? 1.3 : f < 1 ? 1 : f;
      })(p.beamCone === undefined ? 60 : p.beamCone),
      coneCos: Math.cos((clamp(numOr(p.beamCone, 60), 5, 170) * Math.PI) / 180),
      // the same axis the guide is drawn with: atan2(cos az, -sin az)
      // the fan points from the lamp towards the subject: with a point lamp there
      // is no separate "head aim", so this replaces the old az-derived axis
      sectorAxis: (function () {
        var dx = 0.5 - lxPos;
        var dy = 0.55 - lyPos;
        var len = Math.sqrt(dx * dx + dy * dy) || 1e-6;
        return [dx / len, dy / len];
      })(),
      sectorHalf: (clamp(numOr(p.beamCone, 60), 5, 120) / 2) * (Math.PI / 180),
      sectorGeo: (function () {
        var cone = clamp(numOr(p.beamCone, 60), 5, 120);
        var ddx = 0.5 - lxPos;
        var ddy = 0.55 - lyPos;
        var axis2 = Math.atan2(ddy, ddx);
        return shaftTrapezoid({ axis: axis2, coneDeg: cone, len: 0.85, near: 0.05 + (cone / 150) * 0.06 });
      })(),
      sectorCos: Math.cos((clamp(numOr(p.beamCone, 60), 5, 120) / 2) * (Math.PI / 180)),
      sectorCosOuter: Math.cos((clamp(numOr(p.beamCone, 60), 5, 120) / 2) * 1.25 * (Math.PI / 180)),
      coneOuterCos: Math.cos((Math.min(178, clamp(numOr(p.beamCone, 60), 5, 170) * 1.25) * Math.PI) / 180),
      spill: clamp(numOr(p.spill, 0.35), 0, 1),
      // ---- 三维点光源（B+B2 模型）----
      // 灯 = (x, y, z)：x/y 是点画面的位置，z 是景深（前后滑杆），没有"朝向"。
      // 光的方向由"每像素指向灯"决定；扇形的轴 = 灯指向主体中心。
      // 0 % = a normal working distance in front of the subject; the slider moves
      // the lamp from almost in-plane (grazing) to well in front (frontal).
      // A raw 0 would put the lamp *inside* the picture plane and light nothing.
      // 灯离主体足够远时，光线近似平行（像太阳）：方向不再逐像素变化
      farDir: (function () {
        var dx = 0.5 - lxPos;
        var dy = 0.55 - lyPos;
        var len = Math.sqrt(dx * dx + dy * dy);
        return len > 1.2 ? [dx / len, dy / len] : null;
      })(),
      // 负值必须真的走到画面**后面**，否则"景深 后"永远只是"离画面更近"
      // −100% → −0.45×画幅（在主体后）；0 → +0.55（正常距离）；+100% → +1.4
      lampZ: (0.55 + 0.85 * clamp(numOr(p.headZ, 0), -1, 1)) * Math.min(w, h),
      lampZ0: 0.55 * Math.min(w, h),
      aimU: aimU,
      aimV: aimV,
      fanAxis: (function () {
        var dx = 0.5 - lxPos;
        var dy = 0.55 - lyPos;
        var len = Math.sqrt(dx * dx + dy * dy) || 1e-6;
        return [dx / len, dy / len];
      })(),
      lampAim: lampAimFor(lxPos, lyPos, az, el, p.headZ),
      lampAim0: lampAimFor(
        isFinite(numOr(p.lightX0, NaN)) ? numOr(p.lightX0, NaN) : lxPos,
        isFinite(numOr(p.lightY0, NaN)) ? numOr(p.lightY0, NaN) : lyPos,
        az0,
        el0,
        p.headZ
      ),
      lightX: lxPos,
      lightY: lyPos,
      // travel direction of the light in screen space (y down)
      beamAxis: Math.atan2(-L[1], -L[0]),
      shadow: clamp(numOr(p.shadow, 0), 0, 1),
      softMode: numOr(p.softMode, 0) ? 1 : 0,
      exposure: Math.pow(2, clamp(numOr(p.exposure, 0), -3, 3)),
      tint: tintVector(p.temp, p.tint, p.hue),
      // 材质感 0–100 → 0–1 (prepare 只复制已知字段，直接塞进 params 会被丢掉)
      materialStrength: clamp(numOr(p.material, 0), 0, 100) / 100,
      az: az,
      el: el,
      az0: az0,
      el0: el0
    };
  }

  /* ------------------------------------------------------------------ *
   * shading map
   * ------------------------------------------------------------------ */

  /**
   * Diffuse multiplier + specular term, computed at the resolution of `lum`.
   * `m` divides out the old light and applies the new one; `s` is the new
   * highlight.
   */
  /**
   * Compress a multiplier into a range without ever creating a plateau.
   *
   * Clamping to [min,max] leaves large flat areas whose borders show up as hard
   * bands across the picture. tanh in log space is monotonic, so the multiplier
   * keeps following the light everywhere, it just cannot run away.
   */
  function softRatio(r, lo, hi, amount) {
    if (!(r > 0)) return lo;
    var lim = Math.log(hi);
    var lmin = Math.log(lo);
    var v = Math.log(r);
    var span = lim;
    if (v >= 0) v = span * Math.tanh(v / span);
    else v = lmin * Math.tanh(v / lmin);
    if (amount && amount !== 1) v = v * amount;
    var out = Math.exp(v);
    if (out < lo) out = lo;
    else if (out > hi) out = hi;
    return out;
  }

  /**
   * "Where is there something in focus?"
   *
   * Bokeh and other smooth areas carry no form information worth relighting —
   * pushing light into them is exactly what makes a picture look painted. This
   * returns 0..1 per pixel from the local high-frequency energy (texture and
   * edges), so the relight can be limited to the parts that are actually sharp.
   */
  function focusMask(lum, w, h, structureRadius) {
    var n = w * h;
    var fine = blur(lum, w, h, 2);
    var hf = new Float32Array(n);
    for (var i = 0; i < n; i++) hf[i] = lum[i] - fine[i];
    var energy = new Float32Array(n);
    for (var j = 0; j < n; j++) energy[j] = hf[j] * hf[j];
    var spread = Math.max(4, Math.round(structureRadius * 2.5));
    energy = blur(energy, w, h, spread);
    // a second, wider pass lets textured areas (hair, fabric) cover the smooth
    // parts right next to them — a face inside a frame of hair, say — while the
    // far-away background stays untouched
    energy = blur(energy, w, h, Math.max(6, Math.round(structureRadius * 4)));
    var range = percentiles(energy, 0.05, 0.95);
    var lo = range[0];
    var span = range[1] - range[0];
    if (!(span > 1e-9)) {
      for (var k = 0; k < n; k++) energy[k] = 1;
      return energy;
    }
    var inv = 1 / span;
    for (var m = 0; m < n; m++) {
      var t = (energy[m] - lo) * inv;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      // smoothstep, so the transition is not a visible border
      energy[m] = t * t * (3 - 2 * t);
    }
    return energy;
  }

  /**
   * Tyndall / god-ray field.
   *
   * Screen-space volumetric light: bright areas (sky, windows, lamps) are
   * treated as emitters and smeared radially away from the light position with
   * a decay. Soft by nature, so it is computed at the light-map resolution and
   * added on top of the relight.
   */
  function tyndallField(lum, w, h, cx, cy, opts) {
    var o = opts || {};
    var n = w * h;
    var thr = numOr(o.threshold, 0.55);
    var steps = Math.max(8, Math.min(48, Math.round(numOr(o.steps, 24))));
    var decay = clamp(numOr(o.decay, 0.92), 0.3, 0.999);
    var spread = clamp(numOr(o.spread, 0.85), 0.1, 1.5);

    // emitter mask: only genuinely bright pixels cast rays
    var emit = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var v = lum[i];
      if (v <= thr) continue;
      var t = (v - thr) / Math.max(1e-6, 1 - thr);
      emit[i] = t * t;
    }

    var out = new Float32Array(n);
    var lx = cx * w;
    var ly = cy * h;
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var p = y * w + x;
        var dx = (lx - x) * spread;
        var dy = (ly - y) * spread;
        var acc = 0;
        var wsum = 0;
        var wgt = 1;
        for (var k = 0; k < steps; k++) {
          var f = (k + 1) / steps;
          var sx = Math.round(x + dx * f);
          var sy = Math.round(y + dy * f);
          if (sx < 0) sx = 0;
          else if (sx >= w) sx = w - 1;
          if (sy < 0) sy = 0;
          else if (sy >= h) sy = h - 1;
          acc += emit[sy * w + sx] * wgt;
          wsum += wgt;
          wgt *= decay;
        }
        out[p] = wsum > 0 ? acc / wsum : 0;
      }
    }
    // a little blur so the rays read as light, not as streaks
    return blur(out, w, h, Math.max(2, Math.round(Math.min(w, h) / 160)));
  }

  /**
   * Soft-light relight, the way retouchers do it.
   *
   * Instead of multiplying the picture by a ratio (which invites halos and
   * ghosting), a *greyscale lighting layer* is built from the normals —
   * ambient + sum(max(0, N·L)) over the enabled lights — optionally blurred,
   * and composited over the photo with the soft-light blend at some opacity.
   * That is how Ice Cream AI's second-light tool works, and it is far more
   * forgiving on real photographs.
   */
  /**
   * Build a slope field straight from a normal map.
   *
   * Encoding (the usual one, and what Ice Cream's model emits):
   *   R = (nx + 1) / 2 * 255, G = (ny + 1) / 2 * 255, B = (nz + 1) / 2 * 255
   * with +Y pointing *down* the screen (DirectX convention) — the same axis
   * direction the light dials use.
   */
  function fieldFromNormals(rgb, w, h, comps) {
    var n = w * h;
    var sx = new Float32Array(n);
    var sy = new Float32Array(n);
    var capped = new Uint8Array(n);
    var flat = 0;
    for (var i = 0; i < n; i++) {
      var q = i * comps;
      var nx = rgb[q] / 127.5 - 1;
      var ny = rgb[q + 1] / 127.5 - 1;
      var nz = rgb[q + 2] / 127.5 - 1;
      if (!(nz > 0.02)) nz = 0.02;
      var gx = nx / nz;
      var gy = ny / nz;
      // AI normal maps put razor edges along silhouettes (slope > 10). Those
      // become hard bands of shading, so soft-limit the slope to ~72° of tilt.
      var gm = Math.sqrt(gx * gx + gy * gy);
      var GMAX = 3.0;
      if (gm > GMAX) {
        var f2 = GMAX * Math.tanh(gm / GMAX) / gm;
        gx *= f2;
        gy *= f2;
        capped[i] = 1;
      }
      sx[i] = gx;
      sy[i] = gy;
      if (nz > 0.98 && Math.abs(nx) < 0.02 && Math.abs(ny) < 0.02) flat++;
    }
    // A hard cap turns a whole mound of extreme normals into one flat plateau —
    // that reads as a grey "dirty patch" (sword hilt in front of the face). Fill
    // those pixels from their blurred neighbourhood instead, so the surface stays
    // smooth and keeps a plausible orientation.
    var cappedCount = 0;
    for (var ci2 = 0; ci2 < n; ci2++) if (capped[ci2]) cappedCount++;
    if (cappedCount > 0 && cappedCount < n * 0.5) {
      var bx = blur(sx, w, h, 3);
      var by = blur(sy, w, h, 3);
      for (var ci3 = 0; ci3 < n; ci3++) {
        if (!capped[ci3]) continue;
        sx[ci3] = bx[ci3];
        sy[ci3] = by[ci3];
      }
    }
    return { sx: sx, sy: sy, w: w, h: h, flat: flat > n * 0.95, fromNormals: true };
  }

  /** Does this buffer look like a normal map rather than a depth map? */
  function looksLikeNormals(rgb, w, h, comps) {
    var total = w * h;
    if (!total) return false;
    var step = Math.max(1, Math.floor(total / 20000));
    var n = 0;
    var bluish = 0;
    var grayish = 0;
    for (var i = 0; i < total; i += step) {
      var q = i * comps;
      var r = rgb[q];
      var g = rgb[q + 1];
      var b = rgb[q + 2];
      n++;
      if (b > r + 20 && b > g + 20) bluish++;
      if (Math.abs(r - g) <= 3 && Math.abs(g - b) <= 3) grayish++;
    }
    // a normal map is dominated by blue (nz is the largest component for most
    // surface points); a depth map is grey, so R≈G≈B everywhere
    return n > 0 && bluish / n > 0.35 && grayish / n < 0.5;
  }

  /**
   * Discrete light shafts radiating from the light position.
   *
   * Unlike `tyndallField` (which smears whatever is bright in the picture), this
   * draws actual beams: N cones fanning out from the light source, each fading
   * with distance and softening at the edges. That is what reads as "a shaft of
   * light" rather than a glow.
   */
  /** cheap smooth value noise (hash lattice, bilinear) */
  function valueNoise(x, y, seed) {
    var xi = Math.floor(x), yi = Math.floor(y);
    var xf = x - xi, yf = y - yi;
    function h(a, b) {
      var n = Math.sin(a * 127.1 + b * 311.7 + seed * 74.7) * 43758.5453;
      return n - Math.floor(n);
    }
    var u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    var a00 = h(xi, yi), a10 = h(xi + 1, yi), a01 = h(xi, yi + 1), a11 = h(xi + 1, yi + 1);
    return (a00 * (1 - u) + a10 * u) * (1 - v) + (a01 * (1 - u) + a11 * u) * v;
  }

  /**
   * Discrete light shafts radiating from the light position.
   *
   * Real shafts are not neat cones: each one has its own width, length and
   * brightness, their edges wobble with the haze, and the density is grainy.
   * All of that is modelled here — evenly spaced identical cones read as a
   * spotlight diagram, which is exactly what looked fake.
   */
  function beamField(w, h, opts) {
    var o = opts || {};
    var n = Math.max(1, Math.min(16, Math.round(numOr(o.count, 3))));
    var out = new Float32Array(w * h);
    var cx = clamp(numOr(o.cx, 0.1), -0.6, 1.6) * w;
    var cy = clamp(numOr(o.cy, 0.1), -0.6, 1.6) * h;
    var spread = (numOr(o.spreadDeg, 60) * Math.PI) / 180;
    var widthBase = (numOr(o.widthDeg, 6) * Math.PI) / 180;
    var soft = clamp(numOr(o.soft, 0.5), 0, 1);
    var seed = numOr(o.seed, 7);
    var grain = clamp(numOr(o.grain, 0.35), 0, 1);
    // the shafts travel along the light direction (the dial), so rotating the
    // dial swings the beams around the fixed source position
    var baseAng = numOr(o.axis, Math.atan2(h * 0.5 - cy, w * 0.5 - cx));
    var maxR = Math.sqrt(w * w + h * h);
    var beams = [];
    for (var i = 0; i < n; i++) {
      var t = n === 1 ? 0 : i / (n - 1) - 0.5;
      var r1 = ((Math.sin(seed * 12.9898 + i * 78.233) * 43758.5453) % 1 + 1) % 1;
      var r2 = ((Math.sin(seed * 4.1 + i * 39.7) * 1e4) % 1 + 1) % 1;
      var r3 = ((Math.sin(seed * 9.3 + i * 17.1) * 1e4) % 1 + 1) % 1;
      beams.push({
        ang: baseAng + t * spread + (r1 - 0.5) * spread * 0.28,
        width: widthBase * (0.55 + 0.9 * r2),
        // every shaft fades out at a different distance
        reach: maxR * (0.55 + 0.45 * r3),
        weight: 0.65 + 0.35 * r1
      });
    }
    for (var y = 0; y < h; y++) {
      var dy = y - cy;
      for (var x = 0; x < w; x++) {
        var dx = x - cx;
        var r = Math.sqrt(dx * dx + dy * dy);
        if (r < 1) continue;
        var a = Math.atan2(dy, dx);
        var v = 0;
        for (var k = 0; k < beams.length; k++) {
          var bm = beams[k];
          var da = a - bm.ang;
          while (da > Math.PI) da -= Math.PI * 2;
          while (da < -Math.PI) da += Math.PI * 2;
          // the width breathes along the ray, so the edge is not a clean line
          var wob = 1 + 0.35 * Math.sin(r * 0.013 + k * 2.1) + 0.2 * Math.sin(r * 0.031 + k);
          var wd = bm.width * (1 + r / maxR * 1.4) * wob;
          var prof = Math.exp(-(da * da) / (2 * wd * wd));
          if (prof < 0.002) continue;
          var reach = Math.max(1, bm.reach);
          var atten = Math.exp((-r / reach) * 1.7);
          v += prof * atten * bm.weight;
        }
        if (v > 0) {
          var start = Math.min(1, r / (0.07 * maxR));
          // grainy density: shafts have dust and density variation
          if (grain > 0) {
            var nz = valueNoise((x / w) * 7.5, (y / h) * 7.5, seed) * 0.65 +
                     valueNoise((x / w) * 19, (y / h) * 19, seed + 3) * 0.35;
            v *= 1 - grain * 0.55 + grain * 0.9 * nz;
          }
          out[y * w + x] = Math.max(0, Math.min(1, v * start));
        }
      }
    }
    return blur(out, w, h, Math.max(2, Math.round(soft * Math.min(w, h) * 0.008)));
  }

  /**
   * Light shafts as they actually look: a broad swath entering the frame from the
   * light side, broken into stripes of varying width and brightness.
   *
   * There is no visible emission point — the light comes from outside the frame,
   * which is what makes it read as sunlight through haze instead of a projector
   * diagram. Stripes are a 1-D sum of smooth bands along the axis perpendicular
   * to the light direction, plus slow noise so the edges are not parallel lines.
   */
  /**
   * Geometry of the light sheaf: a trapezoid that leaves the lamp narrow and
   * widens with distance (光束张角 decides how much). Shared by the renderer and
   * by the on-screen guide, so the two can never disagree.
   */
  /**
   * Speckle removal for the normal field. A full 3x3 median costs 8 s on a
   * 2731x4096 map, so this is a separable median-of-3 (horizontal then vertical):
   * same effect on isolated speckle, far cheaper. Median preserves ridges.
   */
  function denoiseNormals(field) {
    if (!field || !field.sx) return field;
    var w = field.w;
    var h = field.h;
    var n = w * h;
    var dx2 = new Float32Array(n);
    var dy2 = new Float32Array(n);
    var outX = new Float32Array(n);
    var outY = new Float32Array(n);
    for (var c = 0; c < 2; c++) {
      var a = c === 0 ? field.sx : field.sy;
      var o = c === 0 ? outX : outY;
      var y;
      var x;
      var i;
      for (y = 0; y < h; y++) {
        var row = y * w;
        for (x = 0; x < w; x++) {
          i = row + x;
          var l = a[x === 0 ? i : i - 1];
          var m = a[i];
          var r = a[x === w - 1 ? i : i + 1];
          var mn = l < m ? (l < r ? l : r) : (m < r ? m : r);
          var mx = l > m ? (l > r ? l : r) : (m > r ? m : r);
          dx2[i] = l + m + r - mn - mx;
        }
      }
      for (y = 0; y < h; y++) {
        var up = (y === 0 ? y : y - 1) * w;
        var cur = y * w;
        var dn = (y === h - 1 ? y : y + 1) * w;
        for (x = 0; x < w; x++) {
          var v0 = dx2[up + x];
          var v1 = dx2[cur + x];
          var v2 = dx2[dn + x];
          var mn2 = v0 < v1 ? (v0 < v2 ? v0 : v2) : (v1 < v2 ? v1 : v2);
          var mx2 = v0 > v1 ? (v0 > v2 ? v0 : v2) : (v1 > v2 ? v1 : v2);
          o[cur + x] = v0 + v1 + v2 - mn2 - mx2;
        }
      }
    }
    // A small box blur after the median removes the model's *texture* noise
    // (median alone only removes isolated speckle). Radius is 0.4 % of the short
    // side, so real ridges survive while the speckle that 材质感 100 amplifies goes.
    var br = Math.max(1, Math.round(0.004 * Math.min(w, h)));
    function boxPass(src, dst) {
      var tmp = new Float32Array(n);
      var row;
      var xx;
      var yy;
      var acc;
      var outXp;
      var inXp;
      for (row = 0; row < h; row++) {
        acc = 0;
        for (xx = -br; xx <= br; xx++) acc += src[row * w + (xx < 0 ? 0 : xx >= w ? w - 1 : xx)];
        for (xx = 0; xx < w; xx++) {
          tmp[row * w + xx] = acc / (2 * br + 1);
          outXp = xx - br;
          inXp = xx + br + 1;
          acc -= src[row * w + (outXp < 0 ? 0 : outXp >= w ? w - 1 : outXp)];
          acc += src[row * w + (inXp < 0 ? 0 : inXp >= w ? w - 1 : inXp)];
        }
      }
      for (xx = 0; xx < w; xx++) {
        acc = 0;
        for (yy = -br; yy <= br; yy++) acc += tmp[(yy < 0 ? 0 : yy >= h ? h - 1 : yy) * w + xx];
        for (yy = 0; yy < h; yy++) {
          dst[yy * w + xx] = acc / (2 * br + 1);
          var oY = yy - br;
          var iY = yy + br + 1;
          acc -= tmp[(oY < 0 ? 0 : oY >= h ? h - 1 : oY) * w + xx];
          acc += tmp[(iY < 0 ? 0 : iY >= h ? h - 1 : iY) * w + xx];
        }
      }
    }
    var blX = new Float32Array(n);
    var blY = new Float32Array(n);
    boxPass(outX, blX);
    boxPass(outY, blY);
    return { sx: blX, sy: blY, w: w, h: h, flat: field.flat, fromNormals: field.fromNormals };
  }

  function shaftTrapezoid(opts) {
    var o = opts || {};
    var coneA = clamp(numOr(o.coneDeg, 60), 5, 150);
    var halfRad = (coneA * Math.PI) / 360;
    var len = clamp(numOr(o.len, 0.8), 0.2, 2);
    var near = clamp(numOr(o.near, 0.06), 0.005, 0.6);
    var far = Math.max(near, Math.tan(halfRad) * len);
    return { axis: numOr(o.axis, Math.PI / 2), near: near, far: far, len: len };
  }

  function shaftField(w, h, opts) {
    var o = opts || {};
    var g = o.geom || shaftTrapezoid(o);
    var ax = Math.cos(g.axis);
    var ay = Math.sin(g.axis);
    var seed = numOr(o.seed, 5);
    var scaleU = clamp(numOr(o.cloudScale, 3.2), 0.5, 12);

    // Clouds live in *screen* space and are stretched along the light direction.
    // Anchoring them to the lamp is what turned this into a radial burst; an
    // environmental haze is a field of streaks the light falls through.
    var cloud = new Float32Array(w * h);
    var stretch = 3.4;
    for (var y = 0; y < h; y++) {
      var ny = y / h - 0.5;
      for (var x = 0; x < w; x++) {
        var nx = x / w - 0.5;
        var u = nx * -ay + ny * ax;
        var v = nx * ax + ny * ay;
        var cu = u * scaleU;
        var cv = v * (scaleU / stretch);
        var n1 = valueNoise(cu + 17, cv + 5, seed);
        var n2 = valueNoise(cu * 2.3 + 3, cv * 2.3 + 9, seed + 1);
        var n3 = valueNoise(cu * 5.1 + 7, cv * 5.1 + 2, seed + 2);
        cloud[y * w + x] = 0.55 * n1 + 0.3 * n2 + 0.15 * n3;
      }
    }

    // motion blur along the light: clouds become streaks
    var taps = 11;
    var reach = clamp(numOr(o.blur, 0.16), 0.02, 0.4);
    var blurred = new Float32Array(w * h);
    for (var y2 = 0; y2 < h; y2++) {
      for (var x2 = 0; x2 < w; x2++) {
        var acc = 0;
        for (var t = 0; t < taps; t++) {
          var f = (t / (taps - 1) - 0.5) * 2 * reach;
          var sx2 = Math.round(x2 + ax * f * w);
          var sy2 = Math.round(y2 + ay * f * h);
          if (sx2 < 0) sx2 = 0;
          if (sy2 < 0) sy2 = 0;
          if (sx2 >= w) sx2 = w - 1;
          if (sy2 >= h) sy2 = h - 1;
          acc += cloud[sy2 * w + sx2];
        }
        blurred[y2 * w + x2] = acc / taps;
      }
    }

    // Dodge: keep only the bright part, so it reads as light rather than fog.
    // A gentle gradient along the light (not an angular fan) keeps it
    // environmental while still responding to the lamp-head direction.
    var lo = numOr(o.level, 0.42);
    // The band is anchored at the lamp and runs along the light direction:
    // constant width (so it never fans out), inside the beam's angular sector,
    // and it moves with the lamp — click somewhere else and the haze follows.
    var coneA = clamp(numOr(o.coneDeg, 70), 5, 150);
    var coneHalf = (coneA * Math.PI) / 360;
    var halfW = (0.10 + 0.42 * (coneA / 150)) * numOr(o.widthScale, 1);
    // long enough to cross the whole frame: the shafts used to stop ~1.4 frame
    // lengths from the lamp, so they read as a patch instead of a beam
    var reach = 2.0 + 0.9 * (coneA / 150);
    var softE = 0.22;
    var out = new Float32Array(w * h);
    var band = o.outBand || null;
    var lampX = clamp(numOr(o.cx, 0.5), -1.5, 2.5);
    var lampY = clamp(numOr(o.cy, 0.5), -1.5, 2.5);
    for (var y3 = 0; y3 < h; y3++) {
      var ny3 = y3 / h - lampY;
      for (var x3 = 0; x3 < w; x3++) {
        var nx3 = x3 / w - lampX;
        var u3 = nx3 * -ay + ny3 * ax;      // across the band
        var v3 = nx3 * ax + ny3 * ay;       // along the light
        // 分层云彩 + 沿光动感模糊：不做"切片"，一条带子里靠云絮自己分层
        var across = Math.abs(u3) / Math.max(1e-4, halfW);
        // penumbra in normalised units (2.2 % of the frame) so the edge never cuts
        var pen = 0.022;
        var edgeA = 1 - smoothStep01((Math.abs(u3) - (halfW - pen)) / Math.max(1e-4, pen));
        var along = v3 / Math.max(0.05, reach);
        if (along < -0.55 || along > 1 + softE) continue;
        if (across > 1.02) continue;
        if (edgeA <= 0.001) continue;
        var rayGain = 1;

        // the band's width already derives from the beam angle, so the strip sits
        // inside the sector by construction — no extra angular clip (which used
        // to eat everything close to the lamp)
        var edgeF = 1;
        var edgeV = smoothStep01((along + 0.55) / 0.55) * (1 - smoothStep01((along - 1) / softE));
        var lit = (blurred[y3 * w + x3] - lo) / (1 - lo);
        if (lit <= 0) continue;
        var wgt = edgeA * edgeV * edgeF;
        // the band rewrite left the amplitude far too low (peak ~0.15), which is
        // why 丁达尔 looked dead; 3.2 brings the streak back to a usable level
        var vv = lit * wgt * 4.2 * rayGain;
        if (band) band[y3 * w + x3] = wgt;
        out[y3 * w + x3] = vv > 1 ? 1 : vv;
      }
    }
    function smoothStep01(t) {
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      return t * t * (3 - 2 * t);
    }
    return blur(out, w, h, Math.max(1, Math.round(Math.min(w, h) * 0.006)));
  }









  /**
   * Cast shadow along the light direction, derived from the subject mask.
   *
   * Not a real occlusion solve — it is the 2D trick product shots use: the
   * silhouette is smeared away from the light (longer at low elevations),
   * blurred, and used to darken everything *except* the subject itself.
   */
  /** Soft-edged copy of a binary subject mask (the light must not stop dead). */
  function featherMask(mask, amount) {
    if (!mask || !(amount > 0.001)) return mask;
    var r = Math.max(2, Math.round(amount * 0.035 * Math.min(mask.w, mask.h)));
    // Erode before blurring: a plain blur leaks the effect *outside* the
    // silhouette, which shows up as a pale halo tracing the subject's outline
    // (the "轮廓" artifact at the top-left).
    var w = mask.w;
    var h = mask.h;
    var src0 = mask.data;
    var er = Math.max(1, Math.round(r * 0.55));
    var tmp = new Float32Array(w * h);
    var out = new Float32Array(w * h);
    var x;
    var y;
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var m0 = 1;
        for (var dx = -er; dx <= er; dx++) {
          var xx0 = x + dx;
          if (xx0 < 0) xx0 = 0;
          if (xx0 >= w) xx0 = w - 1;
          var v0 = src0[y * w + xx0];
          if (v0 < m0) m0 = v0;
        }
        tmp[y * w + x] = m0;
      }
    }
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var m1 = 1;
        for (var dy = -er; dy <= er; dy++) {
          var yy0 = y + dy;
          if (yy0 < 0) yy0 = 0;
          if (yy0 >= h) yy0 = h - 1;
          var v1 = tmp[yy0 * w + x];
          if (v1 < m1) m1 = v1;
        }
        out[y * w + x] = m1;
      }
    }
    return { w: w, h: h, data: blur(out, w, h, r), fromLayerMask: mask.fromLayerMask };
  }

  function maskBounds(mask) {
    if (!mask) return null;
    var mw = mask.w;
    var mh = mask.h;
    var top = mh, bottom = -1, left = mw, right = -1;
    for (var y = 0; y < mh; y++) {
      for (var x = 0; x < mw; x++) {
        if (mask.data[y * mw + x] > 0.5) {
          if (y < top) top = y;
          if (y > bottom) bottom = y;
          if (x < left) left = x;
          if (x > right) right = x;
        }
      }
    }
    if (bottom < 0) return null;
    return {
      top: top / mh,
      bottom: (bottom + 1) / mh,
      left: left / mw,
      right: (right + 1) / mw,
      height: (bottom - top + 1) / mh,
      width: (right - left + 1) / mw
    };
  }

  function castShadowField(mask, w, h, opts) {
    var o = opts || {};
    var n = w * h;
    var out = new Float32Array(n);
    if (!mask) return out;
    var dirX = numOr(o.dirX, 0);
    var dirY = numOr(o.dirY, 1);
    var len = clamp(numOr(o.length, 0.15), 0, 1);
    var steps = Math.max(6, Math.min(28, Math.round(numOr(o.steps, 14))));
    var mw = mask.w;
    var mh = mask.h;
    var px = len * Math.min(w, h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var acc = 0;
        for (var k = 0; k < steps; k++) {
          var t = (k + 1) / steps;
          // walk *towards* the light: whatever sits on that ray occludes this pixel
          var sx = x + dirX * px * t;
          var sy = y + dirY * px * t;
          if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
          var gx = Math.min(mw - 1, Math.max(0, Math.round((sx / w) * (mw - 1))));
          var gy = Math.min(mh - 1, Math.max(0, Math.round((sy / h) * (mh - 1))));
          var v = mask.data[gy * mw + gx];
          if (v > acc) acc = v;
        }
        out[y * w + x] = acc;
      }
    }
    var blurR = Math.max(2, Math.round(px * 0.12));
    return blur(out, w, h, blurR);
  }

  /**
   * Shading of a *lamp* sitting at a fixed point.
   *
   * A directional light makes the whole scene flip when you turn the dial, which
   * reads as "the sun teleported". A lamp does not: it stays at its position and
   * only its head turns, so the pool of light sweeps across the picture.
   *
   * `px,py` is the lamp position in pixels, `aim` the direction its head points,
   * `zL` how high it sits above the picture plane.
   */
  function t2Clamp(v) {
    return v < 0 ? 0 : v > 1 ? 1 : v * v * (3 - 2 * v);
  }

  function lampShade(sx, sy, w, h, px, py, aim, zL, corePow, softW, spill, coneCos, coneOuterCos, rimAmt, rimDir, tiltZ, Lvec, sectorAxis, sectorCos, sectorCosOuter, sectorGeo, sectorConeDeg, farDir, aimU, aimV, headL) {
    if (!sectorConeDeg) sectorConeDeg = 60;
    if (!sectorAxis) { sectorAxis = [1, 0]; sectorCos = -2; sectorCosOuter = -2; }
    var unitPx = Math.min(w, h);
    var maxPx = Math.max(w, h);
    var sectorNearPx = sectorGeo ? sectorGeo.near * unitPx : 0;
    var sectorFarPx = sectorGeo ? sectorGeo.far * unitPx : 0;
    var sectorLenPx = sectorGeo ? sectorGeo.len * maxPx : 1;
    // half-angle straight from 光束张角 (that is what the slider means and what
    // the guide is drawn with); the trapezoid only widens it slightly on screen
    // a 5° snoot lit a razor sliver and read as "no light at all"; keep a floor
    var sectorHalfAngle = (Math.max(sectorConeDeg, 4) * Math.PI) / 360;
    // the fan IS the light shape for every cone width: the 3D cone was rejected
    // long ago (it produced a distant blob instead of the drawn trapezoid)
    var sectorActive = true;
    var sectorCos2 = Math.cos(Math.min(Math.PI * 0.95, sectorHalfAngle));
    var n = w * h;
    var out = new Float32Array(n);
    var invZ2 = 1 / (1.4 * zL * 1.4 * zL);
    for (var y = 0; y < h; y++) {
      var dy = py - y;
      for (var x = 0; x < w; x++) {
        var dx = px - x;
        var rr = dx * dx + dy * dy + zL * zL;
        var r = Math.sqrt(rr);
        // 三维点光源：光的方向 = 每像素指向灯，z 就是景深。
        // 灯在主体前（z>0）→ 面向观众的面亮（平光）；
        // 灯在主体后（z<0）→ 面向观众的面暗、轮廓亮（逆光）。不需要"朝向"。
        var dz2 = zL;                      // zL 现在承载景深（可正可负）
        var r3;
        var lx;
        var ly;
        var lz;
        // Blend the per-pixel direction with the global lamp→subject direction:
        // a pure point lamp makes the face read flat (every normal points at the
        // camera), which is why "灯在左下" did not look like it came from there.
        // The global part of the direction is the lamp HEAD's aim (转角/俯仰),
        // not "lamp → subject": that is what lets you keep the lamp at the upper
        // left and still throw the light to the lower left.
        var gdx = headL[0];
        var gdy = headL[1];
        var gdz = headL[2];
        var DIRBLEND = 0.75;   // the head aim dominates: the slider must be felt
        if (farDir) {
          // distant lamp: every pixel sees the same direction (parallel rays)
          lx = -farDir[0];
          ly = -farDir[1];
          lz = dz2 > 0 ? dz2 / Math.sqrt(dz2 * dz2 + w * w) : 0;
          var nrm2 = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1;
          lx /= nrm2; ly /= nrm2; lz /= nrm2;
          r3 = Math.sqrt(w * w + h * h);
        } else {
          r3 = Math.sqrt(dx * dx + dy * dy + dz2 * dz2) || 1;
          lx = dx / r3 * (1 - DIRBLEND) + gdx * DIRBLEND;
          ly = dy / r3 * (1 - DIRBLEND) + gdy * DIRBLEND;
          lz = dz2 / r3 * (1 - DIRBLEND) + gdz * DIRBLEND;
          var ln2 = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1;
          lx /= ln2; ly /= ln2; lz /= ln2;
        }
        // a head tilted away from the viewer makes the *effective* light
        // direction follow the head, so surfaces facing the camera go dark and
        // the silhouette lights up: that is a real back light
        var tz = clamp(numOr(tiltZ, 0), -1, 1);
        if (tz < -0.001) {
          // gentler than before: -50% used to turn the light fully grazing, so
          // the picture read as "only the edges are lit"
          // now that the direction is a pure orientation, the tilt can go all the
          // way at -100% (that is the documented "rim / back light" end)
          var k2 = 0.9 * -tz;
          lx = lx * (1 - k2) + aim[0] * k2;
          ly = ly * (1 - k2) + aim[1] * k2;
          lz = lz * (1 - k2) + aim[2] * k2;
        }
        var i = y * w + x;
        var a = sx[i];
        var c = sy[i];
        var inv = 1 / Math.sqrt(a * a + c * c + 1);
        var ndl = (a * lx + c * ly + lz) * inv;
        if (ndl <= 0.0005) continue;
        // Rim light: a bright edge where the surface turns away from the camera,
        // on the side the light comes from — the lamp is always in front of the
        // picture plane, so N·L alone can never produce a back-lit outline.
        var rimAdd = 0;
        if (rimAmt > 0) {
          var nlen = Math.sqrt(a * a + c * c + 1);
          var ndv = 1 / nlen;                 // N·view
          var fx = rimDir ? rimDir[0] : 0;
          var fy = rimDir ? rimDir[1] : 0;
          var facing = (a * fx + c * fy) / Math.max(1e-4, Math.sqrt(a * a + c * c));
          if (facing > 0) {
            var edge = 1 - ndv;
            edge = edge * edge * edge * edge;   // only the very rim
            rimAdd = rimAmt * edge * facing * 6.0;
          }
        }
        // how far this pixel is off the lamp's axis
        var cosA = (-dx * aim[0] - dy * aim[1] - zL * aim[2]) / r;
        if (cosA < 0) cosA = 0;
        // soft lobe: no hard cone edge, and a wide lamp still responds to the aim
        // The transition is centred on the terminator (cosA = 0), so a wider
        // penumbra eats into the dark side instead of dimming the lit plateau:
        // the bright area keeps its size, only its edge gets softer.
        var wb = 0.02 + 0.62 * softW;
        var ttl = (cosA + wb) / (2 * wb);
        ttl = ttl < 0 ? 0 : ttl > 1 ? 1 : ttl;
        var lobe = ttl * ttl * (3 - 2 * ttl);
        if (corePow < 0) lobe = Math.pow(lobe, 1); // (kept for signature stability)
        var cone = 1;
        if (isFinite(coneCos)) {
          if (cosA <= coneOuterCos) cone = 0;
          else if (cosA < coneCos) {
            var ct = (cosA - coneOuterCos) / Math.max(1e-4, coneCos - coneOuterCos);
            cone = ct * ct * (3 - 2 * ct); // soft cone edge
          }
        }
        // little spill: outside the fan there is almost no light, which is what
        // makes the yellow fan a real control
        var spot = spill * 0.35 + (1 - spill * 0.35) * lobe * cone;
        // 光照范围 = 光能照多远（穿透深度）：小范围只在灯附近有光，大范围衰减很慢
        var reach = (0.38 + 1.5 * softW) * Math.min(w, h);
        // Falloff measured from the SUBJECT, not from the lamp: a lamp parked at
        // the top-right made the pool hot in the corner and dark on the person,
        // which read as "the lit area is somewhere else". The cone already
        // decides *where* the light goes; this decides how it fades with distance
        // from the place it is aimed at.
        var tgtX = numOr(aimU, 0.5) * w;
        var tgtY = numOr(aimV, 0.55) * h;
        var tdx = x - tgtX;
        var tdy = y - tgtY;
        var d2 = tdx * tdx + tdy * tdy;
        var att = 1 / (1 + d2 / (reach * reach) * 0.9);
        void invZ2;
        // strict 2D sector: the pool must be the fan, not a disc around the lamp
        var sdx = px - x;
        var sdy = py - y;
        var sector = 1;
        if (sectorCos > -2) {
          // angular gate matching the drawn fan's opening (no length cut: the
          // distance falloff already decides how far the light reaches)
          var dxs = x - px;
          var dys = y - py;
          var sl3 = Math.sqrt(dxs * dxs + dys * dys) || 1e-6;
          var cosAng = (dxs * sectorAxis[0] + dys * sectorAxis[1]) / sl3;
          // A real spotlight is a 3D CONE, not a 2D wedge: the axis points from
          // the lamp at the subject (including depth), so its footprint on the
          // picture is a conic spot around the subject, not a fan.
          // the CONE follows the head aim too, not "lamp → subject": that is what
          // lets you keep the lamp at the upper left and throw the pool down-left
          var hlx = headL ? headL[0] : 0;
          var hly = headL ? headL[1] : 0;
          var hlz = headL ? headL[2] : 1;
          var ax3 = -hlx;
          var ay3 = -hly;
          var az3 = -hlz;
          var al3 = Math.sqrt(ax3 * ax3 + ay3 * ay3 + az3 * az3) || 1;
          ax3 /= al3; ay3 /= al3; az3 /= al3;
          var dx3 = x - px;
          var dy3 = y - py;
          var dz3 = -zL;
          var dl3 = Math.sqrt(dx3 * dx3 + dy3 * dy3 + dz3 * dz3) || 1;
          var cosCone = (dx3 * ax3 + dy3 * ay3 + dz3 * az3) / dl3;
          var coneHalf = Math.max(2, Math.min(120, sectorConeDeg)) * Math.PI / 360;
          var angCone = Math.acos(Math.max(-1, Math.min(1, cosCone)));
          var sig = Math.max(0.015, coneHalf * 0.62);
          sector = Math.exp(-0.5 * (angCone / sig) * (angCone / sig));
          if (sector <= 0.001) { out[i] = rimAdd; continue; }
        }
        // when the 2D fan is doing the gating, the 3D cone must not gate again:
        // double gating left a distant blob instead of a beam starting at the lamp
        var spotUse = sectorActive ? 1 : spot;
        out[i] = ndl * spotUse * att * sector + rimAdd;
      }
    }
    return out;
  }

  /**
   * Downsample a normal field for the shading pass. The stored normal map keeps
   * its own (high) resolution: building the light map at 4096² was the single
   * most expensive thing in the panel.
   */
  function fieldDownsample(field, maxSide) {
    if (!field || !field.w || !field.h) return field;
    // only a normal field (sx/sy) can be resampled; a depth/greyscale field has
    // `data` instead, and reading sx off it used to throw inside the canvas
    // render — that is what left an empty 预览 layer behind
    if (!field.sx || !field.sy) return field;
    var m = Math.max(field.w, field.h);
    if (!(maxSide > 0) || m <= maxSide) return field;
    var sc = maxSide / m;
    var dw = Math.max(16, Math.round(field.w * sc));
    var dh = Math.max(16, Math.round(field.h * sc));
    var sx = new Float32Array(dw * dh);
    var sy = new Float32Array(dw * dh);
    var stepX = field.w / dw;
    var stepY = field.h / dh;
    // box-average the source cells instead of point-sampling them: nearest
    // sampling turned the normal detail into visible blocks at map resolution
    var x0i = new Int32Array(dw);
    var x1i = new Int32Array(dw);
    for (var xi = 0; xi < dw; xi++) {
      x0i[xi] = Math.min(field.w - 1, Math.floor(xi * stepX));
      x1i[xi] = Math.min(field.w, Math.max(x0i[xi] + 1, Math.floor((xi + 1) * stepX)));
    }
    for (var y = 0; y < dh; y++) {
      var y0 = Math.min(field.h - 1, Math.floor(y * stepY));
      var y1 = Math.min(field.h, Math.max(y0 + 1, Math.floor((y + 1) * stepY)));
      for (var x = 0; x < dw; x++) {
        var xa = x0i[x];
        var xb = x1i[x];
        var accX = 0;
        var accY = 0;
        var cnt = 0;
        for (var yy = y0; yy < y1; yy++) {
          var row = yy * field.w;
          for (var xx = xa; xx < xb; xx++) {
            accX += field.sx[row + xx];
            accY += field.sy[row + xx];
            cnt++;
          }
        }
        var di = y * dw + x;
        if (cnt > 0) {
          sx[di] = accX / cnt;
          sy[di] = accY / cnt;
        }
      }
    }
    return { w: dw, h: dh, sx: sx, sy: sy, flat: field.flat, fromNormals: field.fromNormals };
  }

  /**
   * Subtract the average lift from a lighting layer.
   *
   * A relight should *trade* light between areas. If the layer brightens almost
   * everything (a positive mean), the result reads as a milky veil rather than
   * light — that is the "蒙雾" the user kept seeing.
   */
  function zeroMeanLayer(b, n, mask, mw, mh, w, h) {
    var sum = 0;
    var cnt = 0;
    for (var i = 0; i < n; i++) {
      // measure only inside the subject when a mask exists: the background keeps
      // the layer at 0.5 and would otherwise dominate the average
      if (mask) {
        var mx2 = i % w;
        var my2 = (i - mx2) / w;
        var gx2 = Math.min(mask.w - 1, Math.round((mx2 / w) * (mask.w - 1)));
        var gy2 = Math.min(mask.h - 1, Math.round((my2 / h) * (mask.h - 1)));
        if (mask.data[gy2 * mask.w + gx2] <= 0.5) continue;
      }
      sum += b[i];
      cnt++;
    }
    if (cnt > 0) {
      var bias = sum / cnt - 0.5;
      if (Math.abs(bias) > 1e-4) {
        for (var j = 0; j < n; j++) b[j] -= bias;
      }
    }
    return b;
  }

  function buildSoftLightMap(field, prep) {
    var w = field.w;
    var h = field.h;
    var n = w * h;
    var prepAmb = clamp(numOr(prep.ambient, 0.35), 0, 1);
    var prepSpec = clamp(numOr(prep.specular, 0), 0, 1);
    var hvec = prep.H || [0, 0, 1];
    var hpx = hvec[0];
    var hpy = hvec[1];
    var hpz = hvec[2];
    var h0vec = prep.H0 || hvec;
    var h0x = h0vec[0];
    var h0y = h0vec[1];
    var h0z = h0vec[2];
    // tighter, brighter highlight: the old ^16 with 0.55 amp read as a grey veil
    // a real catchlight, not a veil: at 高光 45% the exponent lands around 330,
    // which lights ~1-2% of a sphere instead of the old ~79%
    var matFeel = numOr(prep.materialStrength, 1);
    // 材质感 in 柔光: materials decide how tight the highlight is (metal tight,
    // skin broad). Without this the slider was dead in the default mode.
    var specExp = (60 + 900 * Math.pow(prepSpec, 1.5)) * (0.7 + 0.6 * matFeel);
    // 材质感 also scales the highlight strength in 柔光 (0.4x .. 1.6x), otherwise
    // the slider had no visible effect in the default algorithm
    var specAmp = 1.9 * (0.2 + 1.9 * matFeel);
    var b = new Float32Array(n);
    var specMap = new Float32Array(n);
    var bDiffuse = new Float32Array(n);   // same layer without the specular term
    var smoothB = null;   // low-passed layer, used only for the gel weight
    var sx = field.sx;
    var sy = field.sy;
    var inten = prep.intensity;
    var gain = numOr(prep.softGain, 0.6);
    var beamFocus = numOr(prep.beamFocus, 1);
    var areaGain = 1;

    // point-lamp model when we know where the lamp is
    if (prep.pointLight && isFinite(prep.lightX) && isFinite(prep.lightY)) {
      // 景深（灯头的 z 位置）。0 = 与主体同平面；正 = 在主体前；负 = 在主体后
      var zL = numOr(prep.lampZ, 0);
      var px = prep.lightX * w;
      var py = prep.lightY * h;
      var px0 = (isFinite(prep.lightX0) ? prep.lightX0 : prep.lightX) * w;
      var py0 = (isFinite(prep.lightY0) ? prep.lightY0 : prep.lightY) * h;
      var aim = prep.lampAim;
      var aim0 = prep.lampAim0;
      var secAx = prep.sectorAxis;
      var secCos = prep.sectorCos;
      var secOut = prep.sectorCosOuter;
      // 重打光语义：按**当前灯**照明（不是"相对原光的变化量"）。
      // 差值模型下，"原光估计"会把本来就被照亮的面判成"无需再加光"，
      // 于是灯转到右边右边也不亮。原光只留 15% 抵消，避免把已经很亮的地方再推亮。
      // 恒等只看 az/el 是否一致（「对齐原光向」复制的就是这两个数）。
      // 不能用 L·L0：L 带了景深分量、L0 没有，会差出一点。
      var sameLight = Math.abs(numOr(prep.az, -999) - numOr(prep.az0, 999)) < 0.6 &&
        Math.abs(numOr(prep.el, -999) - numOr(prep.el0, 999)) < 0.6;
      var lam = lampShade(sx, sy, w, h, px, py, aim, zL, prep.corePow, prep.softW, prep.spill, prep.coneCos, prep.coneOuterCos, prep.rim, prep.rimDir, prep.headZ, prep.L, secAx, secCos, secOut, prep.sectorGeo, prep.beamCone, prep.farDir, prep.aimU, prep.aimV, prep.headL || prep.L);
      // area normalisation: a narrow beam covers a small area, so the same light
      // piles up and everything got brighter as the cone narrowed. Normalise by
      // sqrt(coverage) so widening no longer reads as "the light died".
      var coverCnt = 0;
      for (var ci2 = 0; ci2 < n; ci2++) if (lam[ci2] > 0.02) coverCnt++;
      var cover = coverCnt / Math.max(1, n);
      var areaGain = 1 / Math.sqrt(Math.max(0.03, cover));
      if (areaGain > 2.2) areaGain = 2.2;
      var sameLamp = Math.abs(px - px0) < 0.5 && Math.abs(py - py0) < 0.5 &&
        Math.abs(aim[0] - aim0[0]) < 1e-4 && Math.abs(aim[1] - aim0[1]) < 1e-4;
      // the *original* light is the reference: it must not be softened, or the
      // range slider cancels itself out (both terms move together)
      var lam0 = sameLamp ? lam : lampShade(sx, sy, w, h, px0, py0, aim0, zL, prep.corePow, 0, prep.spill, prep.coneCos, prep.coneOuterCos, 0, null, 0, prep.L0, secAx, secCos, secOut, prep.sectorGeo, prep.beamCone, prep.farDir, prep.aimU, prep.aimV, prep.headL || prep.L);
      // normalise for "the lamp is nearer/further from the picture plane": moving
      // the lamp must not silently darken the whole subject (强度 should decide)
      var lamSum = 0;
      var lam0Sum = 0;
      for (var li3 = 0; li3 < n; li3++) { lamSum += lam[li3]; lam0Sum += lam0[li3]; }
      var distNorm = 1;
      if (lamSum > 1e-4 && lam0Sum > 1e-4) {
        distNorm = lam0Sum / lamSum;
        if (distNorm < 0.65) distNorm = 0.65;
        if (distNorm > 2.4) distNorm = 2.4;
      }
      var diffuseSum = 0;
      var diffuseCnt = 0;
      for (var i = 0; i < n; i++) {
        // algebraic saturation instead of tanh: it keeps climbing at high
        // intensity without leaving a flat plateau behind
        // specular highlight: the soft path had no 高光 at all, so that slider
        // did nothing in 柔光 mode
        var spec = 0;
        if (prepSpec > 0) {
          var nlen2 = Math.sqrt(sx[i] * sx[i] + sy[i] * sy[i] + 1);
          var nX = sx[i] / nlen2;
          var nY = sy[i] / nlen2;
          var nZ = 1 / nlen2;
          // 高光用"该像素指向灯"的半向量：点光源模型下 H 是逐像素的，
          // 原来用全局 H（来自方位角）会让整片亮起、变成一层雾
          var pi2 = i % w;
          var pj2 = (i - pi2) / w;
          var sdx2 = px - pi2;
          var sdy2 = py - pj2;
          var sdz2 = zL;
          var sr2 = Math.sqrt(sdx2 * sdx2 + sdy2 * sdy2 + sdz2 * sdz2) || 1;
          var hx2 = sdx2 / sr2;
          var hy2 = sdy2 / sr2;
          var hz2 = sdz2 / sr2;
          var hvx2 = hx2;
          var hvy2 = hy2;
          var hvz2 = hz2 + 1;
          var hlen2 = Math.sqrt(hvx2 * hvx2 + hvy2 * hvy2 + hvz2 * hvz2) || 1;
          hvx2 /= hlen2;
          hvy2 /= hlen2;
          hvz2 /= hlen2;
          var hdNew = nX * hvx2 + nY * hvy2 + nZ * hvz2;
          var hdOld = nX * h0x + nY * h0y + nZ * h0z;
          var pNew = hdNew > 0 ? Math.pow(hdNew, specExp) : 0;
          var pOld = hdOld > 0 ? Math.pow(hdOld, specExp) : 0;
          // 菲涅尔：掠射角更亮，看起来才像表面反光而不是糊一层白
          var fres = 0.35 + 0.65 * Math.pow(1 - Math.max(0, nZ), 3);
          // 强度 also drives the highlight (it used to be intensity-independent,
          // which is why 强度 never changed the sheen on cloth and hair)
          var specInten = 0.40 + 0.75 * inten;
          spec = (pNew - pOld) * prepSpec * specAmp * fres * specInten;
        }
        var dnEff = lam[i] - 0.15 * lam0[i];
        if (dnEff < 0) dnEff = 0;
        // 恒等：目标光 == 原光（同灯、同朝向 1° 内）→ 不加任何光，
        // 「对齐原光向 / 对比原图」仍然逐像素等于原图
        if (sameLight) dnEff = 0;
        var t = 5.0 * gain * inten * beamFocus * areaGain * distNorm * dnEff;
        // gentler shoulder: |u|^1.6 keeps the mid-tones long, so the terminator
        // is a gradient instead of a step
        var u = t / (1 + Math.abs(t));
        var ua = Math.abs(u);
        // 高光单独存一张图：柔光层对暗部本来就压得狠，暗衣服的褶皱反光会被吃掉。
        // 存出来在**合成之后**用 screen 叠加，黑布上的褶皱才能反光（黑位不动）。
        if (spec > 0 && !sameLight) specMap[i] = spec;
        var softLayer = 0.5 + 0.5 * (u < 0 ? -1 : 1) * Math.pow(ua, 2.2);
        // 环境光 dilutes the relight: more ambient = the new light competes with
        // an existing fill, so the change reads gentler. It scales the *change*
        // only, so "target light == original light" still means no change at all.
        b[i] = 0.5 + (softLayer - 0.5) * (1 - prepAmb * 0.75);
        bDiffuse[i] = 0.5 + (softLayer - spec - 0.5) * (1 - prepAmb * 0.75);
        // remember the diffuse-only value: the mean correction must not eat the
        // catchlight (it is a small, bright feature, not a global lift)
        diffuseSum += (softLayer - spec - 0.5) * (1 - prepAmb * 0.75);
        diffuseCnt++;
      }
      if (diffuseCnt > 0) {
        // keep 35% of the lift: removing all of it made a relight look like it did
        // nothing at 130%. A little global lift is what "the light is on" reads as.
        // wide sources are soft fill: they should keep more of their lift, which
        // is why widening the cone used to look like the light dying
        var wideKeep = 0.65;
        var wc = numOr(prep.beamCone, 60);
        if (wc > 30) {
          wideKeep = 0.65 - 0.5 * Math.min(1, (wc - 30) / 90);
        }
        // stronger light keeps more of its lift: at 325 % the picture must get
        // brighter, not just more contrasty
        var liftKeep = 1 - Math.min(0.75, Math.max(0, (inten - 1) * 0.28));
        var biasD = (diffuseSum / diffuseCnt) * wideKeep * liftKeep;
        // only the *upward* bias is removed. A back light legitimately darkens the
        // whole subject, and subtracting that would cancel it out.
        if (biasD > 1e-4) {
          for (var bj = 0; bj < n; bj++) b[bj] -= biasD;
        }
      }
      // local contrast: at this gain a face is a smooth solid, so its fine relief
      // was flattened into a plateau. Add the layer's own high-frequency part
      // back so noses and eye sockets stay readable.
      // Fine detail from the normal map itself: a small-radius high-pass. The
      // 2% pass below only restores mid frequencies; this one carries the
      // pore/fabric scale that a 4096 normal map actually contains.
      if (!(prep.softFine >= 0) || prep.softFine > 0) {
        var fineR = Math.max(1, Math.round(Math.min(w, h) * 0.0035));
        var fineLow = blur(b, w, h, fineR);
        var fineAmt = numOr(prep.softFine, 0.55);
        if (fineAmt > 0) {
          for (var fi = 0; fi < n; fi++) {
            var d = b[fi] - fineLow[fi];
            var limD = 0.02 + 0.05 * Math.min(1.6, fineAmt);
            if (d > limD) d = limD;
            else if (d < -limD) d = -limD;
            var vf = b[fi] + d * fineAmt;
            b[fi] = vf < 0 ? 0 : vf > 1 ? 1 : vf;
          }
        }
      }

      // 形体 (structure) is the user's softening control: when it is high the
      // local-contrast boost must step back, otherwise it re-sharpens the edge
      var lcAmt = 1.4 * (1 - 0.8 * clamp(numOr(prep.structure, 50) / 100, 0, 1));
      if (lcAmt > 0.05) {
        var lcR = Math.max(3, Math.round(Math.min(w, h) * 0.02));
        var lowP = blur(b, w, h, lcR);
        for (var lci = 0; lci < n; lci++) {
          var hl = b[lci] - lowP[lci];
          var v2 = b[lci] + hl * lcAmt;
          // soft saturation, not a hard clamp: a clamped plateau's border is a
          // razor edge — that is the "hard terminator" across the dress
          b[lci] = 0.5 + 0.5 * Math.tanh((v2 - 0.5) * 2.4);
        }
      }
      return { b: b, d: bDiffuse, s: specMap, neutral: sameLight, w: w, h: h, flat: field.flat };
    }

    var dirs = prep.softDirs || [prep.L];
    var dir0 = prep.L0;
    for (var j = 0; j < n; j++) {
      var a = sx[j];
      var c = sy[j];
      var inv = 1 / Math.sqrt(a * a + c * c + 1);
      var sum = 0;
      var sum0 = 0;
      for (var d = 0; d < dirs.length; d++) {
        var tt = (a * dirs[d][0] + c * dirs[d][1] + dirs[d][2]) * inv;
        if (tt > 0) sum += tt;
      }
      var t0 = (a * dir0[0] + c * dir0[1] + dir0[2]) * inv;
      if (t0 > 0) sum0 = t0;
      var v = 2 * gain * inten * (sum - sum0);
      b[j] = 0.5 + 0.5 * Math.tanh(v);
    }
    zeroMeanLayer(b, n, prep.subjectMask, w, h, w, h);
    // local contrast: broad shading saturates quickly (a face is a smooth solid
    // at this gain), so the fine relief was flattened. Add back the layer's own
    // high-frequency component to keep noses/eye sockets readable.
    var lcR = Math.max(3, Math.round(Math.min(w, h) * 0.02));
    var lowP = blur(b, w, h, lcR);
    for (var lci = 0; lci < n; lci++) {
      var hl = b[lci] - lowP[lci];
      var v2 = b[lci] + hl * 1.4;
      b[lci] = v2 < 0 ? 0 : v2 > 1 ? 1 : v2;
    }
    return { b: b, d: bDiffuse, s: specMap, neutral: false, w: w, h: h, flat: field.flat };
  }

  /**
   * Composite a greyscale lighting layer over the picture with soft-light.
   * opacity 0 leaves the picture untouched (identity still exact).
   */
  /**
   * 干净打光内核（3.60）：两尺度法线 + 线性差值照明 + 余量压缩 + 高光独立叠加。
   *
   * 和旧的柔光层相比：
   *  - 不再把明暗压成一层 0..1 的"软光"，而是算**能量**，在线性空间按余量加；
   *  - 法线分两个尺度：大尺度驱动明暗/高光，微细节只作很小的乘子，避免把
   *    法线图上的斑点放大成"脏交界线"；
   *  - 高光在合成之后叠加，强度滑杆能真的推动反光。
   */
  function buildCleanLight(field, prep, lum) {
    var w = field.w;
    var h = field.h;
    var n = w * h;

    // ---- 两尺度法线 ----
    // 「形体」决定大尺度法线有多平：数值越大，明暗只跟着大块面走
    var structN = clamp(numOr(prep.structure, 50) / 100, 0, 1);
    var r = Math.max(1, Math.round((0.002 + 0.012 * structN) * Math.min(w, h)));
    var sxS = boxBlur1(field.sx, w, h, r);
    var syS = boxBlur1(field.sy, w, h, r);
    var detailKeep = clamp(numOr(prep.relief, 100) / 100, 0, 1.5);
    var sxBase = sxS;
    var syBase = syS;
    var limit = 0.03 + 0.06 * clamp(numOr(prep.materialStrength, 0.6), 0, 1);
    var sx = new Float32Array(n);
    var sy = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var dx = clamp(field.sx[i] - sxS[i], -limit, limit) * detailKeep;
      var dy = clamp(field.sy[i] - syS[i], -limit, limit) * detailKeep;
      sx[i] = sxS[i] + dx;
      sy[i] = syS[i] + dy;
    }

    var L = prep.L || [0, 0, 1];
    // 原光方向必须带景深，否则「目标 == 原光」时仍差一个 z 分量，恒等破功。
    // （旧内核的 L0 没带 headZ，这里在新内核里自己算一份，不动旧路径。）
    var L0 = dirFromAzEl(numOr(prep.az0, 0), clamp(numOr(prep.el0, 40), 1, 89), numOr(prep.headZ, 0));
    var inten = clamp(numOr(prep.intensity, 1), 0, 4);
    var coneDeg = clamp(numOr(prep.beamCone, 60), 5, 150);
    var cosCone = Math.cos((coneDeg * Math.PI) / 360);
    var range = 0.25 + 1.1 * clamp(numOr(prep.softW, 0.6), 0, 1);
    var px = numOr(prep.lightX, 0.5) * w;
    var py = numOr(prep.lightY, 0.5) * h;
    var aimX = numOr(prep.aimU, 0.5) * w;
    var aimY = numOr(prep.aimV, 0.55) * h;
    // 行进方向（-L 的屏幕投影）
    var tx = -L[0];
    var ty = -L[1];
    var tl = Math.sqrt(tx * tx + ty * ty) || 1;
    tx /= tl;
    ty /= tl;

    var specAmt = clamp(numOr(prep.specular, 0), 0, 1);
    // 宽而低：指数太小会糊成全白，太大只有几个像素。6..30 是"一层反光"的区间
    var specExp = 2 + 6 * clamp(numOr(prep.materialStrength, 0.6), 0, 1);
    var specInten = 0.35 + 0.8 * inten;
    var amb = clamp(numOr(prep.ambient, 0.3), 0, 1);

    var E = new Float32Array(n);      // 漫反射能量
    var S = new Float32Array(n);      // 高光能量
    var Wt = new Float32Array(n);     // 光锥/距离权重（给丁达尔用）

    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var idx = y * w + x;
        var i3 = idx * 3;
        var nl = Math.sqrt(sx[idx] * sx[idx] + sy[idx] * sy[idx] + 1);
        var nxD = sx[idx] / nl;
        var nyD = sy[idx] / nl;
        var nzD = 1 / nl;
        var nlB = Math.sqrt(sxBase[idx] * sxBase[idx] + syBase[idx] * syBase[idx] + 1);
        var nxB = sxBase[idx] / nlB;
        var nyB = syBase[idx] / nlB;
        var nzB = 1 / nlB;

        var vx = x - px;
        var vy = y - py;
        var vl = Math.sqrt(vx * vx + vy * vy) || 1;
        vx /= vl;
        vy /= vl;
        var cosA = vx * tx + vy * ty;
        var cone = cosA <= -1 ? 0 : Math.pow(clamp((cosA - cosCone) / (1 - cosCone + 1e-6), 0, 1), 1.2);

        var ddx = x / w - numOr(prep.aimU, 0.5);
        var ddy = y / h - numOr(prep.aimV, 0.55);
        var distN = Math.sqrt(ddx * ddx + ddy * ddy) / range;
        var fall = 1 / (1 + distN * distN * 2.0);

        var gate = cone * fall;
        Wt[idx] = gate;

        // 暗部不信任法线细节：黑白平衡里，近黑的布料/发丝上估出来的法线经常把"凹"说成"凸"，
        // 于是暗部中间会冒出一块受光面。这里按"该像素在原图里有多亮"衰减细节，
        // 亮部照常用全部细节（布纹反光保留），暗部退回大尺度法线。
        var trust = 1;
        if (lum) {
          var lumPx = lum[idx];
          trust = lumPx < 0.06 ? 0.0 : lumPx > 0.18 ? 1.0 : (lumPx - 0.06) / 0.12;
        }
        var nx = nxB + (nxD - nxB) * trust;
        var ny = nyB + (nyD - nyB) * trust;
        var nz = nzB + (nzD - nzB) * trust;
        var nl2 = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= nl2; ny /= nl2; nz /= nl2;
        var nd = nx * L[0] + ny * L[1] + nz * L[2];
        var nd0 = nx * L0[0] + ny * L0[1] + nz * L0[2];
        // 软过渡（-0.12..0.30），交界是渐变而不是折角
        // 只让"朝向灯"的面受光：过渡带必须落在 nd>0 一侧。
        // 原来把 +0.12 的偏移加进来，导致 nd<0（背对灯）也会得到能量，
        // 于是凹处/背面也亮起来 —— 就是那块不该亮的布。
        var tNew = clamp(nd / 0.28, 0, 1);
        var tOld = clamp(nd0 / 0.28, 0, 1);
        var shNew = tNew * tNew * (3 - 2 * tNew);
        var shOld = tOld * tOld * (3 - 2 * tOld);
        var dn = shNew - shOld;
        if (dn < 0) dn *= 0.45;

        // 定向项（N·L 差值）+ 一点点"场上光"：只靠定向项的话，光只会落在
        // 少数正对灯的面上（手、脸），其余部位不动 —— 看着就像"光斑和蒙版错位"
        // 场上光衰减得更慢（sqrt）：这样整个人都会被抬起来一点，
        // 而不是只有锥体正中的手和脸
        // 场上光保留 35% 的底（不随锥体归零），但**黑阶不吃它**：
        // 纯黑（布料/发丝的死黑）必须保持黑，只有中间调以上才抬起，
        // 否则整幅就像蒙了一层灰。
        var lumSelf = lum ? lum[idx] : 0.5;
        var fillKeep = lumSelf < 0.04 ? 0 : lumSelf > 0.20 ? 1 : (lumSelf - 0.04) / 0.16;
        var fillAmt = inten * 0.20 * (0.35 + 0.65 * Math.sqrt(gate)) * (0.55 + 0.45 * nz) * fillKeep;
        var eRaw = inten * 0.55 * gate * dn * (0.8 + 0.5 * clamp(numOr(prep.materialStrength, 0.6), 0, 1)) + fillAmt;
        E[idx] = eRaw > 0 ? eRaw : 0;

        if (specAmt > 0) {
          // 高光只吃**大尺度**法线：微细节里的布料纹理不该决定反光，
          // 否则就是那些顺着布纹的白色条纹
          // 高光**吃完整法线**（大尺度 + 微细节）：布纹褶皱的反光就是质感所在
          var bnx = nx;
          var bny = ny;
          var bnz = nz;
          // 新光和原光的半向量都用同一种构造（L + view），
          // 这样"目标光 == 原光"时两项严格相等，恒等不破
          var hzl = L[2] + 1;
          var hll = Math.sqrt(L[0] * L[0] + L[1] * L[1] + hzl * hzl) || 1;
          var nh = clamp(bnx * (L[0] / hll) + bny * (L[1] / hll) + bnz * (hzl / hll), 0, 1);
          var h0z = L0[2] + 1;
          var h0l = Math.sqrt(L0[0] * L0[0] + L0[1] * L0[1] + h0z * h0z) || 1;
          var nh0 = clamp(bnx * (L0[0] / h0l) + bny * (L0[1] / h0l) + bnz * (h0z / h0l), 0, 1);
          var fres = 0.25 + 0.75 * Math.pow(1 - Math.max(0, bnz), 3);
          var sp = Math.pow(nh, specExp) - Math.pow(nh0, specExp);
          // 高光不受光锥硬门限制：只要表面朝向灯就会反光（旧内核也是这样），
          // 只乘以距离衰减，否则布料上的反光会被锥体切掉
          S[idx] = sp > 0 ? sp * specAmt * 3.0 * fres * specInten * fall : 0;
        }
      }
    }

    // 光实际转了多少度（给丁达尔/雾/投影用：光没动就不该出现这些）
    var dot = L[0] * L0[0] + L[1] * L0[1] + L[2] * L0[2];
    var turnDeg = (Math.acos(clamp(dot, -1, 1)) * 180) / Math.PI;

    // 不压暗：负能量在合成阶段没有意义（暗部已经有原图自己的明暗）
    for (i = 0; i < n; i++) if (E[i] < 0) E[i] = 0;

    // 光锥内归一化：宽光束不该因为面积变大而变暗
    var sum = 0;
    for (i = 0; i < n; i++) sum += E[i];
    var mean = sum / Math.max(1, n);
    if (mean > 1e-5) {
      var k = 1 / Math.sqrt(Math.max(0.035, mean));
      if (k > 1.6) k = 1.6;
      if (k < 0.5) k = 0.5;
      for (i = 0; i < n; i++) { E[i] *= k; S[i] *= Math.min(1.6, k); }
    }

    // 封顶 + 按褶皱尺度柔化：让亮斑是"一层反光"，不是一块过曝
    var cap = 0.12;
    for (i = 0; i < n; i++) if (E[i] > cap) E[i] = cap;
    var er2 = Math.max(1, Math.round(0.003 * Math.min(w, h)));
    var Es = boxBlur1(E, w, h, er2);
    for (i = 0; i < n; i++) E[i] = Es[i] * 0.85 + E[i] * 0.15;

    // 蒙版
    if (prep.subjectMask) {
      var mk = prep.subjectMask;
      for (var y2 = 0; y2 < h; y2++) {
        for (var x2 = 0; x2 < w; x2++) {
          var gx = Math.min(mk.w - 1, Math.max(0, Math.round((x2 / w) * (mk.w - 1))));
          var gy = Math.min(mk.h - 1, Math.max(0, Math.round((y2 / h) * (mk.h - 1))));
          var mv = clamp(mk.data[gy * mk.w + gx], 0, 1);
          var j = y2 * w + x2;
          E[j] *= mv;
          S[j] *= mv;
        }
      }
    }

    // 环境光：作为"已有补光"，压低新光的作用（和旧语义一致）
    var ambK = 1 - amb * 0.75;
    for (i = 0; i < n; i++) { E[i] *= ambK; }

    // 反光轻微连片：不模糊会变成颗粒，模糊太多会丢布纹
    var sr = Math.max(1, Math.round(0.0015 * Math.min(w, h)));
    var Sb = boxBlur1(S, w, h, sr);
    return { e: E, s: Sb, gate: Wt, w: w, h: h, turn: turnDeg };
  }

  /** 一维可分离盒式模糊（给两尺度法线用）。 */
  function boxBlur1(src, w, h, r) {
    if (!(r > 0)) return src.slice(0);
    var n = w * h;
    var tmp = new Float32Array(n);
    var out = new Float32Array(n);
    var x;
    var y;
    var acc;
    for (y = 0; y < h; y++) {
      var row = y * w;
      acc = 0;
      for (x = -r; x <= r; x++) acc += src[row + (x < 0 ? 0 : x >= w ? w - 1 : x)];
      for (x = 0; x < w; x++) {
        tmp[row + x] = acc / (2 * r + 1);
        var ox = x - r;
        var ix = x + r + 1;
        acc -= src[row + (ox < 0 ? 0 : ox >= w ? w - 1 : ox)];
        acc += src[row + (ix < 0 ? 0 : ix >= w ? w - 1 : ix)];
      }
    }
    for (x = 0; x < w; x++) {
      acc = 0;
      for (y = -r; y <= r; y++) acc += tmp[(y < 0 ? 0 : y >= h ? h - 1 : y) * w + x];
      for (y = 0; y < h; y++) {
        out[y * w + x] = acc / (2 * r + 1);
        var oy = y - r;
        var iy = y + r + 1;
        acc -= tmp[(oy < 0 ? 0 : oy >= h ? h - 1 : oy) * w + x];
        acc += tmp[(iy < 0 ? 0 : iy >= h ? h - 1 : iy) * w + x];
      }
    }
    return out;
  }

  /**
   * 干净内核的附加项：丁达尔光柱、景深雾、投影（可正可负）。
   * 全部按"光是否真的转向了"缩放（lightTurn），保证目标光==原光时严格为 0。
   */
  function cleanExtras(src, w, h, comps, prep, gate, turnDeg) {
    var n = w * h;
    var out = new Float32Array(n);
    var veil = new Float32Array(n);
    var turnK = clamp(numOr(turnDeg, 0) / 45, 0, 1);
    if (turnK <= 0.001) return { add: out, veil: veil };

    if (numOr(prep.tyndall, 0) > 0.001) {
      var lum = new Float32Array(n);
      for (var i = 0; i < n; i++) {
        var q = i * comps;
        lum[i] = (src[q] * 0.299 + src[q + 1] * 0.587 + src[q + 2] * 0.114) / 255;
      }
      var band = new Float32Array(n);
      var rays = shaftField(w, h, {
        outBand: band,
        cx: numOr(prep.lightX, 0.5),
        cy: numOr(prep.lightY, 0.5),
        axis: numOr(prep.beamAxis, 0),
        coneDeg: clamp(numOr(prep.beamCone, 60), 5, 150),
        count: Math.max(1, Math.round(numOr(prep.beamCount, 4))),
        cloudScale: 3.2,
        blur: 0.42,
        seed: 5
      });
      var glow = tyndallField(lum, w, h, numOr(prep.lightX, 0.5), numOr(prep.lightY, 0.5), { threshold: 0.45 });
      var tk = clamp(numOr(prep.tyndall, 0), 0, 1) * 0.9 * turnK;
      for (var j = 0; j < n; j++) {
        var r = Math.min(1, rays[j] + glow[j] * 0.45 * band[j]);
        out[j] += r * tk * (0.35 + 0.65 * gate[j]);
      }
    }

    // 雾 = 向"空气色"混合（提亮 + 降对比 + 冷调），再叠一层低频絮状起伏，
    // 这样才有空间感；单纯加灰阶只会"发灰"，看着不像雾。
    if (numOr(prep.hazeStrength, 0) > 0.001) {
      var hazeAmt = clamp(numOr(prep.hazeStrength, 0), 0, 1) * 0.26 * turnK;
      var lx0 = numOr(prep.lightX, 0.5);
      var ly0 = numOr(prep.lightY, 0.5);
      var mk2 = prep.subjectMask;
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var ddx = x / w - lx0;
          var ddy = y / h - ly0;
          var dd = Math.min(1.4, Math.sqrt(ddx * ddx + ddy * ddy));
          // 距离灯越远雾越厚；再乘一层慢变化的絮状噪声（0.55..1.0）
          var nv = 0.72 + 0.28 * valueNoise((x / w) * 3.1 + 11, (y / h) * 2.2 + 5, 9);
          var hzv = hazeAmt * Math.min(1, dd * 1.15) * nv;
          if (mk2) {
            var gx2 = Math.min(mk2.w - 1, Math.max(0, Math.round((x / w) * (mk2.w - 1))));
            var gy2 = Math.min(mk2.h - 1, Math.max(0, Math.round((y / h) * (mk2.h - 1))));
            // 雾也在主体上（空气是到处都有的），只是略薄一点：
            // 完全排除主体会在人物轮廓上留下一圈"雾的边界"，看着就像蒙版偏移
            hzv *= 1 - clamp(mk2.data[gy2 * mk2.w + gx2], 0, 1) * 0.35;
          }
          veil[y * w + x] = clamp(hzv, 0, 0.8);
        }
      }
    }

    var shAmt = clamp(numOr(prep.shadow, 0), 0, 1) * turnK;
    var mk = prep.subjectMask;
    if (shAmt > 0.001 && mk) {
      var sAz = (numOr(prep.az, 0) * Math.PI) / 180;
      var sEl = (numOr(prep.el, 40) * Math.PI) / 180;
      var dirX = Math.sin(sAz) * Math.cos(sEl);
      var dirY = -Math.cos(sAz) * Math.cos(sEl);
      var bounds = maskBounds(mk);
      var phys = bounds ? bounds.height / Math.max(0.25, Math.tan(Math.max(0.15, sEl))) : 0.2;
      var len = clamp(phys, 0.05, 0.55);
      var sh = castShadowField(mk, mk.w, mk.h, { dirX: dirX, dirY: dirY, length: len });
      var ct = castShadowField(mk, mk.w, mk.h, { dirX: dirX, dirY: dirY, length: 0.05, steps: 8 });
      for (var y2 = 0; y2 < h; y2++) {
        for (var x2 = 0; x2 < w; x2++) {
          var gx = Math.min(mk.w - 1, Math.max(0, Math.round((x2 / w) * (mk.w - 1))));
          var gy = Math.min(mk.h - 1, Math.max(0, Math.round((y2 / h) * (mk.h - 1))));
          var sv = sh[gy * mk.w + gx] * 0.55 + ct[gy * mk.w + gx] * 0.35;
          if (sv > 0.001) out[y2 * w + x2] -= sv * shAmt;
        }
      }
    }
    return { add: out, veil: veil };
  }

  /**
   * 把干净内核的结果合成到像素上：线性空间、按余量压缩，高光最后叠加。
   */
  function applyCleanLight(src, w, h, comps, light, prep, extra) {
    var out = new Uint8Array(w * h * comps);
    var E = light.e;
    var S = light.s;
    var tint = prep.lightColor || [1, 1, 1];
    var ex = extra || null;
    var inv = 1 / 2.4;
    // 光照图可能比图像小（预览/应用都会降分辨率）：按比例采样，
    // 否则高度差一像素就会留一条没写过的黑边
    var lw = light.w;
    var lh = light.h;
    var sameSize = lw === w && lh === h;
    for (var i = 0; i < w * h; i++) {
      var o = i * comps;
      var li = i;
      if (!sameSize) {
        var px = i % w;
        var py = (i - px) / w;
        var lx = lw === w ? px : Math.min(lw - 1, Math.floor((px * lw) / w));
        var ly = lh === h ? py : Math.min(lh - 1, Math.floor((py * lh) / h));
        li = ly * lw + lx;
      }
      var e = E[li];
      var sp = S[li];
      var add = ex ? (ex.add ? ex.add[li] : ex[li]) : 0;   // 丁达尔/阴影的加性项
      var veilAmt = ex && ex.veil ? ex.veil[li] : 0;       // 空气雾：向雾色混合的比例
      for (var c = 0; c < 3; c++) {
        var v = src[o + c] / 255;
        var lin = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
        var head = lin < 0.996 ? 0.996 - lin : 0.004;
        // 能量按像素自身亮度缩放：黑衣服上"加 0.35 线性"会变成白斑，
        // 真实的光是让亮的地方更亮，暗部只轻微抬起
        // 黑阶不抬：这是旧柔光内核"受光面最自然"的关键 —— 死黑保持死黑。
        // 只在有亮度的地方加光，中间调上升最快。
        var eScaled = e * Math.max(0, Math.min(1, (lin - 0.006) * 4.2));
        var gain = head * (1 - Math.exp(-eScaled / head));
        var lin2 = lin + gain * tint[c];
        if (sp > 0) {
          var head2 = lin2 < 0.996 ? 0.996 - lin2 : 0.004;
          lin2 += head2 * (1 - Math.exp(-sp / head2));
        }
        if (veilAmt > 0.0005) {
          // 向"空气色"混合：同时提亮暗部、压低对比，才像空气
          // 雾色本身不能太亮，否则夜色照片会被整层抬成中灰（那是发灰，不是雾）
          var fogC = (prep.fogColor ? prep.fogColor[c] : tint[c]) * 0.26;
          lin2 = lin2 * (1 - veilAmt) + fogC * veilAmt;
        }
        if (add > 0) {
          var head3 = lin2 < 0.996 ? 0.996 - lin2 : 0.004;
          lin2 += head3 * (1 - Math.exp(-add / head3));
        } else if (add < 0) {
          lin2 *= 1 + add * 0.9;
          if (lin2 < 0) lin2 = 0;
        }
        if (lin2 < 0) lin2 = 0; else if (lin2 > 1) lin2 = 1;
        var srgb = lin2 <= 0.0031308 ? lin2 * 12.92 : 1.055 * Math.pow(lin2, inv) - 0.055;
        if (srgb < 0) srgb = 0; else if (srgb > 1) srgb = 1;
        out[o + c] = Math.round(srgb * 255);
      }
      for (var c2 = comps > 3 ? 3 : comps; c2 < comps; c2++) out[o + c2] = src[o + c2];
    }
    return out;
  }

  function applySoftLight(src, w, h, comps, lightMap, prep) {
    var out = new Uint8Array(w * h * comps);
    var mw = lightMap.w;
    var mh = lightMap.h;
    // 形体 = how soft the shading is. This is the one place both the lamp path
    // and the directional fallback go through, so the slider can't be half-dead.
    var bf = lightMap.b;
    // 高光图（可能不存在）：在合成之后 screen 叠加，暗布褶皱才有反光
    var specArr = lightMap.s || null;
    var specAddGain = clamp(numOr(prep.specAddGain, 1), 0, 3);
    var softR = Math.round(numOr(prep.radius, 1) - 1);
    if (softR >= 1) {
      if (lightMap.d) {
        // blur only the diffuse shading: blurring the whole layer also smeared
        // the catchlight into a grey blob
        var dSmooth = blur(lightMap.d, mw, mh, softR);
        var bMix = new Float32Array(mw * mh);
        for (var bi4 = 0; bi4 < bMix.length; bi4++) {
          bMix[bi4] = dSmooth[bi4] + (bf[bi4] - lightMap.d[bi4]);
        }
        bf = bMix;
      } else {
        bf = blur(bf, mw, mh, softR);
      }
    }
    // low-passed copy for the gel weight (see the tint line below)
    // radius scales with the map: a fixed 3 px blurred less than 0.2% of the
    // frame, which left mid-frequency colour patches from normal noise intact
    var smoothB = blur(bf, mw, mh, Math.max(2, Math.round(mw * 0.012)));
    var op = clamp(numOr(prep.softOpacity, 0.75), 0, 1);
    // 强度高时整体权重也要上去，否则 325% 只是"更硬"而不是"更亮"
    var opByInten = clamp((clamp(numOr(prep.intensity, 1), 0, 10) - 1) * 0.36, 0, 1);
    if (opByInten > op) op = opByInten;
    // soft light alone caps at ±50% brightness, so a "full power" relight never
    // looked exposed. Above 100% the bright side also gets a real burn.
    var intenA = clamp(numOr(prep.intensity, 1), 0, 10);
    var expoA = clamp(numOr(prep.exposure, 1), 0.125, 8);
    var prepSubjectOnly = clamp(numOr(prep.subjectOnly, 0), 0, 1);
    // a Photoshop selection (subject) confines the effect to that area
    var mask = featherMask(prep.subjectMask || null, prep.maskFeather);
    var shadow = null;
    var contact = null;
    // god rays: bright emitters smeared away from the light, added on top
    var rays = null;
    if (prep.tyndall > 0.001) {
      var lw = lightMap.w;
      var lh = lightMap.h;
      var lum = new Float32Array(lw * lh);
      for (var yy = 0; yy < lh; yy++) {
        var sy2 = Math.min(h - 1, Math.floor(((yy + 0.5) * h) / lh));
        for (var xx = 0; xx < lw; xx++) {
          var sx2 = Math.min(w - 1, Math.floor(((xx + 0.5) * w) / lw));
          var q2 = (sy2 * w + sx2) * comps;
          lum[yy * lw + xx] = (src[q2] * 0.299 + src[q2 + 1] * 0.587 + src[q2 + 2] * 0.114) / 255;
        }
      }
      var rcx = prep.lightX;
      var rcy = prep.lightY;
      // discrete shafts from the light position …
      // the shafts must obey the same beam angle as the on-image cone: the fan
      // spans the cone, and each ray is a slice of it (so more rays = thinner)
      // a trapezoid sheaf: narrow at the lamp, widening with 光束张角
      var coneA = clamp(numOr(prep.beamCone, 60), 5, 150);
      var bandMask = new Float32Array(lw * lh);
      rays = shaftField(lw, lh, {
        outBand: bandMask,
        cx: prep.lightX,
        cy: prep.lightY,
        axis: prep.beamAxis,
        coneDeg: coneA,
        count: Math.max(1, Math.round(prep.beamCount || 4)),
        cloudScale: 3.2,
        // 动感模糊长度 = 沿光方向的拖尾长度：0.14 只有画幅的 14%，看着像一团雾；
        // 0.42 才能拖出贯穿画面的光柱感
        blur: 0.42,
        seed: 5
      });
      // … plus a faint atmospheric glow around them
      var glow = tyndallField(lum, lw, lh, rcx, rcy, { threshold: 0.45 });
      // the glow may only soften the band — otherwise it lights the whole frame
      // and 光束张角 stops controlling where the tyndall shows up
      for (var gi = 0; gi < rays.length; gi++) {
        rays[gi] = Math.min(1, rays[gi] + glow[gi] * 0.45 * (bandMask ? bandMask[gi] : 0));
      }
    }

    var shadowAmt = prep.shadow * clamp((prep.lightTurn || 0) / 60, 0, 1);
    if (mask && shadowAmt > 0.001) {
      var sAz = (prep.az * Math.PI) / 180;
      var sEl = (prep.el * Math.PI) / 180;
      var dirX = Math.sin(sAz) * Math.cos(sEl);
      var dirY = -Math.cos(sAz) * Math.cos(sEl);
      var bounds = maskBounds(mask);
      // a subject of height H casts a shadow of about H / tan(elevation);
      // for a standing person this starts at the feet, which is what makes it
      // read as a person's shadow instead of a halo
      var phys = bounds ? bounds.height / Math.max(0.25, Math.tan(Math.max(0.15, sEl))) : 0.2;
      var len = clamp(phys, 0.05, 0.55);
      shadow = castShadowField(mask, mw, mh, { dirX: dirX, dirY: dirY, length: len });
      // contact shadow: a short, slightly harder darkening right at the base
      contact = castShadowField(mask, mw, mh, { dirX: dirX, dirY: dirY, length: 0.05, steps: 8 });
    }
    var tr = prep.tint[0];
    var tg = prep.tint[1];
    var tb = prep.tint[2];
    var sxr = mw / w;
    var syr = mh / h;

    for (var y = 0; y < h; y++) {
      var v = (y + 0.5) * syr - 0.5;
      if (v < 0) v = 0;
      var y0 = v | 0;
      if (y0 >= mh) y0 = mh - 1;
      var fy = v - y0;
      var y1 = y0 + 1 >= mh ? mh - 1 : y0 + 1;
      for (var x = 0; x < w; x++) {
        var u = (x + 0.5) * sxr - 0.5;
        if (u < 0) u = 0;
        var x0 = u | 0;
        if (x0 >= mw) x0 = mw - 1;
        var fx = u - x0;
        var x1 = x0 + 1 >= mw ? mw - 1 : x0 + 1;
        var t0 = bf[y0 * mw + x0] + (bf[y0 * mw + x1] - bf[y0 * mw + x0]) * fx;
        var t1 = bf[y1 * mw + x0] + (bf[y1 * mw + x1] - bf[y1 * mw + x0]) * fx;
        var bb = t0 + (t1 - t0) * fy;
        var smIdx = 0;
        if (specArr) {
          var smx = Math.min(mw - 1, Math.max(0, Math.round((x / w) * (mw - 1))));
          var smy = Math.min(mh - 1, Math.max(0, Math.round((y / h) * (mh - 1))));
          smIdx = smy * mw + smx;
        }
        var rayV = 0;
        if (rays) {
          var r0 = rays[y0 * mw + x0] + (rays[y0 * mw + x1] - rays[y0 * mw + x0]) * fx;
          var r1 = rays[y1 * mw + x0] + (rays[y1 * mw + x1] - rays[y1 * mw + x0]) * fx;
          rayV = r0 + (r1 - r0) * fy;
        }
        var opEff = op;
        if (mask) {
          // bilinear: nearest sampling stepped every mask pixel, which at 9504/1024
          // is ~9 image pixels and read as a stair-stepped hard edge
          var mu = (x / w) * (mask.w - 1);
          var mv = (y / h) * (mask.h - 1);
          var gx = Math.min(mask.w - 1, Math.max(0, Math.floor(mu)));
          var gy = Math.min(mask.h - 1, Math.max(0, Math.floor(mv)));
          var gx1 = Math.min(mask.w - 1, gx + 1);
          var gy1 = Math.min(mask.h - 1, gy + 1);
          var fx2 = mu - gx;
          var fy2 = mv - gy;
          var m00 = mask.data[gy * mask.w + gx];
          var m10 = mask.data[gy * mask.w + gx1];
          var m01 = mask.data[gy1 * mask.w + gx];
          var m11 = mask.data[gy1 * mask.w + gx1];
          var mv2b = (m00 * (1 - fx2) + m10 * fx2) * (1 - fy2) + (m01 * (1 - fx2) + m11 * fx2) * fy2;
          // 主体限制 must scale the mask, otherwise the slider did nothing here
          opEff = op * (1 - prepSubjectOnly + prepSubjectOnly * mv2b);
        }
        var q = (y * w + x) * comps;
        var ch = [src[q], src[q + 1], src[q + 2]];
        var a0 = (src[q] * 0.299 + src[q + 1] * 0.587 + src[q + 2] * 0.114) / 255;
        var mul = [tr, tg, tb];
        for (var ci = 0; ci < 3; ci++) {
          var a = ch[ci] / 255;
          var sl = bb < 0.5 ? 2 * a * bb + a * a * (1 - 2 * bb) : 2 * a * (1 - bb) + Math.sqrt(a) * (2 * bb - 1);
          var val = a * (1 - opEff) + sl * opEff;
          if (rayV > 0) {
            var haze = 0.5 + 0.5 * (1 - (a0 === undefined ? 0 : a0));
            // shafts live in the environment: fully faded out on the subject
            // (a mask edge means "this is the person", and light shafts are the
            // air behind them, not something painted onto the face)
            var maskW = 1;
            if (mask) {
              var mk2 = mask.w;
              var mkh2 = mask.h;
              var mgx2 = Math.min(mk2 - 1, Math.max(0, Math.round((x / w) * (mk2 - 1))));
              var mgy2 = Math.min(mkh2 - 1, Math.max(0, Math.round((y / h) * (mkh2 - 1))));
              var mval2 = mask.data[mgy2 * mk2 + mgx2];
              maskW = 1 - mval2;
              maskW = maskW * maskW; // keep the subject clean right up to the edge
            }
            // depth-aware haze: shafts thicken in the distance and thin out up close
            var depthW = 0.5;
            if (prep.hazeMap) {
              var hm = prep.hazeMap;
              var hgx = Math.min(hm.w - 1, Math.max(0, Math.round((x / w) * (hm.w - 1))));
              var hgy = Math.min(hm.h - 1, Math.max(0, Math.round((y / h) * (hm.h - 1))));
              depthW = hm.data[hgy * hm.w + hgx];
            }
            var depthMul = 1 - prep.hazeStrength * (0.75 - 0.9 * depthW);
            depthMul = depthMul < 0.15 ? 0.15 : depthMul > 1.6 ? 1.6 : depthMul;
            var bcount = prep.beamCount || 3;
            var norm = Math.min(1.6, 2.4 / Math.max(1, Math.sqrt(bcount)));
            // the haze is spread wide, so it needs a healthy gain to read on screen
            // 2.4 was far too hot: against a dark frame one shaft became a solid
            // pale band (a +140 level jump). 0.75 keeps it as a veil.
            var beamAmt = rayV * prep.tyndall * 0.75 * norm * haze * maskW * depthMul;
            // screen blend, tinted by the light colour: light accumulates
            // without flattening the picture and warm light gives warm shafts
            var tinted = beamAmt * mul[ci];
            val = 1 - (1 - val) * (1 - Math.min(0.85, tinted));
          }
          // 景深雾 in 柔光: air thickens away from the lamp, so the slider reads even
          // where no shaft happens to fall (it only existed in the ratio path)
          if (prep.hazeStrength > 0.001 && maskW > 0.5) {
            var fdx = x / w - numOr(prep.lightX, 0.5);
            var fdy = y / h - numOr(prep.lightY, 0.5);
            var fdist = Math.sqrt(fdx * fdx + fdy * fdy);
            var fogA = prep.hazeStrength * 0.05 * fdist * maskW;
            if (fogA > 0.0005) val = 1 - (1 - val) * (1 - Math.min(0.25, fogA));
          }
          if (shadow) {
            var shx = Math.min(mw - 1, Math.max(0, Math.round((x / w) * (mw - 1))));
            var shy = Math.min(mh - 1, Math.max(0, Math.round((y / h) * (mh - 1))));
            var sh = shadow[shy * mw + shx];
            if (sh > 0 || (contact && contact[shy * mw + shx] > 0.05)) {
              // the mask has its own resolution and stride
              var mk = mask.w;
              var mkh = mask.h;
              var mgx = Math.min(mk - 1, Math.max(0, Math.round((x / w) * (mk - 1))));
              var mgy = Math.min(mkh - 1, Math.max(0, Math.round((y / h) * (mkh - 1))));
              var outside = 1 - mask.data[mgy * mk + mgx];
              var ct = contact ? contact[shy * mw + shx] : 0;
              var k = 1 - shadowAmt * outside * (sh * 0.85 + ct * 0.5);
              if (k < 0.08) k = 0.08;
              val *= k;
            }
          }
          // colour temperature is a gel on the *new light*: weight it by how much
          // this pixel was lit, otherwise it just re-grades the whole subject
          // use the *smoothed* layer for the gel weight: taking it from the raw
          // layer made the colour vary with normal noise, which showed up as
          // coloured blotches on smooth skin
          // bilinear on the smoothed layer as well: nearest sampling made the gel
          // weight step every map pixel, which at 9504/1600 is ~6 image px and
          // read as colour blocks
          var bbGel = bb;
          if (smoothB) {
            var sA = smoothB[y0 * mw + x0] + (smoothB[y0 * mw + x1] - smoothB[y0 * mw + x0]) * fx;
            var sB = smoothB[y1 * mw + x0] + (smoothB[y1 * mw + x1] - smoothB[y1 * mw + x0]) * fx;
            bbGel = sA + (sB - sA) * fy;
          }
          // take the *darker* of raw/smoothed: the blur bleeds bright neighbours
          // into the shadow, and the gel then tinted the shadow side too
          var bbGelUse = bbGel < bb ? bbGel : bb;
          var litW = (bbGelUse - 0.5) * 2;
          if (litW < 0) litW = 0;
          else if (litW > 1) litW = 1;
          // a gel tints the lit side (the shadow side must stay neutral, which is
          // what the user asked for). The weight comes from the *low-passed*
          // layer so it no longer tracks the normal map's local noise.
          val *= 1 + (mul[ci] - 1) * opEff * litW * 3.2;
          // over-drive: the part of the layer that brightens keeps pushing past
          // what soft light can do, which is what "more exposure" feels like
          // 曝光 works in 柔光 too (it only existed in the ratio path)
          // 曝光 now only pushes the *lit* part (user选择 B): weight it by the mask
          // and by how lit this pixel is, so the background and shadows stay put
          if (expoA !== 1) {
            var litW2 = litW + (bbGel - 0.5) * 0.2;
            if (litW2 < 0) litW2 = 0;
            else if (litW2 > 1) litW2 = 1;
            val *= 1 + (expoA - 1) * opEff * litW2;
          }
          if (intenA > 1.02 && bb > 0.5) {
            // a power curve keeps 215% and 400% apart; a linear one capped out
            var push = (Math.pow(intenA, 1.3) - 1) * 0.14 * (bb - 0.5) * 2 * opEff;
            if (push > 0) val += (1 - val) * Math.min(0.9, push);
          }
          // Soft light cannot lift near-black: black hair stays black no matter
          // how strong the light is. Add a small additive term on the *lit* side
          // so dark surfaces still catch light.
          // Soft light alone tops out: at 300 %+ the picture barely got brighter.
          // Above 150 % blend towards a screen pass, so 强度 has real headroom.
          if (intenA > 1.5) {
            var litAmt2 = (bb - 0.5) * 2;
            if (litAmt2 > 0) {
              if (litAmt2 > 1) litAmt2 = 1;
              var kScreen = Math.min(0.85, (intenA - 1.5) / 2.0) * opEff;
              if (kScreen > 0.001) {
                var screenV = 1 - (1 - val) * (1 - litAmt2);
                val = val + (screenV - val) * kScreen;
              }
            }
          }
          if (intenA > 1.02 && bb > 0.5 && srcV < 0.25) {
            var addDark = (Math.pow(intenA, 1.15) - 1) * 0.055 * litW2 * opEff * (0.25 - srcV) * 4;
            if (addDark > 0) val += Math.min(0.18, addDark);
          }
          // Soft-lift: compress *how much* this render raised the pixel, never the
          // pixel itself — so identity stays exact, while a near-white dress no
          // longer slams into 255 (the clip boundary was the razor terminator).
          var srcV = src[q + ci] / 255;
          var lift = val - srcV;
          if (lift > 0.02) {
            var head = Math.max(0.03, 0.995 - srcV);   // never reach 255
            val = srcV + head * (1 - Math.exp(-lift / head));
          } else if (val > 0.995 && srcV < 0.99) {
            // guard: a bright-but-not-white pixel must not be pushed to pure white
            val = 0.995;
          }
          // 褶皱反光：在所有变换之后单独 screen 一层高光。
          // 柔光层对暗部压缩太狠，暗衣服上的受光面几乎看不出来；
          // 这一步是"加光"，不动黑位（也是旧内核里最自然的那种反光）。
          if (specArr) {
            // 反光按**像素自身亮度**给：暗处（黑布、黑发）只有很淡的一层，
            // 亮处才明显。绝对值叠加会在暗处直接烧成白斑。
            var sAmt = specArr[smIdx] * specAddGain * (0.10 + 0.90 * a);
            if (sAmt > 0.0005) {
              var specVal = Math.min(0.45, sAmt * 2.4);
              val = 1 - (1 - val) * (1 - specVal);
            }
          }
          out[q + ci] = val <= 0 ? 0 : val >= 1 ? 255 : (val * 255 + 0.5) | 0;
        }
        if (comps === 4) out[q + 3] = src[q + 3];
      }
    }
    return out;
  }

  function buildLightMap(lum, w, h, prep) {
    var base = blur(lum, w, h, prep.radius);
    var n = w * h;
    var m = new Float32Array(n);
    var sp = new Float32Array(n);

    var range = percentiles(base, 0.02, 0.995);
    var lo = range[0];
    var span = range[1] - range[0];
    for (var i0 = 0; i0 < n; i0++) m[i0] = 1; // flat image -> untouched
    if (!(span > FLAT_RANGE)) {
      return { m: m, s: sp, w: w, h: h, flat: true, lo: lo, span: span };
    }

    var invSpan = 1 / span;
    var o = prep.L0;
    var nl = prep.L;
    var nh = prep.H;
    var nh0 = prep.H0;
    var amb = prep.ambient;
    var inten = prep.intensity;
    var relief = prep.relief;
    var doSpec = prep.specular > 0;
    // point-lamp geometry: [x, y, height, refX, refY] in map pixels
    // when the lamp is literally the same as the original one the multiplier has
    // to be exactly 1, so compare the directions/positions once here
    var sameLight =
      prep.pointLight &&
      Math.abs((prep.lightX || 0) - (isFinite(prep.lightX0) ? prep.lightX0 : prep.lightX || 0)) < 1e-3 &&
      Math.abs((prep.lightY || 0) - (isFinite(prep.lightY0) ? prep.lightY0 : prep.lightY || 0)) < 1e-3 &&
      nl[0] * o[0] + nl[1] * o[1] + nl[2] * o[2] > 0.99995;
    var lampPos = null;
    if (prep.pointLight) {
      var zl2 = 1.15 * Math.min(w, h);
      lampPos = [
        clamp(numOr(prep.lightX, 0.5), -0.6, 1.6) * w,
        clamp(numOr(prep.lightY, 0.5), -0.6, 1.6) * h,
        zl2,
        clamp(numOr(prep.lightX0, prep.lightX), -0.6, 1.6) * w,
        clamp(numOr(prep.lightY0, prep.lightY), -0.6, 1.6) * h
      ];
    }

    for (var y = 0; y < h; y++) {
      var row = y * w;
      var up = (y > 0 ? y - 1 : 0) * w;
      var dn = (y < h - 1 ? y + 1 : h - 1) * w;
      for (var x = 0; x < w; x++) {
        var i = row + x;
        var s = (base[i] - lo) * invSpan;
        if (s < 0) s = 0;
        // Soft knee near 1: a hard clamp collapses the light cone to a point and
        // leaves a visible band where the brightest area saturates.
        if (s > 0.94) s = 0.94 + 0.06 * Math.tanh((s - 0.94) / 0.06);

        // gradient of the form, pointing toward the lit side
        var xl = x > 0 ? x - 1 : 0;
        var xr = x < w - 1 ? x + 1 : w - 1;
        var gx = (base[row + xr] - base[row + xl]) * 0.5;
        var gy = (base[dn + x] - base[up + x]) * 0.5;

        // the normal leans away from the bright side, inside the cone of
        // half angle acos(s) around the original light
        var gL = gx * o[0] + gy * o[1];
        var vx = -gx + gL * o[0];
        var vy = -gy + gL * o[1];
        var vz = gL * o[2];
        var vlen = Math.sqrt(vx * vx + vy * vy + vz * vz);
        var sn = Math.sqrt((1 - s) * (1 + s));
        var nx;
        var ny;
        var nz;
        if (vlen > 1e-9) {
          var k = sn / vlen;
          nx = s * o[0] + vx * k;
          ny = s * o[1] + vy * k;
          nz = s * o[2] + vz * k;
        } else {
          // no gradient: keep N.L0 == s by tilting inside the light cone
          var ul = Math.sqrt(o[0] * o[0] * o[2] * o[2] + o[1] * o[1] * o[2] * o[2] + (1 - o[2] * o[2]) * (1 - o[2] * o[2]));
          if (ul > 1e-9) {
            var ux = (-o[0] * o[2]) / ul;
            var uy = (-o[1] * o[2]) / ul;
            var uz = (1 - o[2] * o[2]) / ul;
            nx = s * o[0] + ux * sn;
            ny = s * o[1] + uy * sn;
            nz = s * o[2] + uz * sn;
          } else {
            nx = s * o[0];
            ny = s * o[1];
            nz = s * o[2] + sn;
          }
        }

        // a *lamp* has a position: the direction to the light changes across the
        // frame. Using a single directional vector is why the ratio path ignored
        // where the lamp sits.
        var ndl;
        var ndl0;
        if (lampPos) {
          var dxl = x - lampPos[0];
          var dyl = y - lampPos[1];
          var dzl = lampPos[2];
          var rl2 = Math.sqrt(dxl * dxl + dyl * dyl + dzl * dzl) || 1;
          ndl = (nx * dxl + ny * dyl + nz * dzl) / rl2;
          var d0x = x - lampPos[3];
          var d0y = y - lampPos[4];
          var rl0 = Math.sqrt(d0x * d0x + d0y * d0y + dzl * dzl) || 1;
          ndl0 = (nx * d0x + ny * d0y + nz * dzl) / rl0;
        } else {
          ndl = nx * nl[0] + ny * nl[1] + nz * nl[2];
          ndl0 = s;
        }
        if (ndl < 0) ndl = 0;
        // the *original* shading is whatever the photo shows, i.e. `s` — using a
        // guessed original lamp position here only weakened the effect
        var old = sameLight ? amb + inten * ndl : amb + s;
        if (sameLight) ndl = ndl; // ratio becomes exactly 1 below
        if (old < 0.02) old = 0.02;
        var ratio = (amb + inten * ndl) / old;
        if (relief !== 1) ratio = 1 + (ratio - 1) * relief;
        // Deep shadows are where a single image says the least (they may be
        // dark *albedo* rather than unlit), so damp the effect there instead of
        // lifting black backgrounds.
        // A pure `s * 10` killed the effect on genuinely dark photos (their
        // luminance is ~0.03, so 97 % of the ratio was damped away). Keep a
        // floor so dark subjects still respond, without lifting pure black.
        var guard = 0.4 + 0.6 * (s * 8 > 1 ? 1 : s * 8);
        ratio = 1 + (ratio - 1) * guard;
        ratio = softRatio(ratio, prep.ratioMin, prep.ratioMax, prep.ratioSoft);
        m[i] = ratio;

        if (doSpec) {
          var ndh = nx * nh[0] + ny * nh[1] + nz * nh[2];
          var ndh0 = nx * nh0[0] + ny * nh0[1] + nz * nh0[2];
          var v = ndh > 0 ? ndh * ndh : 0;
          v *= v;
          v *= v;
          v *= v;
          var v0 = ndh0 > 0 ? ndh0 * ndh0 : 0;
          v0 *= v0;
          v0 *= v0;
          v0 *= v0;
          // only the highlight the new light *adds*: at L1 == L0 this is 0, so
          // the identity stays exact even with the slider up
          var dv = v - v0;
          sp[i] = dv > 0 ? dv * prep.specular : 0;
        }
      }
    }
    // The multiplier is a lighting field: it should have no hard edges.
    var softM = blur(m, w, h, Math.max(2, Math.round(prep.radius * 0.35)));
    return { m: softM, s: sp, w: w, h: h, flat: false, lo: lo, span: span };
  }

  /**
   * Normalised luminance as a shading estimate (same convention as the SFS
   * path): 0 = unlit, 1 = fully lit. Used to calibrate a depth map.
   */
  function shadingFromLuminance(lum, w, h) {
    var base = blur(lum, w, h, 1 + 0.02 * Math.min(w, h));
    var pr = percentiles(base, 0.02, 0.985);
    var lo = pr[0];
    var span = pr[1] - pr[0];
    var out = new Float32Array(w * h);
    if (!(span > FLAT_RANGE)) return { s: out, flat: true };
    var inv = 1 / span;
    for (var i = 0; i < w * h; i++) {
      var v = (base[i] - lo) * inv;
      out[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
    return { s: out, flat: false };
  }

  /* ------------------------------------------------------------------ *
   * depth / normal driven path
   * ------------------------------------------------------------------ */

  /**
   * Convert a depth map (single channel, 255 = near) into normal slopes.
   * Percentile normalisation + a small blur make it insensitive to the depth
   * range and to the noise / "cardboard cut-out" look of predicted depth.
   *
   *   normals = { sx, sy, w, h }  with  N = (sx, sy, 1) / |...|
   *
   * `strength` maps the RMS gradient to ~45 degrees of tilt at 1.0.
   */
  function depthToNormals(depth, w, h, opts) {
    var o = opts || {};
    var radius = o.smooth === undefined ? 2 : o.smooth;
    var strength = numOr(o.strength, 1);

    var flat = new Float32Array(w * h);
    var i;
    var lo = Infinity;
    var hi = -Infinity;
    for (i = 0; i < w * h; i++) {
      var raw = depth[i];
      flat[i] = raw;
      if (raw < lo) lo = raw;
      if (raw > hi) hi = raw;
    }
    // min/max, not percentiles: clipping a depth map flattens the top of the
    // subject and quietly destroys the very geometry we are trying to use
    var span = hi - lo;
    if (!(span > 1e-4)) {
      return { sx: new Float32Array(w * h), sy: new Float32Array(w * h), w: w, h: h, flat: true };
    }
    var inv = 1 / span;
    for (i = 0; i < w * h; i++) {
      var v = (flat[i] - lo) * inv;
      flat[i] = v < 0 ? 0 : v > 1 ? 1 : v;
    }

    var base = blur(flat, w, h, radius);
    var sx = new Float32Array(w * h);
    var sy = new Float32Array(w * h);
    var sum2 = 0;
    var x;
    var y;
    for (y = 0; y < h; y++) {
      var row = y * w;
      var up = (y > 0 ? y - 1 : 0) * w;
      var dn = (y < h - 1 ? y + 1 : h - 1) * w;
      for (x = 0; x < w; x++) {
        var xl = x > 0 ? x - 1 : 0;
        var xr = x < w - 1 ? x + 1 : w - 1;
        var dx = (base[row + xr] - base[row + xl]) * 0.5;
        var dy = (base[dn + x] - base[up + x]) * 0.5;
        var k = row + x;
        // white = near: the surface normal leans away from the peak
        sx[k] = -dx;
        sy[k] = -dy;
        sum2 += dx * dx + dy * dy;
      }
    }
    var rms = Math.sqrt(sum2 / (w * h));
    if (rms > 1e-7) {
      // A depth *step* (arm in front of the torso, or the AI's edge fuzz) makes a
      // huge local slope; after the global RMS scaling it became a razor normal
      // and showed up as a hard line of shading. Soft-limit the slope first.
      var limit = Math.max(1e-6, rms * 2.4);
      var lim2 = limit * limit;
      for (i = 0; i < w * h; i++) {
        var gx = sx[i];
        var gy = sy[i];
        var m2 = gx * gx + gy * gy;
        if (m2 > lim2) {
          var m = Math.sqrt(m2);
          var lim = limit * Math.tanh(m / limit) / m;
          sx[i] = gx * lim;
          sy[i] = gy * lim;
        }
      }
      var scale = strength / rms;
      for (i = 0; i < w * h; i++) {
        sx[i] *= scale;
        sy[i] *= scale;
      }
    }
    return { sx: sx, sy: sy, w: w, h: h, flat: false };
  }

  /**
   * Relight using supplied normals instead of shape-from-shading.
   * The old shading is exactly N.L0, so the multiplier is geometrically exact
   * and no luminance is involved at all — this is the depth path.
   */
  function buildLightMapFromNormals(field, prep) {
    var w = field.w;
    var h = field.h;
    var n = w * h;
    var m = new Float32Array(n);
    var sp = new Float32Array(n);
    var sx = field.sx;
    var sy = field.sy;
    var l0 = prep.L0;
    var l1 = prep.L;
    var nh = prep.H;
    var nh0 = prep.H0;
    var amb = prep.ambient;
    var inten = prep.intensity;
    var relief = prep.relief;
    var doSpec = prep.specular > 0;

    // point lamp: the direction to the light changes across the frame, so a
    // single vector made the ratio path ignore where the lamp sits (the same
    // bug the luminance path had)
    var lampOn = !!prep.pointLight;
    var sameLightN =
      Math.abs((prep.lightX || 0) - (isFinite(prep.lightX0) ? prep.lightX0 : prep.lightX || 0)) < 1e-3 &&
      Math.abs((prep.lightY || 0) - (isFinite(prep.lightY0) ? prep.lightY0 : prep.lightY || 0)) < 1e-3 &&
      l1[0] * l0[0] + l1[1] * l0[1] + l1[2] * l0[2] > 0.99995;
    var lpx = clamp(numOr(prep.lightX, 0.5), -0.6, 1.6) * w;
    var lpy = clamp(numOr(prep.lightY, 0.5), -0.6, 1.6) * h;
    var lpz = 1.15 * Math.min(w, h);
    var l0px = clamp(numOr(prep.lightX0, prep.lightX), -0.6, 1.6) * w;
    var l0py = clamp(numOr(prep.lightY0, prep.lightY), -0.6, 1.6) * h;
    var headZ2 = clamp(numOr(prep.headZ, 0), -1, 1);
    var aim2 = prep.lampAim || [0, 0, -1];

    for (var i = 0; i < n; i++) {
      var a = sx[i];
      var b = sy[i];
      var inv = 1 / Math.sqrt(a * a + b * b + 1);
      var d0;
      var d1;
      if (lampOn) {
        var xi2 = i % w;
        var yi2 = (i - xi2) / w;
        var ddx = xi2 - lpx;
        var ddy = yi2 - lpy;
        var rl = Math.sqrt(ddx * ddx + ddy * ddy + lpz * lpz) || 1;
        var lx2 = ddx / rl;
        var ly2 = ddy / rl;
        var lz2 = lpz / rl;
        if (headZ2 < -0.001) {
          var kz = 0.85 * -headZ2;
          lx2 = lx2 * (1 - kz) + aim2[0] * kz;
          ly2 = ly2 * (1 - kz) + aim2[1] * kz;
          lz2 = lz2 * (1 - kz) + aim2[2] * kz;
        }
        d1 = (a * lx2 + b * ly2 + lz2) * inv;
        // the original light keeps its angle: deriving it from a position would
        // throw away az0/el0 and make the ratio a no-op
        d0 = (a * l0[0] + b * l0[1] + l0[2]) * inv;
      } else {
        d0 = (a * l0[0] + b * l0[1] + l0[2]) * inv;
        d1 = (a * l1[0] + b * l1[1] + l1[2]) * inv;
      }
      if (d0 < 0) d0 = 0;
      if (d1 < 0) d1 = 0;
      if (sameLightN) d0 = d1;   // same lamp → multiplier exactly 1
      // the *original* light has strength 1; the current lamp uses the 强度
      // slider. Using the slider on both sides cancelled it out, which is why
      // 强度 did nothing in 倍率 mode.
      var den = amb + d0;
      if (den < 0.02) den = 0.02;
      var r = (amb + inten * d1) / den;
      // 光束张角 / 光照范围 must gate the light here too; they only existed in
      // the soft path, so in 倍率 mode those sliders did nothing at all
      if (lampOn) {
        // lamp → pixel (not pixel → lamp): the aim points away from the lamp, so
        // the wrong sign put the subject *behind* the beam and the gate killed
        // the whole effect (that is why 倍率 looked like it did nothing)
        var gdx = xi2 - lpx;
        var gdy = yi2 - lpy;
        // 2D gate: the fan on screen is 2D, and mixing the lamp height into the
        // dot product made cosA2 negative almost everywhere (the beam then never
        // covered the subject)
        var g2 = Math.sqrt(gdx * gdx + gdy * gdy) || 1;
        var gl = Math.sqrt(gdx * gdx + gdy * gdy + lpz * lpz) || 1;
        // normalise the aim's in-plane part too: with headZ the 3D aim has
        // |xy| ≈ 0.5, so an un-normalised dot product could never reach the
        // cone's cosine and the gate stayed closed (ratio came out ≡ 1)
        var alen = Math.sqrt(aim2[0] * aim2[0] + aim2[1] * aim2[1]) || 1;
        var cosA2 = (gdx * aim2[0] + gdy * aim2[1]) / (g2 * alen);
        var gate = 1;
        if (isFinite(prep.coneCos)) {
          if (cosA2 <= prep.coneOuterCos) gate = 0.06;
          else if (cosA2 < prep.coneCos) {
            var gt = (cosA2 - prep.coneOuterCos) / Math.max(1e-4, prep.coneCos - prep.coneOuterCos);
            gate = 0.06 + 0.94 * gt * gt * (3 - 2 * gt);
          }
        }
        // radial falloff: the ratio itself only depends on direction, so without
        // an explicit distance term 倍率 looked flat ("光发飘"). The old 0.65
        // softening barely moved it either.
        var reach2 = (0.30 + 1.15 * prep.softW) * Math.min(w, h);
        var dr2 = (gl * gl) / (reach2 * reach2);
        var far = 1 / (1 + dr2 * dr2 * 0.55 + dr2 * 0.85);
        // gate the *change*, not the denominator: gating the light itself pushed
        // r below the clamp and every cone angle looked identical
        r = 1 + (r - 1) * gate * far;
      }
      if (relief !== 1) r = 1 + (r - 1) * relief;
      r = softRatio(r, prep.ratioMin, prep.ratioMax, prep.ratioSoft);
      if (r < 0) r = 0;
      m[i] = r;
      if (doSpec) {
        var dh = (a * nh[0] + b * nh[1] + nh[2]) * inv;
        var dh0 = (a * nh0[0] + b * nh0[1] + nh0[2]) * inv;
        var v = dh > 0 ? dh * dh : 0;
        v *= v;
        v *= v;
        v *= v;
        var v0 = dh0 > 0 ? dh0 * dh0 : 0;
        v0 *= v0;
        v0 *= v0;
        v0 *= v0;
        var dv = v - v0;
        sp[i] = dv > 0 ? dv * prep.specular : 0;
      }
    }
    // light low-pass on the multiplier: the normals flip per umbrella rib, and
    // feeding that straight into the ratio produced visible stripes
    var smooth = blur(m, w, h, 2);
    // the specular map is just as spiky on ribbed surfaces; smoothing it removes
    // the blocky highlights without touching the broad shading
    var spSmooth = blur(sp, w, h, 2);
    return { m: smooth, s: spSmooth, w: w, h: h, flat: field.flat };
  }

  /**
   * Relight with an externally produced "lighting reference".
   *
   * The reference is a second version of the same picture lit differently —
   * for example one returned by a generative model. Only its *low frequency*
   * shading is used: the result is
   *
   *     original pixels x (ambient + K * newShading) / (ambient + K * oldShading)
   *
   * so every bit of texture, grain, pores and fabric weave stays exactly where
   * it was, and the model can never repaint the subject. If the reference has
   * the same shading as the original the multiplier is exactly 1.
   *
   * srcShade: luminance of the original, refShade: luminance of the reference.
   * Both are 0..1 buffers at the light-map resolution.
   */
  function buildLightMapFromShading(srcShade, refShade, w, h, prep) {
    var n = w * h;
    var radius = Math.max(1, Math.round(prep.radius * 0.6));
    var src = blur(srcShade, w, h, radius);
    var ref = blur(refShade, w, h, radius);
    var m = new Float32Array(n);
    var sp = new Float32Array(n);

    var range = percentiles(src, 0.02, 0.985);
    var lo = range[0];
    var span = range[1] - range[0];
    if (!(span > 1e-4)) {
      for (var k = 0; k < n; k++) m[k] = 1;
      return { m: m, s: sp, w: w, h: h, flat: true };
    }
    var invSpan = 1 / span;
    var amb = prep.ambient;
    var inten = prep.intensity;
    var relief = prep.relief;

    for (var i = 0; i < n; i++) {
      var s0 = (src[i] - lo) * invSpan;
      if (s0 < 0) s0 = 0;
      else if (s0 > 1) s0 = 1;
      var s1 = (ref[i] - lo) * invSpan;
      if (s1 < 0) s1 = 0;
      else if (s1 > 1) s1 = 1;

      var den = amb + inten * s0;
      if (den < 0.02) den = 0.02;
      var ratio = (amb + inten * s1) / den;
      if (relief !== 1) ratio = 1 + (ratio - 1) * relief;
      // the same shadow guard as the built-in path
      var guard = s0 * 10;
      if (guard < 0) guard = 0;
      else if (guard > 1) guard = 1;
      ratio = 1 + (ratio - 1) * guard;
      ratio = softRatio(ratio, prep.ratioMin, prep.ratioMax, prep.ratioSoft);
      m[i] = ratio;
    }

    // The reference's own texture must not leak into the multiplier as
    // blotches: the light ratio is inherently a smooth quantity.
    var smooth = blur(m, w, h, Math.max(2, Math.round(Math.min(w, h) / 80)));
    return { m: smooth, s: sp, w: w, h: h, flat: false, lo: lo, span: span };
  }

  /**
   * Solve for the light direction that best explains the observed shading given
   * normals: minimise || N.L - S || over unit L (3x3 least squares). With a real
   * normal map this is far more accurate than guessing from brightness.
   */
  function solveLightFromNormals(field, shading) {
    var w = field.w;
    var h = field.h;
    var sx = field.sx;
    var sy = field.sy;
    var A = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    var b = [0, 0, 0];
    var count = 0;
    for (var y = 0; y < h; y += 2) {
      for (var x = 0; x < w; x += 2) {
        var i = y * w + x;
        var wz = 1;
        var inv = wz / Math.sqrt(sx[i] * sx[i] + sy[i] * sy[i] + 1);
        var nx = sx[i] * inv;
        var ny = sy[i] * inv;
        var nz = inv;
        var s = shading[i];
        if (!(s > 0.02)) continue;
        A[0] += nx * nx; A[1] += nx * ny; A[2] += nx * nz;
        A[3] += ny * nx; A[4] += ny * ny; A[5] += ny * nz;
        A[6] += nz * nx; A[7] += nz * ny; A[8] += nz * nz;
        b[0] += nx * s; b[1] += ny * s; b[2] += nz * s;
        count++;
      }
    }
    if (count < 32) return null;
    var L = solve3(A, b);
    if (!L) return null;
    var len = Math.sqrt(L[0] * L[0] + L[1] * L[1] + L[2] * L[2]);
    if (!(len > 1e-6)) return null;
    L[0] /= len;
    L[1] /= len;
    L[2] /= len;
    if (L[2] < 0) {
      L[0] = -L[0];
      L[1] = -L[1];
      L[2] = -L[2];
    }
    var az = (Math.atan2(L[0], -L[1]) * 180) / Math.PI;
    if (az < 0) az += 360;
    var el = (Math.asin(clamp(L[2], -1, 1)) * 180) / Math.PI;
    // the least squares solution comes out unnormalised: |L| carries the ratio
    // between the observed shading and the depth relief, so it double-serves as
    // the "how deep is this depth map" calibration (field *= scale makes |L| 1)
    return {
      az: Math.round(az * 10) / 10,
      el: Math.round(el * 10) / 10,
      len: Math.round(len * 1000) / 1000,
      scale: Math.round((1 / len) * 1000) / 1000
    };
  }

  /** Cramer's rule for a symmetric 3x3 system. */
  function solve3(A, b) {
    var det =
      A[0] * (A[4] * A[8] - A[5] * A[7]) -
      A[1] * (A[3] * A[8] - A[5] * A[6]) +
      A[2] * (A[3] * A[7] - A[4] * A[6]);
    if (Math.abs(det) < 1e-9) return null;
    function det3(m) {
      return (
        m[0] * (m[4] * m[8] - m[5] * m[7]) -
        m[1] * (m[3] * m[8] - m[5] * m[6]) +
        m[2] * (m[3] * m[7] - m[4] * m[6])
      );
    }
    var xn = [b[0], A[1], A[2], b[1], A[4], A[5], b[2], A[7], A[8]];
    var yn = [A[0], b[0], A[2], A[3], b[1], A[5], A[6], b[2], A[8]];
    var zn = [A[0], A[1], b[0], A[3], A[4], b[1], A[6], A[7], b[2]];
    return [det3(xn) / det, det3(yn) / det, det3(zn) / det];
  }

  /**
   * Pseudo-normal slopes from the picture's own shading (the SFS path), exposed
   * as a field so the material shader can reuse it.
   */
  function fieldFromLuminance(lum, w, h, prep) {
    var base = blur(lum, w, h, prep.radius);
    var n = w * h;
    var sx = new Float32Array(n);
    var sy = new Float32Array(n);
    var pr = percentiles(base, 0.02, 0.985);
    var lo = pr[0];
    var span = pr[1] - pr[0];
    if (!(span > FLAT_RANGE)) return { sx: sx, sy: sy, w: w, h: h, flat: true };
    var invSpan = 1 / span;
    var o = prep.L0;
    for (var y = 0; y < h; y++) {
      var row = y * w;
      var up = (y > 0 ? y - 1 : 0) * w;
      var dn = (y < h - 1 ? y + 1 : h - 1) * w;
      for (var x = 0; x < w; x++) {
        var i = row + x;
        var s = (base[i] - lo) * invSpan;
        if (s < 0) s = 0;
        // Soft knee near 1: a hard clamp collapses the light cone to a point and
        // leaves a visible band where the brightest area saturates.
        if (s > 0.94) s = 0.94 + 0.06 * Math.tanh((s - 0.94) / 0.06);
        var xl = x > 0 ? x - 1 : 0;
        var xr = x < w - 1 ? x + 1 : w - 1;
        var gx = (base[row + xr] - base[row + xl]) * 0.5;
        var gy = (base[dn + x] - base[up + x]) * 0.5;
        var gL = gx * o[0] + gy * o[1];
        var vx = -gx + gL * o[0];
        var vy = -gy + gL * o[1];
        var vz = gL * o[2];
        var vl = Math.sqrt(vx * vx + vy * vy + vz * vz);
        var sn = Math.sqrt((1 - s) * (1 + s));
        var nx;
        var ny;
        var nz;
        if (vl > 1e-9) {
          var k = sn / vl;
          nx = s * o[0] + vx * k;
          ny = s * o[1] + vy * k;
          nz = s * o[2] + vz * k;
        } else {
          // no gradient: keep N.L0 == s by tilting inside the light cone
          var ul = Math.sqrt(o[0] * o[0] * o[2] * o[2] + o[1] * o[1] * o[2] * o[2] + (1 - o[2] * o[2]) * (1 - o[2] * o[2]));
          if (ul > 1e-9) {
            var ux = (-o[0] * o[2]) / ul;
            var uy = (-o[1] * o[2]) / ul;
            var uz = (1 - o[2] * o[2]) / ul;
            nx = s * o[0] + ux * sn;
            ny = s * o[1] + uy * sn;
            nz = s * o[2] + uz * sn;
          } else {
            nx = s * o[0];
            ny = s * o[1];
            nz = s * o[2] + sn;
          }
        }
        if (nz < 0.05) nz = 0.05;
        sx[i] = nx / nz;
        sy[i] = ny / nz;
      }
    }
    return { sx: sx, sy: sy, w: w, h: h, flat: false };
  }

  /* ------------------------------------------------------------------ *
   * material aware shading
   * ------------------------------------------------------------------ */

  /**
   * How a surface answers to light. Same relight maths, different lobe:
   *   wrap  - subsurface / wrap lighting (skin scatters, cloth does not)
   *   spec  - specular strength
   *   gloss - specular exponent (narrow = hard, wide = soft)
   *   sheen - velvet/rim term for fabric
   *   aniso - 0..1 blend toward a Kajiya-Kay strand highlight (hair)
   */
  var MATERIAL_PRESETS = {
    skin: { wrap: 0.45, spec: 0.26, gloss: 22, sheen: 0.0, aniso: 0.0 },
    hair: { wrap: 0.05, spec: 0.75, gloss: 90, sheen: 0.04, aniso: 0.9 },
    fabric: { wrap: 0.12, spec: 0.08, gloss: 10, sheen: 0.30, aniso: 0.15 },
    metal: { wrap: 0.0, spec: 1.0, gloss: 220, sheen: 0.06, aniso: 0.0 },
    other: { wrap: 0.1, spec: 0.3, gloss: 40, sheen: 0.05, aniso: 0.0 }
  };

  var MAT_ORDER = ["skin", "hair", "fabric", "metal", "other"];

  /** Local strand/crease direction + how coherent it is (structure tensor). */
  function structureTensor(lum, w, h, radius) {
    var base = blur(lum, w, h, radius);
    var n = w * h;
    var jxx = new Float32Array(n);
    var jxy = new Float32Array(n);
    var jyy = new Float32Array(n);
    var theta = new Float32Array(n);
    var coh = new Float32Array(n);
    var x;
    var y;
    for (y = 0; y < h; y++) {
      var row = y * w;
      var up = (y > 0 ? y - 1 : 0) * w;
      var dn = (y < h - 1 ? y + 1 : h - 1) * w;
      for (x = 0; x < w; x++) {
        var xl = x > 0 ? x - 1 : 0;
        var xr = x < w - 1 ? x + 1 : w - 1;
        var ix = (base[row + xr] - base[row + xl]) * 0.5;
        var iy = (base[dn + x] - base[up + x]) * 0.5;
        var i = row + x;
        jxx[i] = ix * ix;
        jxy[i] = ix * iy;
        jyy[i] = iy * iy;
      }
    }
    // average the tensor so a single noisy pixel cannot define a direction
    var rr = Math.max(1, Math.round(radius));
    var a = new Float32Array(n);
    var b2 = new Float32Array(n);
    function smoothField(src) {
      var t = new Float32Array(src);
      var u = new Float32Array(n);
      boxH(t, u, w, h, rr);
      boxV(u, t, w, h, rr);
      return t;
    }
    jxx = smoothField(jxx);
    jxy = smoothField(jxy);
    jyy = smoothField(jyy);
    for (var i2 = 0; i2 < n; i2++) {
      var xx = jxx[i2];
      var xy = jxy[i2];
      var yy = jyy[i2];
      var tr = xx + yy;
      var diff = xx - yy;
      theta[i2] = 0.5 * Math.atan2(2 * xy, diff);
      // coherence: 0 = isotropic, 1 = perfectly directional
      coh[i2] = tr > 1e-9 ? Math.sqrt(diff * diff + 4 * xy * xy) / tr : 0;
    }
    void a;
    void b2;
    return { theta: theta, coh: coh, w: w, h: h };
  }

  /**
   * Relight with per-pixel material weights.
   * `mats` = { names, weights: [Float32Array x k], tensor }.
   * Each material keeps its own lobe, and the results are blended by weight, so
   * a soft mask (a brushed layer, an AI selection feather) produces a soft
   * transition instead of a seam.
   */
  function buildMaterialLightMap(field, prep, mats) {
    var w = field.w;
    var h = field.h;
    var n = w * h;
    var counts = mats.names.length;
    var luts = [];
    var params = [];
    var k;
    var i;
    for (k = 0; k < counts; k++) {
      var pr = MATERIAL_PRESETS[mats.names[k]] || MATERIAL_PRESETS.other;
      var N = 96;
      var lut = new Float32Array(N + 1);
      for (i = 0; i <= N; i++) lut[i] = Math.pow(i / N, pr.gloss);
      luts.push(lut);
      params.push(pr);
    }

    var m = new Float32Array(n);
    var sp = new Float32Array(n);
    var sx = field.sx;
    var sy = field.sy;
    var l0 = prep.L0;
    var l1 = prep.L;
    var nh = prep.H;
    var amb = prep.ambient;
    var inten = prep.intensity;
    var relief = prep.relief;
    var tensor = mats.tensor;
    var specScale = prep.specular;
    var nh0 = prep.H0;
    var N2 = 96;

    var lampOnM = !!prep.pointLight;
    var sameLightM =
      Math.abs((prep.lightX || 0) - (isFinite(prep.lightX0) ? prep.lightX0 : prep.lightX || 0)) < 1e-3 &&
      Math.abs((prep.lightY || 0) - (isFinite(prep.lightY0) ? prep.lightY0 : prep.lightY || 0)) < 1e-3 &&
      l1[0] * l0[0] + l1[1] * l0[1] + l1[2] * l0[2] > 0.99995;
    var mlpx = clamp(numOr(prep.lightX, 0.5), -0.6, 1.6) * w;
    var mlpy = clamp(numOr(prep.lightY, 0.5), -0.6, 1.6) * h;
    var ml0px = clamp(numOr(prep.lightX0, prep.lightX), -0.6, 1.6) * w;
    var ml0py = clamp(numOr(prep.lightY0, prep.lightY), -0.6, 1.6) * h;
    var mlpz = 1.15 * Math.min(w, h);

    for (var y = 0; y < h; y++) {
      var row = y * w;
      for (var x = 0; x < w; x++) {
        i = row + x;
        var a = sx[i];
        var b = sy[i];
        var inv = 1 / Math.sqrt(a * a + b * b + 1);
        var nx = a * inv;
        var ny = b * inv;
        var nz = inv;

        // point lamp: direction to the light varies per pixel (a fixed vector is
        // why 倍率 + 材质 ignored the lamp position)
        var L1x = l1[0], L1y = l1[1], L1z = l1[2];
        var L0x = l0[0], L0y = l0[1], L0z = l0[2];
        var H1x = nh[0], H1y = nh[1], H1z = nh[2];
        var H0x = nh0[0], H0y = nh0[1], H0z = nh0[2];
        if (lampOnM) {
          L0x = l0[0]; L0y = l0[1]; L0z = l0[2];
          H0x = nh0[0]; H0y = nh0[1]; H0z = nh0[2];
          var ddx1 = x - mlpx;
          var ddy1 = y - mlpy;
          var rl1 = Math.sqrt(ddx1 * ddx1 + ddy1 * ddy1 + mlpz * mlpz) || 1;
          // blend the geometric direction with the head angle: position alone
          // would make the 灯头转角 useless in this path
          var wg1 = 0.85;
          L1x = (ddx1 / rl1) * wg1 + l1[0] * (1 - wg1);
          L1y = (ddy1 / rl1) * wg1 + l1[1] * (1 - wg1);
          L1z = (mlpz / rl1) * wg1 + l1[2] * (1 - wg1);
          var nL1 = Math.sqrt(L1x * L1x + L1y * L1y + L1z * L1z) || 1;
          L1x /= nL1; L1y /= nL1; L1z /= nL1;
          var hz1 = L1z + 1;
          var hl1 = Math.sqrt(L1x * L1x + L1y * L1y + hz1 * hz1) || 1;
          H1x = L1x / hl1; H1y = L1y / hl1; H1z = hz1 / hl1;
          // the original light keeps its own angle — deriving it from the
          // position threw az0/el0 away and made the ratio a no-op
        }

        var ndh = nx * H1x + ny * H1y + nz * H1z;
        if (ndh < 0) ndh = 0;
        var idxH = (ndh * N2) | 0;
        if (idxH > N2) idxH = N2;
        var ndh0 = nx * H0x + ny * H0y + nz * H0z;
        if (ndh0 < 0) ndh0 = 0;
        var idxH0 = (ndh0 * N2) | 0;
        if (idxH0 > N2) idxH0 = N2;

        // strand / crease direction projected onto the surface
        var sv = 0;
        var useAniso = false;
        if (tensor) {
          var th = tensor.theta[i];
          var cs = Math.cos(th);
          var sn = Math.sin(th);
          // T = (cos, sin, 0) made tangent to the surface
          var dotn = cs * nx + sn * ny;
          var tx = cs - dotn * nx;
          var ty = sn - dotn * ny;
          var tz = -dotn * nz;
          var tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
          if (tl > 1e-6) {
            tx /= tl;
            ty /= tl;
            tz /= tl;
            // Kajiya-Kay: sin(T, H)
            var cx = ty * H1z - tz * H1y;
            var cy = tz * H1x - tx * H1z;
            var cz = tx * H1y - ty * H1x;
            sv = Math.sqrt(cx * cx + cy * cy + cz * cz);
            useAniso = true;
          }
        }
        var idxS = (sv * N2) | 0;
        if (idxS > N2) idxS = N2;
        var sv0 = 0;
        if (useAniso) {
          var c0x = ty * H0z - tz * H0y;
          var c0y = tz * H0x - tx * H0z;
          var c0z = tx * H0y - ty * H0x;
          sv0 = Math.sqrt(c0x * c0x + c0y * c0y + c0z * c0z);
        }
        var idxS0 = (sv0 * N2) | 0;
        if (idxS0 > N2) idxS0 = N2;

        var mm = 0;
        var ss = 0;
        var wtot = 0;
        for (k = 0; k < counts; k++) {
          var wk = mats.weights[k][i];
          if (wk < 0.003) continue;
          var P = params[k];
          var wr = P.wrap;
          var d1 = (Math.max(0, nx * L1x + ny * L1y + nz * L1z) + wr) / (1 + wr);
          var d0 = (Math.max(0, nx * L0x + ny * L0y + nz * L0z) + wr) / (1 + wr);
          if (sameLightM) d0 = d1;   // identical lamp → multiplier exactly 1
          var den = amb + d0;
          if (den < 0.02) den = 0.02;
          var r = (amb + inten * d1) / den;
          r = softRatio(r, prep.ratioMin, prep.ratioMax, prep.ratioSoft);
          wtot += wk;
          mm += wk * r;

          var lut = luts[k];
          var lobe = lut[idxH];
          var lobe0 = sameLightM ? lobe : lut[idxH0];
          if (useAniso && P.aniso > 0) {
            lobe = lobe * (1 - P.aniso) + lut[idxS] * P.aniso;
            lobe0 = lobe0 * (1 - P.aniso) + lut[idxS0] * P.aniso;
          }
          if (sameLightM) sv0 = sv;
          var dLobe = lobe - lobe0;
          if (dLobe < 0) dLobe = 0;
          var d1o = sameLightM
            ? d1
            : (Math.max(0, nx * L0x + ny * L0y + nz * L0z) + P.wrap) / (1 + P.wrap);
          var dSheen = Math.pow(1 - d1, 3) - Math.pow(1 - d1o, 3);
          if (dSheen < 0) dSheen = 0;
          ss += wk * specScale * (P.spec * dLobe + P.sheen * dSheen);
        }

        // no material covers this pixel -> leave it alone instead of zeroing it
        if (wtot > 1e-4) {
          mm /= wtot;
          ss /= wtot;
          // blend towards the neutral response so the slider really scales
          var mStr = numOr(prep.materialStrength, 1);
          if (mStr < 0.999) {
            var neutralR = (amb + inten * d1) / Math.max(0.02, amb + d0);
            mm = neutralR + (mm - neutralR) * mStr;
            ss = ss * mStr;
          }
        } else {
          mm = 1;
          ss = 0;
        }

        if (relief !== 1) mm = 1 + (mm - 1) * relief;
        mm = softRatio(mm, prep.ratioMin, prep.ratioMax, prep.ratioSoft);
        m[i] = mm;
        sp[i] = ss;
      }
    }
    return { m: m, s: sp, w: w, h: h, flat: field.flat };
  }

  /* ------------------------------------------------------------------ *
   * automatic material classification
   * ------------------------------------------------------------------ */

  /** Box-average RGB downscale (comps may be 3 or 4). */
  function downscaleRGB(data, w, h, comps, tw, th) {
    var out = new Uint8Array(tw * th * 3);
    for (var y = 0; y < th; y++) {
      var y0 = (y * h / th) | 0;
      var y1 = Math.min(h, Math.max(y0 + 1, ((y + 1) * h / th) | 0));
      for (var x = 0; x < tw; x++) {
        var x0 = (x * w / tw) | 0;
        var x1 = Math.min(w, Math.max(x0 + 1, ((x + 1) * w / tw) | 0));
        var r = 0;
        var g = 0;
        var b = 0;
        var cnt = 0;
        for (var yy = y0; yy < y1; yy++) {
          var row = yy * w;
          for (var xx = x0; xx < x1; xx++) {
            var p = (row + xx) * comps;
            r += data[p];
            g += data[p + 1];
            b += data[p + 2];
            cnt++;
          }
        }
        var o = (y * tw + x) * 3;
        out[o] = r / cnt;
        out[o + 1] = g / cnt;
        out[o + 2] = b / cnt;
      }
    }
    return out;
  }

  /** Nearest-neighbour resample of a float weight map. */
  function resampleWeights(src, sw, sh, dw, dh) {
    if (sw === dw && sh === dh) return src;
    var out = new Float32Array(dw * dh);
    for (var y = 0; y < dh; y++) {
      var sy = Math.min(sh - 1, ((y + 0.5) * sh / dh) | 0);
      for (var x = 0; x < dw; x++) {
        out[y * dw + x] = src[sy * sw + ((x + 0.5) * sw / dw) | 0];
      }
    }
    return out;
  }

  function bump(v, lo, hi, soft) {
    var s = soft === undefined ? 0.08 : soft;
    var a = 1 - clamp01((lo - v) / s);
    var b = 1 - clamp01((v - hi) / s);
    return a * b;
  }

  function hueWindow(h, c, half, soft) {
    var d = Math.abs(h - c);
    if (d > 0.5) d = 1 - d;
    return 1 - clamp01((d - half) / (soft || 0.03));
  }

  /**
   * Guess material zones straight from the picture (no user input, no network).
   *
   * Cues, in order of usefulness:
   *   hue + saturation  -> skin sits in a narrow orange band
   *   fine detail       -> hair carries high-frequency directional structure
   *   directionality    -> structure-tensor coherence separates hair from cloth
   *   brightness        -> dark directional detail is hair far more often
   *
   * It is a heuristic: results are blended and always keep an `other` share, and
   * the panel exposes a strength slider so a wrong guess can be faded out.
   */
  function classifyMaterials(data, w, h, comps) {
    var n = w * h;
    var lum = new Float32Array(n);
    var sat = new Float32Array(n);
    var hue = new Float32Array(n);
    var i;
    for (i = 0; i < n; i++) {
      var p = i * comps;
      var r = data[p] / 255;
      var g = data[p + 1] / 255;
      var b = data[p + 2] / 255;
      lum[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      var mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      var mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      var d = mx - mn;
      sat[i] = mx > 1e-4 ? d / mx : 0;
      if (d < 1e-4) {
        hue[i] = 0;
      } else if (mx === r) {
        hue[i] = ((g - b) / d + 6) % 6 / 6;
      } else if (mx === g) {
        hue[i] = ((b - r) / d + 2) / 6;
      } else {
        hue[i] = ((r - g) / d + 4) / 6;
      }
    }

    var smooth = blur(lum, w, h, 2);
    var hf = new Float32Array(n);
    for (i = 0; i < n; i++) hf[i] = Math.abs(lum[i] - smooth[i]);
    var hfScale = percentiles(hf, 0.05, 0.92);
    var hfSpan = Math.max(1e-4, hfScale[1] - hfScale[0]);

    // directionality of the FINE detail, not of the overall shading: a smooth
    // gradient is "coherent" everywhere, which says nothing about the material
    var hp = new Float32Array(n);
    for (i = 0; i < n; i++) hp[i] = lum[i] - smooth[i];
    var tensor = structureTensor(hp, w, h, 2);

    var names = ["skin", "hair", "fabric", "metal", "other"];
    var weights = [];
    for (var k = 0; k < names.length; k++) weights.push(new Float32Array(n));

    for (i = 0; i < n; i++) {
      var hfN = clamp01((hf[i] - hfScale[0]) / hfSpan);
      var texCoh = tensor.coh[i];
      var L = lum[i];
      var S = sat[i];

      // skin: warm hue, some saturation, light, and barely any directional detail
      var skinHue = hueWindow(hue[i], 0.055, 0.042, 0.03);
      var skinSat = bump(S, 0.1, 0.62, 0.12);
      var skinLight = bump(L, 0.26, 0.99, 0.12);
      var skin = skinHue * skinSat * skinLight * (1 - 0.85 * clamp01(texCoh * 1.15)) * (0.45 + 0.55 * (1 - hfN));

      // hair: fine directional strands, mostly mid to dark
      // hair reads as FINE directional detail; cloth folds are broad and smooth,
      // so the high-frequency requirement is what keeps them apart
      var hair = clamp01((texCoh - 0.22) / 0.3) * clamp01((hfN - 0.34) / 0.3) * (1 - 0.55 * clamp01((L - 0.6) / 0.35)) * (1 - 0.5 * skinHue);

      // fabric: no dominant strand direction, any hue, not skin-toned
      var fabric = (1 - clamp01((texCoh - 0.18) / 0.35)) * (0.35 + 0.65 * hfN) * (1 - 0.9 * skinHue) * bump(L, 0.05, 0.96, 0.1);
      if (hfN < 0.42) fabric += 0.25 * (1 - clamp01((texCoh - 0.5) / 0.4)); // broad, smooth surfaces

      // metal: bright, colourless, hard edges
      var metal = (1 - clamp01(S / 0.12)) * clamp01((L - 0.55) / 0.3) * clamp01((texCoh - 0.2) / 0.4) * 0.8;

      weights[0][i] = skin;
      weights[1][i] = hair;
      weights[2][i] = fabric;
      weights[3][i] = metal;
      weights[4][i] = 0.2; // neutral share, keeps a wrong guess from taking over
    }

    for (k = 0; k < weights.length; k++) weights[k] = blur(weights[k], w, h, 2);

    var stats = [0, 0, 0, 0, 0];
    var total = 0;
    for (i = 0; i < n; i++) {
      var sum = 0;
      for (k = 0; k < 5; k++) sum += weights[k][i];
      if (sum < 1e-6) continue;
      total++;
      for (k = 0; k < 5; k++) stats[k] += weights[k][i] / sum;
    }
    for (k = 0; k < 5; k++) stats[k] = total ? Math.round((stats[k] / total) * 1000) / 10 : 0;

    return { names: names, weights: weights, tensor: tensor, w: w, h: h, stats: stats };
  }

  /* ------------------------------------------------------------------ *
   * apply to full resolution pixels
   * ------------------------------------------------------------------ */

  /**
   * Low-frequency "base" of the picture in linear light, at light-map
   * resolution. This is what the lighting is allowed to touch: the relight adds
   * base x (multiplier - 1), so the high-frequency texture keeps its original
   * contrast instead of being scaled (which reads as smearing).
   */
  function buildBase(src, w, h, comps, mw, mh, radius) {
    var small = mw === w && mh === h ? src : downscaleRGB(src, w, h, comps, mw, mh);
    var n = mw * mh;
    var ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    var lum = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var p = i * 3;
      var r0 = SRGB_TO_LIN[small[p]];
      var g0 = SRGB_TO_LIN[small[p + 1]];
      var b0 = SRGB_TO_LIN[small[p + 2]];
      ch[0][i] = r0;
      ch[1][i] = g0;
      ch[2][i] = b0;
      lum[i] = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
    }
    var r = Math.max(1, Math.round(radius));
    return {
      w: mw,
      h: mh,
      r: ch[0],
      g: ch[1],
      b: ch[2],
      lum: lum,
      radius: r
    };
  }

  function blurBase(base) {
    var r = Math.max(1, Math.round(base.radius * 0.5));
    base.r = blur(base.r, base.w, base.h, r);
    base.g = blur(base.g, base.w, base.h, r);
    base.b = blur(base.b, base.w, base.h, r);
    return base;
  }

  function applyLightMap(src, w, h, comps, map, prep) {
    var out = new Uint8Array(w * h * comps);
    var mw = map.w;
    var mh = map.h;
    var m = map.m;
    var sp = map.s;

    // The focus mask needs a luminance copy; the picture itself is NOT added to
    // the result (doing that ghosts the content: a blurred copy of the photo
    // shows up as extra light shapes).
    var base = buildBase(src, w, h, comps, mw, mh, prep.radius);
    var focus = null;
    var given = prep.subjectMask || null;
    if (prep.subjectOnly > 0.001) {
      focus = given ? null : focusMask(base.lum, mw, mh, prep.radius);
    }
    var maskSoft = given ? featherMask(given, prep.maskFeather) : null;
    function maskAt(px, py) {
      // px/py are **source pixels** (the loop runs 0..w-1). Normalising them by
      // the light-map size (mw/mh) put the mask hundreds of pixels off — that is
      // why the relit shape looked like a displaced copy of the subject.
      if (!given) return 0;
      var src2 = maskSoft || given;
      var gx = Math.min(src2.w - 1, Math.max(0, Math.round((px / w) * (src2.w - 1))));
      var gy = Math.min(src2.h - 1, Math.max(0, Math.round((py / h) * (src2.h - 1))));
      return src2.data[gy * src2.w + gx];
    }
    var rays = null;
    if (prep.tyndall > 0.001) {
      var rayAz = (prep.az * Math.PI) / 180;
      var rayEl = (prep.el * Math.PI) / 180;
      var rcx = 0.5 + Math.sin(rayAz) * Math.cos(rayEl) * 0.5;
      var rcy = 0.5 - Math.cos(rayAz) * Math.cos(rayEl) * 0.5;
      rays = tyndallField(base.lum, mw, mh, rcx, rcy, {});
    }

    var expo = prep.exposure;
    var tr = prep.tint[0];
    var tg = prep.tint[1];
    var tb = prep.tint[2];

    var c0 = new Int32Array(w);
    var c1 = new Int32Array(w);
    var cf = new Float32Array(w);
    var sx = mw / w;
    var x;
    for (x = 0; x < w; x++) {
      var u = (x + 0.5) * sx - 0.5;
      if (u < 0) u = 0;
      var x0 = u | 0;
      if (x0 >= mw) x0 = mw - 1;
      var x1 = x0 + 1 >= mw ? mw - 1 : x0 + 1;
      c0[x] = x0;
      c1[x] = x1;
      cf[x] = u - x0;
    }

    var rowBuf = new Float32Array(2 * w);
    var sy = mh / h;
    var idx = 0;

    for (var y = 0; y < h; y++) {
      var v = (y + 0.5) * sy - 0.5;
      if (v < 0) v = 0;
      var y0 = v | 0;
      if (y0 >= mh) y0 = mh - 1;
      var fy = v - y0;
      var y1 = y0 + 1 >= mh ? mh - 1 : y0 + 1;
      var r0 = y0 * mw;
      var r1 = y1 * mw;
      var xx;

      for (xx = 0; xx < w; xx++) {
        var a0 = c0[xx];
        var a1 = c1[xx];
        var f = cf[xx];
        var i00 = r0 + a0;
        var i01 = r0 + a1;
        var i10 = r1 + a0;
        var i11 = r1 + a1;
        var t0 = m[i00] + (m[i01] - m[i00]) * f;
        var t1 = m[i10] + (m[i11] - m[i10]) * f;
        var mv = t0 + (t1 - t0) * fy;

        var s0 = sp[i00] + (sp[i01] - sp[i00]) * f;
        var s1 = sp[i10] + (sp[i11] - sp[i10]) * f;
        var sv = s0 + (s1 - s0) * fy;

        var b00 = r0 + a0;
        var b01 = r0 + a1;
        var b10 = r1 + a0;
        var b11 = r1 + a1;
        var w00 = (1 - f) * (1 - fy);
        var w01 = f * (1 - fy);
        var w10 = (1 - f) * fy;
        var w11 = f * fy;
        // 曝光 weighted by the mask and by how much this pixel gains light
        var litR = mv > 1 ? Math.min(1, (mv - 1) * 1.5) : 0;
        var k = mv * (1 + (expo - 1) * litR);
        var gconf = 1;
        if (given) {
          // the column loop variable is xx; passing the outer x (which equals w
          // after the precompute loop) sampled the mask corner and killed the
          // whole effect — that is why the ratio path looked unmasked
          var gv = maskAt(xx, y);
          gconf = 1 - prep.subjectOnly + prep.subjectOnly * gv;
          k = 1 + (k - 1) * gconf;
        } else if (focus) {
          var fv = focus[i00] * w00 + focus[i01] * w01 + focus[i10] * w10 + focus[i11] * w11;
          gconf = 1 - prep.subjectOnly + prep.subjectOnly * fv;
          k = 1 + (k - 1) * gconf;
        }
        var rayV = 0;
        if (rays) {
          rayV = rays[i00] * w00 + rays[i01] * w01 + rays[i10] * w10 + rays[i11] * w11;
          // shafts belong to the environment, so fade them out on the subject
          if (given) {
            var envv = 1 - maskAt(xx, y);
            rayV *= envv * envv;
          } else if (focus) {
            var fvv = focus[i00] * w00 + focus[i01] * w01 + focus[i10] * w10 + focus[i11] * w11;
            rayV *= (1 - fvv) * (1 - fvv);
          }
        }
        rowBuf[xx * 2] = k;
        // the specular term must obey the same subject mask as the diffuse one
        // 景深雾: the shafts get hazier the further they travel (this slider was
        // wired to nothing at all before)
        var fogAdd = 0;
        if (prep.hazeStrength > 0.001) {
          var hdx = xx / Math.max(1, w) - numOr(prep.lightX, 0.5);
          var hdy = y / Math.max(1, h) - numOr(prep.lightY, 0.5);
          var hazeK = Math.sqrt(hdx * hdx + hdy * hdy);
          if (rayV > 0) rayV *= 1 + prep.hazeStrength * 2.5 * hazeK;
          // 景深雾 also thickens the air away from the lamp, so the slider reads
          // even where no shaft happens to fall
          // 只打主体 is a hard contract: with the mask on, nothing may leak into
          // the background (the mask test caught the fog doing exactly that)
          fogAdd = prep.hazeStrength * 0.42 * hazeK * (1 - gconf) * (1 - prep.subjectOnly);
        }
        // Shafts are haze, not paint: uncapped they added up to +90/255 and read
        // as a translucent band plastered over the subject.
        rowBuf[xx * 2 + 1] = sv * SPEC_GAIN * gconf + rayV * prep.tyndall * 0.32 + fogAdd;
      }

      for (xx = 0; xx < w; xx++, idx += comps) {
        var kk = rowBuf[xx * 2];
        // Linear-space addition near black explodes in sRGB (+0.13 linear ≈ +90
        // levels at the bottom of the curve), which is why the shafts read as a
        // solid band. Cap the additive part to a fraction of the remaining headroom.
        var linSrc = SRGB_TO_LIN[src[idx]];
        // haze shows against mid-tones, not against black: give it a small floor
        // plus a share of the pixel's own brightness
        var headroom = 0.03 + 0.3 * linSrc;
        var sf = rowBuf[xx * 2 + 1];
        if (sf > headroom) sf = headroom;
        // the gel must fade out with the subject mask: applied globally it tinted
        // the umbrella and the leaves, which is what read as "光斑 outside"
        // Without a subject mask the gel used to tint the ENTIRE frame (that is
        // the magenta cast in 倍率 mode). Gate it by how much this pixel was
        // actually lit instead.
        var gelW;
        if (given) {
          gelW = gconf;
        } else {
          gelW = (kk - 1) * 2.2;
          if (gelW < 0) gelW = 0;
          else if (gelW > 1) gelW = 1;
        }
        var trW = 1 + (tr - 1) * gelW;
        var tgW = 1 + (tg - 1) * gelW;
        var tbW = 1 + (tb - 1) * gelW;
        out[idx] = encodeLinear((SRGB_TO_LIN[src[idx]] * kk + sf) * trW);
        out[idx + 1] = encodeLinear((SRGB_TO_LIN[src[idx + 1]] * kk + sf) * tgW);
        out[idx + 2] = encodeLinear((SRGB_TO_LIN[src[idx + 2]] * kk + sf) * tbW);
        if (comps === 4) out[idx + 3] = src[idx + 3];
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ *
   * light estimation
   * ------------------------------------------------------------------ */

  /**
   * Source-light guess. Two weak cues are combined:
   *   a) the direction from the body centroid to the highlight centroid
   *      (convex subjects are brightest where they face the light), and
   *   b) the azimuth whose reconstructed normals face the camera the most
   *      (a front-facing prior, weighted toward pixels with real shading).
   * Neither is reliable on its own, the circular mean of the two is better
   * behaved. Elevation is not recoverable from a single picture.
   */
  function estimateLight(lum, w, h, fallback) {
    var fb = fallback || {};
    var def = { az: numOr(fb.az, 315), el: numOr(fb.el, 40), score: 0 };
    var target = 72;
    var sc = Math.min(1, target / Math.max(w, h));
    var sw = Math.max(16, Math.round(w * sc));
    var sh = Math.max(16, Math.round(h * sc));
    var small = sc < 0.999 ? downscaleLum(lum, w, h, sw, sh) : lum;
    var base = blur(small, sw, sh, 1 + 0.06 * Math.min(sw, sh));
    var pr = percentiles(base, 0.02, 0.985);
    var lo = pr[0];
    var span = pr[1] - pr[0];
    if (!(span > FLAT_RANGE)) return def;

    var azA = centroidAz(base, sw, sh, lo, span);
    var azB = facingAz(base, sw, sh, lo, span);

    var az;
    if (azA === null && azB === null) az = def.az;
    else if (azA === null) az = azB;
    else if (azB === null) az = azA;
    else {
      var ra = (azA * Math.PI) / 180;
      var rb = (azB * Math.PI) / 180;
      var vx = 1.0 * Math.sin(ra) + 1.4 * Math.sin(rb);
      var vy = 1.0 * Math.cos(ra) + 1.4 * Math.cos(rb);
      az = (Math.atan2(vx, vy) * 180) / Math.PI;
      if (az < 0) az += 360;
    }
    return {
      az: Math.round(az * 10) / 10,
      el: numOr(fb.el, 40),
      score: azA !== null && azB !== null ? 1 : 0.5,
      cueA: azA,
      cueB: azB
    };
  }

  /** Body centroid -> highlight centroid, in degrees (null when degenerate). */
  function centroidAz(base, w, h, lo, span) {
    var thrS = lo + span * 0.03;
    var thrB = lo + span * 0.75;
    var sxm = 0;
    var sym = 0;
    var swm = 0;
    var bxm = 0;
    var bym = 0;
    var bwm = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var v = base[y * w + x];
        if (v > thrS) {
          sxm += x;
          sym += y;
          swm += 1;
        }
        if (v > thrB) {
          var b = v - thrB;
          bxm += x * b;
          bym += y * b;
          bwm += b;
        }
      }
    }
    if (swm < 1e-6 || bwm < 1e-6) return null;
    var dx = bxm / bwm - sxm / swm;
    var dy = bym / bwm - sym / swm;
    if (Math.sqrt(dx * dx + dy * dy) < 0.6) return null;
    var az = (Math.atan2(dx, -dy) * 180) / Math.PI;
    return az < 0 ? az + 360 : az;
  }

  /**
   * Azimuth that makes the reconstructed normals face the camera best.
   * Weighted by the local shading gradient so flat backgrounds do not vote.
   */
  function facingAz(base, w, h, lo, span) {
    var bestAz = null;
    var best = -1e9;
    var step = 15;
    var az;
    for (az = 0; az < 360; az += step) {
      var v = facingScore(base, w, h, lo, span, az);
      if (v > best) {
        best = v;
        bestAz = az;
      }
    }
    if (bestAz === null) return null;
    for (var d = -step; d <= step; d += 5) {
      var a2 = ((bestAz + d) % 360 + 360) % 360;
      var v2 = facingScore(base, w, h, lo, span, a2);
      if (v2 > best) {
        best = v2;
        bestAz = a2;
      }
    }
    return bestAz;
  }

  function facingScore(base, w, h, lo, span, azDeg) {
    var o = dirFromAzEl(azDeg, 40);
    var invSpan = 1 / span;
    var sum = 0;
    var wsum = 0;
    var scale = Math.min(w, h);
    for (var y = 1; y < h - 1; y++) {
      var row = y * w;
      for (var x = 1; x < w - 1; x++) {
        var i = row + x;
        var s = (base[i] - lo) * invSpan;
        if (s < 0.06) continue;
        if (s > 1) s = 1;
        var gx = (base[i + 1] - base[i - 1]) * 0.5;
        var gy = (base[i + w] - base[i - w]) * 0.5;
        var gm = Math.sqrt(gx * gx + gy * gy) * scale * invSpan;
        var wt = gm > 4 ? 4 : gm;
        if (wt < 1e-4) continue;
        var gL = gx * o[0] + gy * o[1];
        var vx = -gx + gL * o[0];
        var vy = -gy + gL * o[1];
        var vz = gL * o[2];
        var vl = Math.sqrt(vx * vx + vy * vy + vz * vz);
        var sn = Math.sqrt((1 - s) * (1 + s));
        var nx;
        var ny;
        var nz;
        if (vl > 1e-9) {
          var k = sn / vl;
          nx = s * o[0] + vx * k;
          ny = s * o[1] + vy * k;
          nz = s * o[2] + vz * k;
        } else {
          // no gradient: keep N.L0 == s by tilting inside the light cone
          var ul = Math.sqrt(o[0] * o[0] * o[2] * o[2] + o[1] * o[1] * o[2] * o[2] + (1 - o[2] * o[2]) * (1 - o[2] * o[2]));
          if (ul > 1e-9) {
            var ux = (-o[0] * o[2]) / ul;
            var uy = (-o[1] * o[2]) / ul;
            var uz = (1 - o[2] * o[2]) / ul;
            nx = s * o[0] + ux * sn;
            ny = s * o[1] + uy * sn;
            nz = s * o[2] + uz * sn;
          } else {
            nx = s * o[0];
            ny = s * o[1];
            nz = s * o[2] + sn;
          }
        }
        sum += nz * wt;
        wsum += wt;
      }
    }
    return wsum > 0 ? sum / wsum : -1e9;
  }

  /* ------------------------------------------------------------------ *
   * high level
   * ------------------------------------------------------------------ */

  /** Render in one pass (previews, small images). */
  function render(src, w, h, comps, params) {
    var prep = prepare(params, w, h);
    var lum = luminance(src, w, h, comps);
    var map = buildLightMap(lum, w, h, prep);
    return applyLightMap(src, w, h, comps, map, prep);
  }

  /**
   * Render a big image from a downscaled luminance buffer: the smooth shading
   * map is built small, then applied to the full resolution pixels.
   */
  function renderFromLowRes(src, w, h, comps, lowLum, lw, lh, params) {
    var prep = prepare(params, lw, lh);
    var map = buildLightMap(lowLum, lw, lh, prep);
    return applyLightMap(src, w, h, comps, map, prep);
  }

  return {
    srgbToLinearTable: SRGB_TO_LIN,
    encodeLinear: encodeLinear,
    kelvinRGB: kelvinRGB,
    tintVector: tintVector,
    luminance: luminance,
    downscaleLum: downscaleLum,
    blur: blur,
    percentiles: percentiles,
    prepare: prepare,
    buildLightMap: buildLightMap,
    applyLightMap: applyLightMap,
    shadingFromLuminance: shadingFromLuminance,
    MATERIAL_PRESETS: MATERIAL_PRESETS,
    MAT_ORDER: MAT_ORDER,
    structureTensor: structureTensor,
    classifyMaterials: classifyMaterials,
    fieldFromLuminance: fieldFromLuminance,
    downscaleRGB: downscaleRGB,
    resampleWeights: resampleWeights,
    buildMaterialLightMap: buildMaterialLightMap,
    depthToNormals: depthToNormals,
    buildLightMapFromNormals: buildLightMapFromNormals,
    buildLightMapFromShading: buildLightMapFromShading,
    buildSoftLightMap: buildSoftLightMap,
    fieldFromNormals: fieldFromNormals,
    castShadowField: castShadowField,
    beamField: beamField,
    shaftField: shaftField,
    denoiseNormals: denoiseNormals,
    shaftTrapezoid: shaftTrapezoid,
    maskBounds: maskBounds,
    featherMask: featherMask,
    looksLikeNormals: looksLikeNormals,
    applySoftLight: applySoftLight,
    buildCleanLight: buildCleanLight,
    applyCleanLight: applyCleanLight,
    cleanExtras: cleanExtras,
    boxBlur1: boxBlur1,
    fieldDownsample: fieldDownsample,
    tyndallField: tyndallField,
    solveLightFromNormals: solveLightFromNormals,
    estimateLight: estimateLight,
    render: render,
    renderFromLowRes: renderFromLowRes,
    _const: { SPEC_GAIN: SPEC_GAIN, RATIO_MAX: RATIO_MAX, FLAT_RANGE: FLAT_RANGE }
  };
});
