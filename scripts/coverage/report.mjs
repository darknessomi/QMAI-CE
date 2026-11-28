import { globSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

const root = resolve(import.meta.dirname, "../..")
const coverage = join(root, "coverage")
const thresholds = { overall: 90, logic: 90, ui: 70 }
const labels = { overall: "项目整体", logic: "业务逻辑", ui: "UI" }

function repositoryPath(path) {
  return relative(root, isAbsolute(path) ? path : resolve(root, path)).split(sep).join("/")
}

function isUi(file) {
  return /^(src\/(components\/|hooks\/|App\.tsx$|main\.tsx$)|extension\/|src-tauri\/src\/(commands\/reader_window|macos_window|plugins\/login_window)\.rs$)/.test(file)
}

function emptyMetrics() {
  return { lines: { covered: 0, total: 0 }, branches: { covered: 0, total: 0 } }
}

const sections = { overall: emptyMetrics(), logic: emptyMetrics(), ui: emptyMetrics() }
const tools = { vitest: emptyMetrics(), sdk: emptyMetrics(), native: emptyMetrics() }

function collect(tool, file, lines, branches = { covered: 0, total: 0 }) {
  for (const bucket of [sections.overall, sections[isUi(file) ? "ui" : "logic"], tools[tool]]) {
    bucket.lines.covered += lines.covered
    bucket.lines.total += lines.total
    bucket.branches.covered += branches.covered
    bucket.branches.total += branches.total
  }
}

function readLcov(path) {
  const files = new Map()
  let current
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.startsWith("SF:")) {
      const file = repositoryPath(line.slice(3))
      if (!files.has(file)) files.set(file, { lines: new Map(), branchTotal: 0, branchCovered: 0 })
      current = files.get(file)
    } else if (current && line.startsWith("DA:")) {
      const [number, count] = line.slice(3).split(",").map(Number)
      current.lines.set(number, (current.lines.get(number) ?? false) || count > 0)
    } else if (current && line.startsWith("BRF:")) {
      current.branchTotal += Number(line.slice(4))
    } else if (current && line.startsWith("BRH:")) {
      current.branchCovered += Number(line.slice(4))
    } else if (line === "end_of_record") {
      current = undefined
    }
  }
  return files
}

const vitest = JSON.parse(readFileSync(join(coverage, "frontend", "coverage-summary.json"), "utf8"))
for (const [file, metrics] of Object.entries(vitest)) {
  if (file !== "total") collect("vitest", repositoryPath(file), metrics.lines, metrics.branches)
}

const sdk = readLcov(join(coverage, "sdk.lcov"))
const sdkSources = globSync(["sdk/*.mjs", "sdk/runtime/*.mjs"], { cwd: root })
  .map((path) => path.split(sep).join("/"))
for (const file of sdkSources) {
  const metric = sdk.get(file)
  if (!metric) throw new Error(`SDK 覆盖率缺少 ${file}，请先从测试入口加载该文件。`)
  collect("sdk", file, {
    covered: [...metric.lines.values()].filter(Boolean).length,
    total: metric.lines.size,
  }, { covered: metric.branchCovered, total: metric.branchTotal })
}

const nativeSources = readLcov(join(coverage, "native", "sources.lcov"))
const nativeTests = readLcov(join(coverage, "native", "tests.lcov"))
for (const [file, metric] of nativeSources) {
  if (!file.startsWith("src-tauri/src/")) continue
  const tested = nativeTests.get(file)?.lines
  collect("native", file, {
    covered: [...metric.lines.keys()].filter((line) => tested?.get(line)).length,
    total: metric.lines.size,
  })
}

const sag = readLcov(join(coverage, "native", "sag.lcov"))
const sagPath = "src-tauri/src/commands/sag/sag_rank.c"
const sagMetric = sag.get(sagPath)
if (!sagMetric?.lines.size) throw new Error("缺少 SAG2 的 C 排名适配器覆盖率。")
collect("native", sagPath, {
  covered: [...sagMetric.lines.values()].filter(Boolean).length,
  total: sagMetric.lines.size,
})

for (const [tool, metric] of Object.entries(tools)) {
  if (!metric.lines.total) throw new Error(`${tool} 报告没有可统计的生产代码行。`)
}

function percentage({ covered, total }) {
  return total > 0 ? (covered / total) * 100 : null
}

const report = Object.fromEntries(Object.entries(sections).map(([key, metric]) => [key, {
  ...metric,
  linePercentage: percentage(metric.lines),
  branchPercentage: percentage(metric.branches),
  threshold: thresholds[key],
  passed: metric.lines.covered * 100 >= metric.lines.total * thresholds[key],
}]))

writeFileSync(join(coverage, "summary.json"), JSON.stringify({ sections: report, tools }, null, 2) + "\n")
console.table(Object.fromEntries(Object.entries(report).map(([key, values]) => [labels[key], {
  行覆盖率: `${values.linePercentage.toFixed(2)}% (${values.lines.covered}/${values.lines.total})`,
  "分支覆盖率（JS）": `${values.branchPercentage.toFixed(2)}%`,
  目标: `${values.threshold}%`,
  达标: values.passed ? "是" : "否",
}])))
console.log("原生行覆盖率按当前平台的生产构建统计，分支覆盖率来自 Vitest 和 Node.js。")

if (process.argv.includes("--check") && Object.values(report).some(({ passed }) => !passed)) {
  process.exitCode = 1
}
