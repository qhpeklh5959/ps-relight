#!/usr/bin/env node
/**
 * 交付前的完整性检查：专门拦"我删到了范围外的东西"。
 * 只看结构，不比实现细节。
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "relight-plugin");
const main = fs.readFileSync(path.join(root, "main.js"), "utf8");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "styles.css"), "utf8");

let fails = 0;
function check(name, ok, detail) {
  if (!ok) fails++;
  console.log((ok ? "  ok   " : "  FAIL ") + name + (ok || !detail ? "" : "   " + detail));
}

// 1) 每个按钮：有 id、有 dom 变量、有 click 监听
const btnIds = [...html.matchAll(/id="(btn-[a-z0-9-]+)"/g)].map((m) => m[1]);
const alias = {};
for (const m of main.matchAll(/dom\.(\w+) = el\("(btn-[a-z0-9-]+)"\)/g)) alias[m[2]] = m[1];
const dead = btnIds.filter((id) => !alias[id] || !main.includes("dom." + alias[id] + ".addEventListener"));
check("每个按钮都有 click 监听", dead.length === 0, dead.join(", "));

// 2) dom.X 被用了但没绑定（运行时才会炸）
const used = new Set([...main.matchAll(/dom\.(\w+)\.addEventListener/g)].map((m) => m[1]));
const bound = new Set([...main.matchAll(/dom\.(\w+) = el\(/g)].map((m) => m[1]));
const missing = [...used].filter((n) => !bound.has(n));
check("用到的 dom 节点都已绑定", missing.length === 0, missing.join(", "));

// 3) 同一个 dom 变量被绑了两次
// 只统计"独立语句"形式的绑定；`dom.x || (dom.x = el(...))` 这种惰性回退是允许的
const dupBind = {};
for (const m of main.matchAll(/^[ \t]*dom\.(\w+) = el\(/gm)) dupBind[m[1]] = (dupBind[m[1]] || 0) + 1;
const dupBound = Object.entries(dupBind).filter(([, n]) => n > 1);
check("dom 变量没有重复赋值", dupBound.length === 0, dupBound.map(([k, n]) => k + "×" + n).join(", "));

// 4) 同一个按钮挂了两个 click
const clickCount = {};
for (const m of main.matchAll(/dom\.(\w+)\.addEventListener\("click"/g)) clickCount[m[1]] = (clickCount[m[1]] || 0) + 1;
const dbl = Object.entries(clickCount).filter(([, n]) => n > 1);
check("没有重复挂 click", dbl.length === 0, dbl.map(([k, n]) => k + "×" + n).join(", "));

// 5) html 里 id 唯一
const ids = [...html.matchAll(/id="([a-zA-Z0-9-]+)"/g)].map((m) => m[1]);
const dupIds = ids.filter((id, i) => ids.indexOf(id) !== i);
check("html 的 id 唯一", dupIds.length === 0, [...new Set(dupIds)].join(", "));

// 6) 同一个选择器的同一个属性被写了两遍（上次 .dirpad 的 display 冲突直接让布局崩）
//    只看顶层规则：@media / 状态前缀里的覆盖是合法的
function topLevelRules(text) {
  const out = [];
  let depth = 0;
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      depth++;
      if (depth === 1) {
        buf = "";
        continue;
      }
    }
    if (ch === "}") {
      depth--;
      continue;
    }
    if (depth === 1) buf += ch;
    if (depth === 2 && !buf.trim()) continue;
  }
  // 简化：直接按"顶层块"切分（不含 @media 内的块）
  const stripped = text.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  for (const m of stripped.matchAll(/(^|\})([^{}@]+)\{([^}]*)\}/g)) {
    out.push({ sel: m[2], body: m[3] });
    void m[1];
  }
  return out;
}
const propSeen = {};
for (const rule of topLevelRules(css)) {
  const sels = rule.sel.split(",").map((x) => x.trim()).filter((x) => /^\.[a-z0-9-]+$/.test(x));
  const decls = rule.body.split(";").map((d) => d.split(":")[0].trim()).filter(Boolean);
  for (const sel of sels) for (const prop of decls) propSeen[sel + "|" + prop] = (propSeen[sel + "|" + prop] || 0) + 1;
}
const dupProps = Object.entries(propSeen).filter(([, n]) => n > 1);
check("css 顶层没有重复属性", dupProps.length === 0, dupProps.map(([k]) => k.replace("|", " → ")).join(", "));

// 7) 标签配平
const cnt = (s, t) => s.split(t).length - 1;
check("div 标签配平", cnt(html, "<div") === cnt(html, "</div>"), cnt(html, "<div") + " vs " + cnt(html, "</div>"));
check("button 标签配平", cnt(html, "<button") === cnt(html, "</button>"), cnt(html, "<button") + " vs " + cnt(html, "</button>"));
check("css 花括号配平", cnt(css, "{") === cnt(css, "}"), cnt(css, "{") + " vs " + cnt(css, "}"));

// 8) 关键函数都还在（历史上被整段删过）
const REQUIRED = [
  "setupUi", "buildSliders", "paintAllSliders", "paintSphere", "paintDial", "attachSphere",
  "computeNormalsWithComfy", "sleepMs", "oneClickPortrait", "toggleSubjectNormals",
  "applySubjectNormals", "toggleNormalY", "hideLayer", "hideAuxLayers", "cleanTempFiles",
  "updateSelInfo", "renderPreview", "renderSoftPreview", "renderInto", "autoFuse",
  "loadDepthFromLayer", "loadRefFromLayer", "calibrateDepth", "calibrateFromNormals",
  "startDocWatch", "looksLikeNormalDocument", "coreParams", "readSelectionMask",
  "useSelectionAsSubject", "autoAdoptSelection", "saveState", "restoreState",
  "adoptDocumentAssets", "scheduleSaveState", "setDocInfo", "emptyState", "resetParams",
  "clearDepth", "clearRef", "toggleDepthInvert", "toggleCanvasPreview"
];
const gone = REQUIRED.filter((f) => !new RegExp("function\\s+" + f + "\\b").test(main));
check("关键函数都在", gone.length === 0, gone.join(", "));

// BUILD 必须等于 manifest.version，否则面板会一直显示旧版本号（真实踩过的坑）
{
  const man = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "relight-plugin", "manifest.json"), "utf8"));
  const m = main.match(/var BUILD = "([0-9.]+)";/);
  const build = m ? m[1] : null;
  {
  // 按钮排版：低优先级的 .toolrow .btn 会被后面的 .btn.small{flex:1} 覆盖，
  // 所以必须存在更高优先级的规则（真实踩过：改了半天没生效）
  const css = fs.readFileSync(path.join(__dirname, "..", "relight-plugin", "styles.css"), "utf8");
  check("工具行按钮有更高优先级的排版规则", /\.toolrow \.btn\.small\s*\{[^}]*flex:/.test(css), "缺少 .toolrow .btn.small { flex: … }");
}

check("BUILD 与 manifest 版本一致", build === man.version, "BUILD=" + build + " manifest=" + man.version);
}

console.log(fails === 0 ? "\nintegrity: all good" : "\nintegrity: " + fails + " problem(s)");
process.exit(fails === 0 ? 0 : 1);
