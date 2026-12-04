#!/usr/bin/env node
/**
 * 定案护栏（decisions guard）
 *
 * 这里锁的是**已经定案并写进 AGENTS.md 的行为**。
 * 任何回滚 / 重构 / 顺手修复，只要破坏了它们，这个脚本就会红 —— 不许交付。
 * 只做静态断言（不需要 Photoshop），几毫秒跑完。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const main = fs.readFileSync(path.join(ROOT, "relight-plugin", "main.js"), "utf8");
const core = fs.readFileSync(path.join(ROOT, "relight-plugin", "js", "core.js"), "utf8");

let failed = 0;
function ok(name, cond, detail) {
  if (cond) {
    console.log("  ok   " + name);
  } else {
    failed++;
    console.log("  FAIL " + name + (detail ? "  (" + detail + ")" : ""));
  }
}

console.log("[decisions]");

// D1. 主体蒙版：读**当前选中图层**的蒙版（这是用户确认过的 3.69.4 行为）
ok("mask is read from the currently selected layer",
   /useSelectionAsSubject\(\)/.test(main) && /placeMaskInFrame/.test(main));

// D2. 蒙版探测每个文档只跑一次（否则轮询会反复抢用户的图层选中 → "点别的图层时乱动"）
ok("the mask probe runs at most once per document",
   /maskProbeDocKey/.test(main));

// D3. 蒙版坐标系：只在"蒙版尺寸≈图层 bounds"时才按 bounds 变换
ok("placeMaskInFrame refuses to transform frame-space masks",
   /mask already in frame space/.test(main) &&
   /placeMaskInFrame/.test(main));

// D4. 高光必须乘主体蒙版权重（蒙版外不能有光斑）
ok("specular is masked by subjectOnly", /specMaskW/.test(core));

// D5. 蒙版不持久化
ok("the subject mask is not persisted to disk",
   !/subject-mask\.bin", \{ overwrite/.test(main));

// D6. 恒等：目标光 == 原光时逐像素不变
ok("identity path exists (sameLight)", /sameLight/.test(core));

// D7. 只有一条渲染路径（不许再分叉）
ok("preview has a single render path", !/S\.softMode\) out = render/.test(main));

// D8. 核心打光内核 == 用户确认过的 3.69.4 基线（不许擅自加权重/改公式）
//     基线核心 = 柔光合成 + 合成后高光（无曲率加权、无二次变换）
ok("the lighting kernel keeps the confirmed 3.69.4 core",
   /specMaskW/.test(core) && /dnEff = lam\[i\] - 0\.15 \* lam0\[i\]/.test(core));
// D9. 眼神光：高光按曲率加权（2026-12-05 用户点名要加）
ok("catchlight is curvature weighted", /cw > 0\.06/.test(core));
// D10. 明暗交界线用软膝，不是硬截断 max(0,x)
ok("the terminator uses a soft knee", /termSoft/.test(core));

console.log(failed === 0 ? "\ndecisions: all good" : "\ndecisions: " + failed + " broken");
process.exit(failed === 0 ? 0 : 1);
