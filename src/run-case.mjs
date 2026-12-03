// 用法：
//   node src/run-case.mjs <case.json> [<case.json> ...] [--json]
// 默认渲染中文报告；--json 输出引擎结果 JSON。
import fs from "node:fs";
import process from "node:process";
import { runCase } from "./domain/engine.mjs";
import { renderTextReport } from "./domain/report.mjs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const paths = args.filter((arg) => !arg.startsWith("--"));
if (!paths.length) {
  console.error("用法：node src/run-case.mjs <case.json> [<case.json> ...] [--json]");
  process.exit(2);
}

const results = [];
for (const path of paths) {
  const caseData = JSON.parse(fs.readFileSync(path, "utf8"));
  try {
    results.push(runCase(caseData));
  } catch (error) {
    console.error(`案例 ${path} 处理失败：${error.message}`);
    process.exit(1);
  }
}

if (asJson) {
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
} else {
  results.forEach((result, index) => {
    if (index > 0) console.log("\n" + "=".repeat(80) + "\n");
    console.log(renderTextReport(result));
  });
}
