import { beforeEach, describe, expect, it, vi } from "vitest"

const { invokeMock, ensureId, upsert, ensureMigrated, syncPlugins } = vi.hoisted(() => ({
  invokeMock: vi.fn(), ensureId: vi.fn(), upsert: vi.fn(), ensureMigrated: vi.fn(), syncPlugins: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("@/lib/project-identity", () => ({ ensureProjectId: ensureId, upsertProjectInfo: upsert }))
vi.mock("@/lib/novel-migration", () => ({ ensureProjectMigrated: ensureMigrated }))
vi.mock("@/lib/plugins/project-sync", () => ({ syncPluginsProject: syncPlugins }))

import {
  createProject,
  deleteFile,
  getFileSize,
  getFileMd5,
  getExecutableDir,
  getResourceDir,
  listDirectory,
  movePathIfAbsent,
  openProject,
  openProjectFolder,
  openFileLocation,
  readMarkdownBatch,
  removeEmptyDirectory,
  renameProject,
  saveProjectCover,
  subscribeProjectFileMutations,
  writeFile,
  writeFileAtomic,
  writeFileIfAbsent,
} from "./fs"

beforeEach(() => {
  vi.clearAllMocks()
  invokeMock.mockReset().mockResolvedValue(undefined)
  ensureId.mockReset().mockResolvedValue("fixture-id")
  ensureMigrated.mockReset().mockResolvedValue(undefined)
})

describe("project file mutation notifications", () => {
  it("notifies after successful writes and deletes", async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeProjectFileMutations(listener)

    await writeFile("E:/Novel/wiki/chapters/1.md", "一")
    await writeFileAtomic("E:/Novel/wiki/outlines/main.md", "二")
    await deleteFile("E:/Novel/wiki/memory/old.md")

    expect(listener.mock.calls.map(([event]) => event)).toEqual([
      { type: "write", path: "E:/Novel/wiki/chapters/1.md" },
      { type: "write", path: "E:/Novel/wiki/outlines/main.md" },
      { type: "delete", path: "E:/Novel/wiki/memory/old.md" },
    ])
    unsubscribe()
  })

  it("does not notify when the underlying operation fails", async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeProjectFileMutations(listener)
    invokeMock.mockRejectedValueOnce(new Error("磁盘错误"))

    await expect(writeFile("E:/Novel/wiki/chapters/1.md", "一")).rejects.toThrow("磁盘错误")
    expect(listener).not.toHaveBeenCalled()
    unsubscribe()
  })

  it("notifies only when an absent file is actually created", async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeProjectFileMutations(listener)
    invokeMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(writeFileIfAbsent("E:/Novel/wiki/chapters/draft.md", "一")).resolves.toBe(false)
    await expect(writeFileIfAbsent("E:/Novel/wiki/chapters/draft-2.md", "二")).resolves.toBe(true)

    expect(invokeMock).toHaveBeenNthCalledWith(1, "write_file_if_absent", {
      path: "E:/Novel/wiki/chapters/draft.md",
      contents: "一",
    })
    expect(listener).toHaveBeenCalledOnce()
    expect(listener).toHaveBeenCalledWith({
      type: "write",
      path: "E:/Novel/wiki/chapters/draft-2.md",
    })
    unsubscribe()
  })

  it("移动和移除成功时才通知订阅者，异常订阅者不阻断其余订阅者", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const listener = vi.fn()
    const broken = subscribeProjectFileMutations(() => { throw new Error("订阅测试异常") })
    const unsubscribe = subscribeProjectFileMutations(listener)
    try {
      invokeMock.mockRejectedValueOnce(new Error("已有目标"))
        .mockResolvedValueOnce(undefined).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      const oldPath = "/book/wiki/old.md"
      const newPath = "/book/wiki/new.md"
      const dir = "/book/wiki/empty"
      await expect(movePathIfAbsent(oldPath, newPath)).rejects.toThrow("已有目标")
      expect(listener).not.toHaveBeenCalled()
      await movePathIfAbsent(oldPath, newPath)
      await expect(removeEmptyDirectory(dir)).resolves.toBe(false)
      await expect(removeEmptyDirectory(dir)).resolves.toBe(true)
      expect(listener.mock.calls.map(([event]) => event)).toEqual([
        { type: "delete", path: oldPath }, { type: "write", path: newPath }, { type: "delete", path: dir },
      ])
      expect(log).toHaveBeenCalledTimes(3)
      unsubscribe()
      await writeFile(newPath, "更新")
      expect(listener).toHaveBeenCalledTimes(3)
    } finally {
      broken()
      unsubscribe()
      log.mockRestore()
    }
  })
})

it("新建与重命名按原生命令返回的容器目录登记，插件只在新建完成后同步", async () => {
  invokeMock.mockResolvedValueOnce({ name: "新书", path: "/library/新书" })
    .mockResolvedValueOnce({ name: "改名", path: "/library/改名" })
  await expect(createProject("新书", "/library")).resolves.toEqual({ id: "fixture-id", name: "新书", path: "/library/新书" })
  await expect(renameProject("/library/新书", "改名")).resolves.toEqual({ id: "fixture-id", name: "改名", path: "/library/改名" })
  expect(invokeMock.mock.calls).toEqual([
    ["create_project", { name: "新书", path: "/library" }],
    ["rename_project", { name: "改名", path: "/library/新书" }],
  ])
  expect(ensureId.mock.calls).toEqual([["/library/新书"], ["/library/改名"]])
  expect(upsert.mock.calls).toEqual([["fixture-id", "/library/新书", "新书"], ["fixture-id", "/library/改名", "改名"]])
  expect(syncPlugins).toHaveBeenCalledExactlyOnceWith("/library/新书")
  expect(syncPlugins.mock.invocationCallOrder[0]).toBeGreaterThan(upsert.mock.invocationCallOrder[0])
})

it("打开旧项目先迁移；迁移失败时原生命令和项目登记均不执行", async () => {
  ensureMigrated.mockRejectedValueOnce(new Error("待修复旧数据"))
  await expect(openProject("/library/旧书")).rejects.toThrow("待修复旧数据")
  expect(invokeMock).not.toHaveBeenCalled()
  expect(upsert).not.toHaveBeenCalled()

  invokeMock.mockResolvedValueOnce({ name: "旧书", path: "/library/旧书" })
  await expect(openProject("/library/旧书")).resolves.toEqual({ id: "fixture-id", name: "旧书", path: "/library/旧书" })
  expect(invokeMock).toHaveBeenCalledExactlyOnceWith("open_project", { path: "/library/旧书" })
  expect(invokeMock.mock.invocationCallOrder[0]).toBeGreaterThan(ensureMigrated.mock.invocationCallOrder[1])
  expect(upsert).toHaveBeenCalledExactlyOnceWith("fixture-id", "/library/旧书", "旧书")
})

it("并发目录查询共用一次原生命令，读取到的嵌套目录各自独立", async () => {
  invokeMock.mockResolvedValue([{ name: "章节", path: "/book/章节", is_dir: true, children: [{ name: "第一章", path: "/book/章节/一.md", is_dir: false }] }])
  const [first, second] = await Promise.all([
    listDirectory("/book", { includeHidden: true, maxDepth: 2 }),
    listDirectory("/book", { includeHidden: true, maxDepth: 2 }),
  ])
  expect(invokeMock).toHaveBeenCalledExactlyOnceWith("list_directory", { path: "/book", includeHidden: true, maxDepth: 2 })
  first[0].children![0].name = "临时展示名"
  expect(second[0].children![0].name).toBe("第一章")
  await listDirectory("/book", false)
  expect(invokeMock).toHaveBeenLastCalledWith("list_directory", { path: "/book", includeHidden: false, maxDepth: undefined })
})

it("按批返回文件内容与缺失位置，封面和文件信息保留各自原生请求", async () => {
  invokeMock.mockResolvedValueOnce(["正文", null]).mockResolvedValueOnce(24)
    .mockResolvedValueOnce("fixture-digest").mockResolvedValueOnce("/library/book/cover.png")
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce("/app/bin").mockResolvedValueOnce("/app/resources")
  const path = "/library/book/正文.md"
  const missing = "/library/book/缺失.md"
  await expect(readMarkdownBatch([path, missing])).resolves.toEqual(["正文", null])
  await expect(getFileSize(path)).resolves.toBe(24)
  await expect(getFileMd5(path)).resolves.toBe("fixture-digest")
  await expect(saveProjectCover("/library/book", "/fixture/cover.png")).resolves.toBe("/library/book/cover.png")
  await openFileLocation(path)
  await openProjectFolder("/library/book")
  await expect(getExecutableDir()).resolves.toBe("/app/bin")
  await expect(getResourceDir()).resolves.toBe("/app/resources")
  expect(invokeMock.mock.calls).toEqual([
    ["read_markdown_batch", { paths: [path, missing] }], ["get_file_size", { path }], ["get_file_md5", { path }],
    ["save_project_cover", { path: "/library/book", source: "/fixture/cover.png" }],
    ["open_file_location", { path }], ["open_project_folder", { path: "/library/book" }],
    ["get_executable_dir"], ["get_resource_dir"],
  ])
})
