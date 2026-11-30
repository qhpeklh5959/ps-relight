/*
 * Minimal PNG encoder + base64, dependency free.
 *
 * UXP has no <canvas> and no zlib, so the panel preview is produced here:
 * a real PNG file using uncompressed ("stored") deflate blocks. Bytes are a
 * bit larger than a compressed PNG but encoding is pure memcpy, which is what
 * we want for a live 10 fps preview.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.RelightPNG = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(buf, start, end) {
    var c = 0xffffffff;
    for (var i = start; i < end; i++) {
      c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function adler32(buf, start, end) {
    var a = 1;
    var b = 0;
    for (var i = start; i < end; i++) {
      a = (a + buf[i]) % 65521;
      b = (b + a) % 65521;
    }
    return (((b << 16) | a) >>> 0);
  }

  function writeU32(buf, pos, v) {
    buf[pos] = (v >>> 24) & 0xff;
    buf[pos + 1] = (v >>> 16) & 0xff;
    buf[pos + 2] = (v >>> 8) & 0xff;
    buf[pos + 3] = v & 0xff;
  }

  /**
   * encode(width, height, pixels, hasAlpha) -> Uint8Array with a PNG file.
   * `pixels` must be interleaved 8-bit RGB (or RGBA when hasAlpha is true).
   */
  function encode(width, height, pixels, hasAlpha) {
    var comps = hasAlpha ? 4 : 3;
    var stride = width * comps;
    var rawLen = height * (stride + 1); // +1 filter byte per scanline

    // ---- zlib stream: header + stored blocks + adler32 ----
    var zlibLen = 2 + rawLen + Math.ceil(rawLen / 65535) * 5 + 4;
    var zlib = new Uint8Array(zlibLen);
    zlib[0] = 0x78;
    zlib[1] = 0x01;
    var zp = 2;

    // build the raw scanline data with filter byte 0
    var raw = new Uint8Array(rawLen);
    var rp = 0;
    for (var y = 0; y < height; y++) {
      raw[rp++] = 0;
      raw.set(pixels.subarray(y * stride, y * stride + stride), rp);
      rp += stride;
    }

    var offset = 0;
    while (offset < rawLen) {
      var len = Math.min(65535, rawLen - offset);
      var last = offset + len >= rawLen ? 1 : 0;
      zlib[zp++] = last;
      zlib[zp++] = len & 0xff;
      zlib[zp++] = (len >>> 8) & 0xff;
      var nlen = ~len & 0xffff;
      zlib[zp++] = nlen & 0xff;
      zlib[zp++] = (nlen >>> 8) & 0xff;
      zlib.set(raw.subarray(offset, offset + len), zp);
      zp += len;
      offset += len;
    }
    writeU32(zlib, zp, adler32(raw, 0, rawLen));
    zp += 4;

    // ---- assemble the file ----
    var IHDR_LEN = 13;
    var total = 8 + (12 + IHDR_LEN) + (12 + zp) + 12;
    var out = new Uint8Array(total);
    var p = 0;
    out[p++] = 0x89;
    out[p++] = 0x50;
    out[p++] = 0x4e;
    out[p++] = 0x47;
    out[p++] = 0x0d;
    out[p++] = 0x0a;
    out[p++] = 0x1a;
    out[p++] = 0x0a;

    // IHDR
    writeU32(out, p, IHDR_LEN);
    p += 4;
    var typeStart = p;
    out[p++] = 0x49; // I
    out[p++] = 0x48; // H
    out[p++] = 0x44; // D
    out[p++] = 0x52; // R
    writeU32(out, p, width);
    writeU32(out, p + 4, height);
    out[p + 8] = 8; // bit depth
    out[p + 9] = hasAlpha ? 6 : 2; // colour type
    out[p + 10] = 0; // compression
    out[p + 11] = 0; // filter
    out[p + 12] = 0; // interlace
    p += 13;
    writeU32(out, p, crc32(out, typeStart, p));
    p += 4;

    // IDAT
    writeU32(out, p, zp);
    p += 4;
    typeStart = p;
    out[p++] = 0x49; // I
    out[p++] = 0x44; // D
    out[p++] = 0x41; // A
    out[p++] = 0x54; // T
    out.set(zlib.subarray(0, zp), p);
    p += zp;
    writeU32(out, p, crc32(out, typeStart, p));
    p += 4;

    // IEND
    writeU32(out, p, 0);
    p += 4;
    typeStart = p;
    out[p++] = 0x49;
    out[p++] = 0x45;
    out[p++] = 0x4e;
    out[p++] = 0x44;
    writeU32(out, p, crc32(out, typeStart, p));
    p += 4;

    return p === total ? out : out.subarray(0, p);
  }

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  /** Uint8Array -> base64 string (no btoa in UXP). */
  function toBase64(bytes) {
    var n = bytes.length;
    var out = [];
    var chunk = [];
    for (var i = 0; i < n; i += 3) {
      var b0 = bytes[i];
      var b1 = i + 1 < n ? bytes[i + 1] : 0;
      var b2 = i + 2 < n ? bytes[i + 2] : 0;
      chunk.push(B64[b0 >> 2]);
      chunk.push(B64[((b0 & 3) << 4) | (b1 >> 4)]);
      chunk.push(i + 1 < n ? B64[((b1 & 15) << 2) | (b2 >> 6)] : "=");
      chunk.push(i + 2 < n ? B64[b2 & 63] : "=");
      if (chunk.length >= 8192) {
        out.push(chunk.join(""));
        chunk.length = 0;
      }
    }
    if (chunk.length) out.push(chunk.join(""));
    return out.join("");
  }

  /** Convenience: pixels -> "data:image/png;base64,..." */
  function dataURL(width, height, pixels, hasAlpha) {
    return "data:image/png;base64," + toBase64(encode(width, height, pixels, hasAlpha));
  }

  return { encode: encode, toBase64: toBase64, dataURL: dataURL, crc32: crc32 };
});
