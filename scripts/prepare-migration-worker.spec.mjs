import { expect, it, vi } from "vitest"

const { build, execFileSync, mkdir, access, copyFile, chmod } = vi.hoisted(() => ({
  build: vi.fn(),
  execFileSync: vi.fn(),
  mkdir: vi.fn(),
  access: vi.fn(),
  copyFile: vi.fn(),
  chmod: vi.fn(),
}))

vi.mock("node:child_process", () => ({ execFileSync }))
vi.mock("node:fs/promises", () => ({ access, chmod, copyFile, mkdir }))
vi.mock("vite", () => ({ build }))

it.runIf(process.platform === "darwin")("迁移构建拒绝依赖安装目录动态库的 Node", async () => {
  execFileSync.mockReturnValue(
    "/opt/homebrew/bin/node:\n\t@rpath/libnode.137.dylib (compatibility version 0.0.0, current version 0.0.0)\n",
  )

  await expect(import("./prepare-migration-worker.mjs")).rejects.toThrow("macOS 构建需要可独立运行的 Node.js")
  expect(mkdir).not.toHaveBeenCalled()
  expect(build).not.toHaveBeenCalled()
})

it("准备迁移运行时会打包 worker、当前 Node 和许可证", async () => {
  vi.resetModules()
  execFileSync.mockReturnValue(`${process.execPath}:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n`)
  access.mockRejectedValueOnce(new Error("可执行文件旁没有许可证")).mockResolvedValueOnce(undefined)
  await import("./prepare-migration-worker.mjs")
  expect(mkdir).toHaveBeenCalledWith(expect.stringContaining("migration"), { recursive: true })
  expect(build).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    configFile: false,
    build: expect.objectContaining({
      target: "node24",
      emptyOutDir: false,
      lib: expect.objectContaining({ entry: expect.stringContaining("refresh.ts"), formats: ["es"] }),
    }),
  }))
  const executable = process.platform === "win32" ? "node.exe" : "node"
  expect(copyFile).toHaveBeenCalledWith(process.execPath, expect.stringMatching(new RegExp(`runtime[/\\\\]${executable}$`)))
  expect(copyFile).toHaveBeenCalledWith(expect.stringMatching(/[/\\]LICENSE$/), expect.stringMatching(/[/\\]NODE-LICENSE$/))
  if (process.platform === "win32") expect(chmod).not.toHaveBeenCalled()
  else expect(chmod).toHaveBeenCalledWith(expect.stringMatching(/runtime[/\\]node$/), 0o755)
})
