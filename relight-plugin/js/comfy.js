/*
 * Minimal ComfyUI client.
 *
 * The panel uses it to turn "compute normals" into one click: upload the
 * picture, queue a DSINE / StableNormal workflow, wait for the result, hand the
 * PNG back to Photoshop as a layer.
 *
 * Everything here is plain functions over fetch() so it can be unit-tested
 * against a stub server without Photoshop.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Comfy = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function join(base, path) {
    return String(base || "").replace(/\/+$/, "") + path;
  }

  /** Default workflow: one image in, one normal map out (DSINE). */
  function defaultWorkflow(imageName) {
    return {
      "1": {
        class_type: "LoadImage",
        inputs: { image: imageName, upload: "image" }
      },
      "2": {
        class_type: "DSINE-NormalMapPreprocessor",
        inputs: {
          image: ["1", 0],
          detect_resolution: 1024,
          scale_strength: 1.0,
          bg_threshold: 0.1,
          colorspace: "rgb"
        }
      },
      "3": {
        class_type: "SaveImage",
        inputs: { images: ["2", 0], filename_prefix: "relight_normals" }
      }
    };
  }

  /**
   * Which normal-estimation backend does this ComfyUI have?
   *   dsine  — comfyui_controlnet_aux (no extra weights)
   *   moge   — MoGe geometry nodes (needs the MoGe weights)
   *   null   — nothing usable installed
   */
  function detectBackend(objectInfo) {
    if (!objectInfo) return null;
    if (objectInfo["DSINE-NormalMapPreprocessor"]) return "dsine";
    if (objectInfo["MoGeInference"] && objectInfo["MoGeRender"]) return "moge";
    if (objectInfo["DA3Inference"] && objectInfo["DA3Render"]) return "da3";
    return null;
  }

  function defaultsOf(objectInfo, node, field, fallback) {
    var n = objectInfo && objectInfo[node];
    var spec = n && n.input && n.input.required && n.input.required[field];
    if (spec && spec[1] && spec[1].default !== undefined) return spec[1].default;
    if (spec && spec[1] && spec[1].options && spec[1].options.length) return spec[1].options[0];
    return fallback;
  }

  /** Workflow for the backend we found, using that node pack's own defaults. */
  function buildWorkflow(backend, imageName, objectInfo) {
    if (backend === "moge") {
      return {
        "1": { class_type: "LoadImage", inputs: { image: imageName, upload: "image" } },
        "2": {
          class_type: "LoadMoGeModel",
          inputs: { model_name: defaultsOf(objectInfo, "LoadMoGeModel", "model_name", "") }
        },
        "3": {
          class_type: "MoGeInference",
          inputs: {
            moge_model: ["2", 0],
            image: ["1", 0],
            resolution_level: defaultsOf(objectInfo, "MoGeInference", "resolution_level", 9),
            fov_x_degrees: defaultsOf(objectInfo, "MoGeInference", "fov_x_degrees", 0),
            batch_size: defaultsOf(objectInfo, "MoGeInference", "batch_size", 1),
            force_projection: defaultsOf(objectInfo, "MoGeInference", "force_projection", false),
            apply_mask: defaultsOf(objectInfo, "MoGeInference", "apply_mask", false),
            refine_steps: defaultsOf(objectInfo, "MoGeInference", "refine_steps", 0)
          }
        },
        "4": {
          class_type: "MoGeRender",
          // DirectX = green is -Y down, exactly what the light dials assume
          inputs: { moge_geometry: ["3", 0], output: "normal_directx" }
        },
        "5": { class_type: "SaveImage", inputs: { images: ["4", 0], filename_prefix: "relight_normals" } }
      };
    }
    if (backend === "da3") return null; // depth only, no normals
    return defaultWorkflow(imageName);
  }

  /** Upload a PNG into ComfyUI's input folder. Returns the stored name. */
  async function uploadImage(base, bytes, filename, fetchImpl) {
    var f = fetchImpl || fetch;
    var form = new FormData();
    var blob = new Blob([bytes], { type: "image/png" });
    form.append("image", blob, filename);
    form.append("overwrite", "true");
    var res = await f(join(base, "/upload/image"), { method: "POST", body: form });
    var text = await res.text();
    if (!res.ok) throw new Error("上传失败 " + res.status + " " + text.slice(0, 160));
    var json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error("上传返回不是 JSON：" + text.slice(0, 120));
    }
    if (!json || !json.name) throw new Error("上传返回缺少 name");
    return json.subfolder ? json.subfolder + "/" + json.name : json.name;
  }

  /** Queue a workflow, returns the prompt id. */
  async function queuePrompt(base, workflow, fetchImpl) {
    var f = fetchImpl || fetch;
    var res = await f(join(base, "/prompt"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: "ps-relight" })
    });
    var text = await res.text();
    if (!res.ok) {
      // ComfyUI answers 400 with the reason (unknown node, bad input name…)
      throw new Error("排队失败 " + res.status + "：" + text.slice(0, 300));
    }
    var json = JSON.parse(text);
    if (!json.prompt_id) throw new Error("排队返回缺少 prompt_id");
    return json.prompt_id;
  }

  function firstImage(historyEntry) {
    if (!historyEntry) return null;
    var outputs = historyEntry.outputs || {};
    var keys = Object.keys(outputs);
    for (var i = 0; i < keys.length; i++) {
      var imgs = outputs[keys[i]].images;
      if (imgs && imgs.length) return imgs[0];
    }
    return null;
  }

  /** Poll /history until the prompt finishes; returns the image descriptor. */
  async function waitForPrompt(base, promptId, fetchImpl, opts) {
    var f = fetchImpl || fetch;
    var o = opts || {};
    var timeout = o.timeoutMs || 180000;
    var interval = o.intervalMs || 800;
    var t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      var res = await f(join(base, "/history/" + promptId));
      if (res.ok) {
        var json = await res.json();
        var entry = json && json[promptId];
        if (entry) {
          if (entry.status && entry.status.status_str === "error") {
            throw new Error("ComfyUI 执行失败：" + JSON.stringify(entry.status).slice(0, 200));
          }
          var img = firstImage(entry);
          if (img) return img;
        }
      }
      await new Promise(function (r) {
        setTimeout(r, interval);
      });
    }
    throw new Error("等待超时（" + Math.round(timeout / 1000) + " 秒）");
  }

  /** Download one output image as bytes. */
  async function fetchImage(base, image, fetchImpl) {
    var f = fetchImpl || fetch;
    var q =
      "/view?filename=" + encodeURIComponent(image.filename) +
      "&subfolder=" + encodeURIComponent(image.subfolder || "") +
      "&type=" + encodeURIComponent(image.type || "output");
    var res = await f(join(base, q));
    if (!res.ok) throw new Error("下载结果失败 " + res.status);
    var buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  async function objectInfo(base, fetchImpl) {
    var f = fetchImpl || fetch;
    var res = await f(join(base, "/object_info"));
    if (!res.ok) throw new Error("读取 /object_info 失败 " + res.status);
    return await res.json();
  }

  return {
    defaultWorkflow: defaultWorkflow,
    detectBackend: detectBackend,
    buildWorkflow: buildWorkflow,
    objectInfo: objectInfo,
    uploadImage: uploadImage,
    queuePrompt: queuePrompt,
    waitForPrompt: waitForPrompt,
    fetchImage: fetchImage
  };
});
