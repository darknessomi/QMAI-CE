import { EventEmitter } from "node:events"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock("node:child_process", () => ({ spawn }))

const projectRoot = fileURLToPath(new URL("../", import.meta.url))
const originalArgv = process.argv

function runWith(...args) {
  process.argv = [...originalArgv.slice(0, 2), ...args]
  return import("./migrate-novel-memory.mjs")
}

function childExit(status, signal = null) {
  const child = new EventEmitter()
  queueMicrotask(() => child.emit("exit", status, signal))
  return child
}

beforeEach(() => {
  spawn.mockReset().mockImplementation(() => childExit(0))
})

afterEach(() => {
  process.argv = originalArgv
  vi.restoreAllMocks()
  vi.resetModules()
})

it("缺少项目目录时打印用法并在启动子进程前退出", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => { throw new Error(`退出 ${status}`) })
  await expect(runWith()).rejects.toThrow("退出 1")
  expect(error).toHaveBeenCalledWith(expect.stringContaining("小说项目目录"))
  expect(exit).toHaveBeenCalledWith(1)
  expect(spawn).not.toHaveBeenCalled()
})

it.each(["--dry-run", "--apply", "--rollback"])("从 CLI 转发 %s 和绝对项目路径", async (mode) => {
  const notice = vi.spyOn(console, "error").mockImplementation(() => {})
  const signals = new Map()
  vi.spyOn(process, "on").mockImplementation((name, handler) => {
    signals.set(name, handler)
    return process
  })
  const target = "迁移样本/渡口小说"
  await runWith(mode, target)
  const writing = mode !== "--dry-run"
  const options = { cwd: projectRoot, stdio: "inherit", detached: writing, windowsHide: true }
  const prepareWorker = join(projectRoot, "scripts/prepare-migration-worker.mjs")
  const cargoArgs = ["run", "--locked", "--quiet", "--manifest-path", join(projectRoot, "src-tauri/Cargo.toml"), "--bin", "qmai-migrate", "--", mode, resolve(target)]
  expect(spawn.mock.calls).toEqual([
    ...(mode === "--rollback" ? [] : [[process.execPath, [prepareWorker], options]]),
    ["cargo", cargoArgs, options],
  ])
  if (!writing) {
    expect(signals.size).toBe(0)
    expect(notice).not.toHaveBeenCalled()
  } else {
    expect(signals.has(process.platform === "win32" ? "SIGBREAK" : "SIGQUIT")).toBe(true)
    signals.get("SIGINT")()
    expect(notice).toHaveBeenLastCalledWith(expect.stringContaining("等待操作结束"))
  }
})

it("准备迁移子进程被中断时转发退出码，跳过正式迁移", async () => {
  spawn.mockImplementationOnce(() => childExit(null, "SIGINT"))
  const exit = vi.spyOn(process, "exit").mockImplementation((status) => { throw new Error(`退出 ${status}`) })
  await expect(runWith("--dry-run", "/fixture/book")).rejects.toThrow("退出 130")
  expect(exit).toHaveBeenCalledWith(130)
  expect(spawn).toHaveBeenCalledOnce()
})

it("无法启动原生迁移工具时报告实际错误", async () => {
  vi.spyOn(process, "on").mockReturnValue(process)
  vi.spyOn(console, "error").mockImplementation(() => {})
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter()
    queueMicrotask(() => child.emit("error", new Error("找不到 cargo")))
    return child
  })
  await expect(runWith("--rollback", "/fixture/book")).rejects.toThrow("启动迁移工具失败：找不到 cargo")
})
