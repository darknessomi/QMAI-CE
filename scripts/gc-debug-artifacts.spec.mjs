import { join, sep } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const files = vi.hoisted(() => ({
  readdir: vi.fn(),
  rm: vi.fn(),
  stat: vi.fn(),
}))
vi.mock("node:fs/promises", () => files)

const debug = join(import.meta.dirname, "..", "src-tauri", "target", "debug")
const deps = join(debug, "deps")
const incremental = join(debug, "incremental")
const previous = "0123456789abcdef"
const current = "fedcba9876543210"
const unrelated = "aaaaaaaaaaaaaaaa"

function entry(name, directory) {
  return { name, isDirectory: () => directory, isFile: () => !directory }
}

function fakeArtifacts({ size = 3, failures = {} } = {}) {
  const paths = new Map()
  for (const dir of [debug, deps, incremental]) paths.set(dir, { directory: true })
  for (const hash of [previous, current]) {
    const modified = hash === current ? 200 : 100
    for (const name of [`qmai-${hash}`, `qmai-${hash}.d`, `liblance-${hash}.rmeta`, `liblance-${hash}.rlib`]) {
      paths.set(join(deps, name), { size, modified })
    }
    paths.set(join(incremental, `qmai-${hash}`), { directory: true, modified })
    paths.set(join(incremental, `qmai-${hash}`, "work.bin"), { size, modified })
  }
  paths.set(join(deps, `qmai-${unrelated}.d`), { size, modified: 300 })
  paths.set(join(deps, `qmai-${unrelated}`), { directory: true, modified: 300 })
  paths.set(join(deps, "another-crate"), { size, modified: 300 })
  paths.set(join(incremental, "another-crate"), { directory: true, modified: 300 })
  paths.set(join(incremental, "qmai-log"), { size, modified: 300 })
  files.stat.mockImplementation(async path => {
    const info = paths.get(path)
    if (!info) throw Object.assign(new Error("fixture missing"), { code: "ENOENT" })
    return { ...entry("", info.directory), mtimeMs: info.modified ?? 0, size: info.size ?? 0 }
  })
  files.readdir.mockImplementation(async (path, options) => {
    const prefix = path + sep
    const children = [...paths].filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes(sep))
    return children.map(([key, info]) => {
      const name = key.slice(prefix.length)
      return options?.withFileTypes ? entry(name, info.directory) : name
    })
  })
  files.rm.mockImplementation(async path => {
    if (failures[path]) throw failures[path]
    for (const key of paths.keys()) {
      if (key === path || key.startsWith(path + sep)) paths.delete(key)
    }
  })
  return paths
}

beforeEach(() => {
  vi.resetModules()
  for (const mock of Object.values(files)) mock.mockReset()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

it("仅保留最新一组 QMAI 和 Lance 产物，统计清理空间", async () => {
  const paths = fakeArtifacts()
  await import("./gc-debug-artifacts.mjs")
  expect(paths.has(join(deps, `qmai-${current}`))).toBe(true)
  expect(paths.has(join(deps, `qmai-${current}.d`))).toBe(true)
  expect(paths.has(join(deps, `liblance-${current}.rlib`))).toBe(true)
  expect(paths.has(join(deps, "another-crate"))).toBe(true)
  expect(paths.has(join(incremental, `qmai-${current}`, "work.bin"))).toBe(true)
  expect(paths.has(join(incremental, "another-crate"))).toBe(true)
  expect(paths.has(join(incremental, "qmai-log"))).toBe(true)
  expect(files.rm.mock.calls).toEqual([
    join(deps, `qmai-${previous}`),
    join(deps, `qmai-${previous}.d`),
    join(deps, `qmai-${unrelated}.d`),
    join(deps, `qmai-${unrelated}`),
    join(deps, `liblance-${previous}.rmeta`),
    join(deps, `liblance-${previous}.rlib`),
    join(incremental, `qmai-${previous}`),
  ].map(path => [path, { recursive: true, force: true }]))
  expect(console.log).toHaveBeenCalledExactlyOnceWith("已清理历史 debug 编译：7 项，释放 18 B")
})

it.each([
  { size: 1024 ** 2, freed: "4 MB" },
  { size: 1024 ** 3, freed: "4.0 GB" },
])("跳过正在消失或无法清理的旧产物，输出实际释放的 $freed", async ({ size, freed }) => {
  const denied = join(deps, `qmai-${previous}`)
  const disappeared = join(deps, `qmai-${previous}.d`)
  fakeArtifacts({ size, failures: {
    [denied]: Object.assign(new Error("fixture denied"), { code: "EACCES" }),
    [disappeared]: Object.assign(new Error("fixture gone"), { code: "ENOENT" }),
  } })
  await import("./gc-debug-artifacts.mjs")
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("fixture denied"))
  expect(console.log).toHaveBeenCalledExactlyOnceWith(`已清理历史 debug 编译：5 项，释放 ${freed}`)
})

it.each([false, true])("没有可清理的产物时安静返回（有构建目录：%s）", async (hasDebugDir) => {
  files.stat.mockImplementation(async path => {
    if (hasDebugDir && path === debug) return { isDirectory: () => true }
    throw Object.assign(new Error("fixture missing"), { code: "ENOENT" })
  })
  await import("./gc-debug-artifacts.mjs")
  expect(files.rm).not.toHaveBeenCalled()
  expect(console.warn).not.toHaveBeenCalled()
  expect(console.log).not.toHaveBeenCalled()
})
