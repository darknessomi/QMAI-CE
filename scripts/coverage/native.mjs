import { execFileSync } from "node:child_process"
import { closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "../..")
const nativeRoot = join(root, "src-tauri")
const reportRoot = join(root, "coverage", "native")
const cargoTarget = resolve(process.env.QMAI_COVERAGE_TARGET_DIR ?? join(nativeRoot, "target", "coverage"))
const suffix = process.platform === "win32" ? ".exe" : ""

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  })
}

const targetLibDir = run("rustc", ["--print", "target-libdir"], { cwd: nativeRoot }).trim()
const llvmPath = resolve(process.env.QMAI_LLVM_TOOLS ?? join(dirname(targetLibDir), "bin"))
const llvm = (name) => join(llvmPath, name + suffix)
for (const tool of ["llvm-ar", "llvm-profdata", "llvm-cov"]) {
  try {
    lstatSync(llvm(tool))
  } catch {
    throw new Error(`缺少 ${tool}。请运行 rustup component add llvm-tools-preview，或将 QMAI_LLVM_TOOLS 指向与 rustc 匹配的 LLVM 工具目录。`)
  }
}

function buildCargoTarget(targetArgs, selectArtifact) {
  const result = run("cargo", [
    "rustc", "--locked", "--target-dir", cargoTarget, "--message-format=json",
    ...targetArgs, "--", "-C", "instrument-coverage",
  ], {
    cwd: nativeRoot,
    env: { ...process.env, CARGO_INCREMENTAL: "0", CARGO_PROFILE_DEV_DEBUG: "0" },
  })
  for (const line of result.trim().split("\n")) {
    if (!line.startsWith("{")) continue
    const message = JSON.parse(line)
    if (message.reason !== "compiler-artifact") continue
    const artifact = selectArtifact(message)
    if (artifact) return artifact
  }
  throw new Error(`Cargo 没有返回 ${targetArgs.join(" ")} 的覆盖率构建产物。`)
}

function exportLcov(profile, objects, destination) {
  const output = openSync(destination, "w")
  try {
    run(llvm("llvm-cov"), [
      "export", "--format=lcov", "--instr-profile", profile,
      ...objects.flatMap((object) => ["--object", object]),
    ], { stdio: ["ignore", output, "inherit"] })
  } finally {
    closeSync(output)
  }
}

function runClangTool(name, args, options = {}) {
  return process.platform === "darwin"
    ? run("xcrun", [name, ...args], options)
    : run(name, args, options)
}

function measureSagRank(runRoot) {
  const binary = join(runRoot, "sag-rank-test" + suffix)
  const raw = join(runRoot, "sag.profraw")
  const profile = join(runRoot, "sag.profdata")
  runClangTool("clang", [
    "-std=c11", "-fprofile-instr-generate", "-fcoverage-mapping",
    "-DSQLITE_CORE", "-DSAG_STATIC",
    join(nativeRoot, "src", "commands", "sag", "sag_rank.c"),
    join(nativeRoot, "tests", "sag_rank_test.c"),
    "-lsqlite3", "-lm", "-o", binary,
  ])
  run(binary, [], { env: { ...process.env, LLVM_PROFILE_FILE: raw } })
  runClangTool("llvm-profdata", ["merge", "-sparse", raw, "-o", profile])
  const report = runClangTool("llvm-cov", ["export", "--format=lcov", "--instr-profile", profile, binary])
  writeFileSync(join(reportRoot, "sag.lcov"), report)
}

mkdirSync(reportRoot, { recursive: true })
const runRoot = mkdtempSync(join(reportRoot, "run-"))
const archive = buildCargoTarget(["--lib"], (result) => (
  result.target.name === "qmai" && result.target.kind.includes("lib")
    ? result.filenames.find((file) => file.endsWith(".rlib"))
    : undefined
))

const archiveDir = join(runRoot, "objects")
mkdirSync(archiveDir)
run(llvm("llvm-ar"), ["x", archive], { cwd: archiveDir })
const productionObjects = readdirSync(archiveDir)
  .filter((name) => name.endsWith(".o") && name.includes(".rcgu."))
  .map((name) => join(archiveDir, name))
if (productionObjects.length === 0) throw new Error("Rust 生产构建缺少可统计的对象文件。")

const binaries = new Map()
for (const name of ["qmai", "qmai-migrate"]) {
  const executable = buildCargoTarget(["--bin", name], (result) => (
    result.target.name === name && result.target.kind.includes("bin") ? result.executable : undefined
  ))
  // Cargo builds uninstrumented copies of binaries for integration tests.
  const instrumented = join(runRoot, name + suffix)
  copyFileSync(executable, instrumented)
  binaries.set(name, instrumented)
  productionObjects.push(instrumented)
}
const migrationExecutable = binaries.get("qmai-migrate")

const testExecutable = buildCargoTarget(["--lib", "--profile", "test"], (result) => (
  result.target.name === "qmai" && result.target.kind.includes("lib") && result.profile.test
    ? result.executable
    : undefined
))
run(testExecutable, [], {
  cwd: nativeRoot,
  stdio: "inherit",
  env: { ...process.env, LLVM_PROFILE_FILE: join(runRoot, "library-%p.profraw") },
})

const migrationTests = buildCargoTarget(["--test", "migration_cli", "--profile", "test"], (result) => (
  result.target.name === "migration_cli" && result.target.kind.includes("test") ? result.executable : undefined
))
run(migrationTests, [], {
  cwd: nativeRoot,
  stdio: "inherit",
  env: {
    ...process.env,
    QMAI_TEST_MIGRATION_CLI: migrationExecutable,
    LLVM_PROFILE_FILE: join(runRoot, "migration-%p.profraw"),
  },
})

const profiles = readdirSync(runRoot).filter((name) => name.endsWith(".profraw"))
  .map((name) => join(runRoot, name))
if (profiles.length === 0) throw new Error("Rust 测试没有生成覆盖率数据。")
const profile = join(runRoot, "native.profdata")
run(llvm("llvm-profdata"), ["merge", "-sparse", ...profiles, "-o", profile])

// 生产构建给出不含 #[cfg(test)] 的可执行行，测试构建提供执行次数。
exportLcov(profile, productionObjects, join(reportRoot, "sources.lcov"))
exportLcov(profile, [testExecutable, migrationExecutable], join(reportRoot, "tests.lcov"))
measureSagRank(runRoot)
