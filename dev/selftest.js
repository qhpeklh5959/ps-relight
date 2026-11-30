/*
 * Big-document test (installed copy only): a 60 MP camera file.
 *
 * Checks the thing the guard used to refuse: opening a 6336x9504 document,
 * getting a low-res preview without live rendering, and applying at full
 * resolution in one pass.
 */
(function () {
  "use strict";

  var R = { when: new Date().toISOString(), log: [], tests: [] };
  var fs = require("uxp").storage.localFileSystem;
  var t0 = Date.now();

  function log(s) {
    R.log.push(((Date.now() - t0) / 1000).toFixed(2) + "s  " + s);
  }
  function t(name, pass, detail) {
    R.tests.push({ name: name, pass: !!pass, detail: detail });
  }
  function sleep(ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  }
  function pack(px) {
    if (px.comps === 3) return px.data;
    var n = (px.data.length / px.comps) | 0;
    var out = new Uint8Array(n * 3);
    for (var i = 0; i < n; i++) {
      out[i * 3] = px.data[i * px.comps];
      out[i * 3 + 1] = px.data[i * px.comps + 1];
      out[i * 3 + 2] = px.data[i * px.comps + 2];
    }
    return out;
  }
  async function readPixels(layerID, size) {
    var doc = app.activeDocument;
    return await core.executeAsModal(
      async function () {
        var o = { documentID: doc.id, componentSize: 8, colorSpace: "RGB" };
        if (layerID) o.layerID = layerID;
        if (size) o.targetSize = size;
        var px = await imaging.getPixels(o);
        var idata = px.imageData;
        var w = idata.width;
        var h = idata.height;
        var comps = idata.components || (idata.hasAlpha ? 4 : 3);
        var data = new Uint8Array(await imageBytes(idata));
        try {
          if (idata.dispose) idata.dispose();
        } catch (e) {}
        return { w: w, h: h, comps: comps, data: data };
      },
      { commandName: "bigdoc read" }
    );
  }
  async function savePNG(name, px) {
    var d = await fs.getDataFolder();
    var bytes = PNG.encode(px.w, px.h, pack(px), false);
    var f = await d.createFile(name, { overwrite: true });
    await f.write(bytes.buffer ? bytes.buffer : bytes);
    log("saved " + name + " " + px.w + "x" + px.h);
  }

  async function main() {
    var d = await fs.getDataFolder();
    var entry = await d.getEntry("big.jpg");
    var tOpen = Date.now();
    await core.executeAsModal(
      async function () {
        await app.open(entry);
      },
      { commandName: "bigdoc open" }
    );
    log("opened in " + (Date.now() - tOpen) + " ms");
    await sleep(1500);

    var doc = app.activeDocument;
    var mp = (doc.width * doc.height) / 1e6;
    log("doc " + doc.width + "x" + doc.height + " = " + mp.toFixed(1) + " MP, bits " + doc.bitsPerChannel);

    if (!S.src) {
      await refreshSource(true);
      await sleep(800);
    }
    t("60 MP document is accepted", !!S.src, { doc: doc.width + "x" + doc.height, mp: Number(mp.toFixed(1)) });
    if (!S.src) return;

    t("preview falls back to low resolution", S.src.w <= 300, { preview: S.src.w + "x" + S.src.h });
    t("big-document mode is on", S.bigDoc === true, { bigDoc: S.bigDoc, info: dom.docInfo.textContent });

    /* dragging must not re-render while the mouse is down */
    var t1 = Date.now();
    onParamChange("az", false);
    var dragMs = Date.now() - t1;
    t("dragging stays responsive on a 60 MP file", dragMs < 150, {
      dragMs: dragMs,
      live: S.lastMs <= 120 ? "live preview" : "deferred to release",
      lastRenderMs: S.lastMs,
      status: dom.status.textContent
    });

    /* preview render time at preview resolution */
    var t2 = Date.now();
    renderPreview();
    var previewMs = Date.now() - t2;
    log("preview render " + previewMs + " ms at " + S.src.w + "x" + S.src.h);
    t("preview renders quickly", previewMs < 400, { ms: previewMs });

    /* full resolution apply */
    S.params.az = 90;
    S.params.el = 30;
    S.params.intensity = 130;
    S.params.ambient = 35;
    S.params.material = 0;
    var t3 = Date.now();
    await apply();
    var applyMs = Date.now() - t3;
    await sleep(800);
    log("apply took " + applyMs + " ms: " + dom.status.textContent);
    t("full-resolution apply completes", /已生成新图层/.test(dom.status.textContent), {
      ms: applyMs,
      status: dom.status.textContent
    });

    var out = await readPixels(null, { width: 640, height: 960 });
    await savePNG("big_after.png", out);
    var input = await readPixels(null, { width: 640, height: 960 });
    t("result has the full document size", app.activeDocument.width === doc.width, {
      w: app.activeDocument.width,
      h: app.activeDocument.height
    });
    log("sampled output " + out.w + "x" + out.h);
  }

  main()
    .catch(function (e) {
      R.fatal = (e && e.message) || String(e);
      R.stack = e && e.stack;
      log("FATAL " + R.fatal);
    })
    .then(async function () {
      var d = await fs.getDataFolder();
      var f = await d.createFile("big.json", { overwrite: true });
      await f.write(JSON.stringify(R, null, 2));
    });
})();
