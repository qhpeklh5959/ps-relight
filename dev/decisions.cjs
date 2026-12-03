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

// D1. 主体蒙版：必须逐个图层试选后再读（AGENTS 6.3b）
ok("mask is probed by selecting layers one by one",
   /Relight 试选图层/.test(main) && /layerHasMask\(d, cand\)/.test(main));

// D2. 试选后**不要**把选中还原到上一层（否则之后读蒙版读的是法线层 → mask=none）
ok("the layer selection is left on the mask layer (not restored)",
   !/Relight 恢复选中/.test(main) && /adopt: mask found=/.test(main));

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

// D8. 眼神光：高光按曲率加权
ok("specular is curvature weighted (catchlight)", /cBoost/.test(core));

console.log(failed === 0 ? "\ndecisions: all good" : "\ndecisions: " + failed + " broken");
process.exit(failed === 0 ? 0 : 1);
