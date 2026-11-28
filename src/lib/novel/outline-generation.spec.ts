import { beforeEach, describe, expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"

const mocks = vi.hoisted(() => ({
  buildContextPackMock: vi.fn(),
  ingestOutlineMock: vi.fn(),
  syncSnapshotToMemoryMock: vi.fn(),
  finalizeProjectMemoryRebuildMock: vi.fn(),
  refreshProjectStateMock: vi.fn(),
  hasUsableLlmMock: vi.fn(() => true),
  listDirectoryMock: vi.fn(),
  readFileMock: vi.fn(async (_path: string) => ""),
  outlineSnapshotExistsMock: vi.fn(),
  outlineStore: {
    tasks: [] as Array<{ id: string; projectPath: string; kind?: string; outlinePath: string | null; status: string; message: string; error: string | null; updatedAt: number }>,
    createTask: vi.fn((input: { projectPath: string; outlinePath?: string | null; kind?: string }) => {
      const id = `outline-task-${mocks.outlineStore.tasks.length + 1}`
      mocks.outlineStore.tasks.unshift({
        id,
        projectPath: input.projectPath,
        kind: input.kind,
        outlinePath: input.outlinePath ?? null,
        status: "ingesting",
        message: "",
        error: null,
        updatedAt: Date.now(),
      })
      return id
    }),
    updateTask: vi.fn((taskId: string, patch: Record<string, unknown>) => {
      const task = mocks.outlineStore.tasks.find((item) => item.id === taskId)
      if (task) Object.assign(task, patch)
    }),
  },
  importProgressStore: {
    tasks: [] as Array<{ id: string; projectPath?: string; kind?: string; status?: string; abortController?: AbortController }>,
    startTask: vi.fn((input: { projectPath?: string; kind?: string; abortController?: AbortController }) => {
      const id = `import-progress-${mocks.importProgressStore.tasks.length + 1}`
      mocks.importProgressStore.tasks.unshift({ id, ...input, status: "running" })
      return id
    }),
    updateTask: vi.fn(),
    finishTask: vi.fn(),
  },
}))

vi.mock("./context-engine", async () => {
  const actual = await vi.importActual<typeof import("./context-engine")>("./context-engine")
  return {
    ...actual,
    buildContextPack: mocks.buildContextPackMock,
  }
})

vi.mock("./chapter-ingest", () => ({
  ingestOutline: mocks.ingestOutlineMock,
  syncSnapshotToMemory: mocks.syncSnapshotToMemoryMock,
  finalizeProjectMemoryRebuild: mocks.finalizeProjectMemoryRebuildMock,
}))

vi.mock("@/lib/project-refresh", () => ({
  refreshProjectState: mocks.refreshProjectStateMock,
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: mocks.hasUsableLlmMock,
}))

vi.mock("@/commands/fs", async () => {
  const actual = await vi.importActual<typeof import("@/commands/fs")>("@/commands/fs")
  return {
    ...actual,
    listDirectory: mocks.listDirectoryMock,
    /*
     * 一键提取要先读一眼"这份大纲是不是被选中（AI 不读取）"。
     * 默认返回空串 = 没有标记，既有用例的行为完全不变。
     */
    readFile: mocks.readFileMock,
  }
})

vi.mock("./outline-ingest-utils", async () => {
  const actual = await vi.importActual<typeof import("./outline-ingest-utils")>("./outline-ingest-utils")
  return {
    ...actual,
    outlineSnapshotExists: mocks.outlineSnapshotExistsMock,
  }
})

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => ({
      llmConfig: { provider: "custom", model: "test" },
      novelConfig: { extractModel: "test-model" },
      providerConfigs: {},
    }),
  },
}))

vi.mock("@/stores/outline-generation-store", () => ({
  useOutlineGenerationStore: {
    getState: () => mocks.outlineStore,
  },
}))

vi.mock("@/stores/import-progress-store", () => ({
  useImportProgressStore: {
    getState: () => mocks.importProgressStore,
  },
}))

import {
  assertOutlineIngestLlmReady,
  formatBulkOutlineIngestResult,
  OutlineIngestNotReadyError,
  reconcileStaleOutlineIngestTasks,
  runBulkOutlineIngest,
  runOutlineIngestPaths,
  startOutlineIngestTask,
} from "./outline-generation"

describe("bulk outline ingest", () => {
  beforeEach(() => {
    mocks.buildContextPackMock.mockReset()
    mocks.ingestOutlineMock.mockReset()
    mocks.syncSnapshotToMemoryMock.mockReset()
    mocks.finalizeProjectMemoryRebuildMock.mockReset()
    mocks.refreshProjectStateMock.mockReset()
    mocks.hasUsableLlmMock.mockReset()
    mocks.hasUsableLlmMock.mockReturnValue(true)
    mocks.listDirectoryMock.mockReset()
    mocks.readFileMock.mockReset()
    mocks.readFileMock.mockResolvedValue("")
    mocks.outlineSnapshotExistsMock.mockReset()
    mocks.outlineStore.tasks = []
    mocks.importProgressStore.tasks = []
    mocks.importProgressStore.startTask.mockClear()
    mocks.importProgressStore.updateTask.mockClear()
    mocks.importProgressStore.finishTask.mockClear()
    mocks.syncSnapshotToMemoryMock.mockResolvedValue({
      writtenEntityPaths: [],
      memoryPagePaths: [],
      memorySyncedAt: "2026-01-01T00:00:00.000Z",
    })
    mocks.finalizeProjectMemoryRebuildMock.mockResolvedValue(undefined)
    mocks.refreshProjectStateMock.mockResolvedValue(undefined)
  })

  it("throws when extract model is unavailable", () => {
    mocks.hasUsableLlmMock.mockReturnValue(false)
    expect(() => assertOutlineIngestLlmReady()).toThrow(OutlineIngestNotReadyError)
  })

  it("defers memory rebuild until all outlines sync", async () => {
    mocks.ingestOutlineMock
      .mockResolvedValueOnce({
        snapshot: { chapterId: "outline-a", chapterNumber: -1 },
        truncated: false,
        originalLength: 100,
        bodyLength: 100,
        bodyBudget: 1000,
        failureReason: null,
      })
      .mockResolvedValueOnce({
        snapshot: { chapterId: "outline-b", chapterNumber: -2 },
        truncated: false,
        originalLength: 100,
        bodyLength: 100,
        bodyBudget: 1000,
        failureReason: null,
      })

    const result = await runOutlineIngestPaths("E:/Novel", [
      "E:/Novel/wiki/outlines/a.md",
      "E:/Novel/wiki/outlines/b.md",
    ])

    expect(result).toMatchObject({ total: 2, succeeded: 2, failed: 0 })
    expect(mocks.syncSnapshotToMemoryMock).toHaveBeenCalledTimes(2)
    expect(mocks.syncSnapshotToMemoryMock.mock.calls[0]?.[2]).toEqual({
      deferDerivedRebuild: true,
    })
    expect(mocks.finalizeProjectMemoryRebuildMock).not.toHaveBeenCalled()
    expect(mocks.refreshProjectStateMock).toHaveBeenCalledTimes(1)
  })

  it("collects per-file failures", async () => {
    mocks.ingestOutlineMock
      .mockResolvedValueOnce({
        snapshot: { chapterId: "outline-a", chapterNumber: -1 },
        truncated: false,
        originalLength: 100,
        bodyLength: 100,
        bodyBudget: 1000,
        failureReason: null,
      })
      .mockRejectedValueOnce(new Error("JSON 解析失败"))

    const result = await runOutlineIngestPaths("E:/Novel", [
      "E:/Novel/wiki/outlines/a.md",
      "E:/Novel/wiki/outlines/b.md",
    ])

    expect(result.succeeded).toBe(1)
    expect(result.failed).toBe(1)
    expect(result.failures).toHaveLength(1)
    expect(result.failures[0]?.name).toBe("b")
    expect(result.failures[0]?.reason).toContain("JSON 解析失败")
  })

  it("formats failure details for the banner", () => {
    const message = formatBulkOutlineIngestResult({
      total: 2,
      succeeded: 1,
      failed: 1,
      failures: [{ name: "b", path: "E:/Novel/wiki/outlines/b.md", reason: "JSON 解析失败" }],
    })

    expect(message).toContain("失败")
    expect(message).toContain("b")
    expect(message).toContain("JSON 解析失败")
  })

  it("formats already-extracted empty result", () => {
    const message = formatBulkOutlineIngestResult({
      total: 0,
      succeeded: 0,
      failed: 0,
      failures: [],
      emptyReason: "already_extracted",
    })

    expect(message).toContain("已提取")
  })

  it("pending mode skips outlines that already have snapshots", async () => {
    mocks.listDirectoryMock.mockResolvedValueOnce([
      { path: "E:/Novel/wiki/outlines/a.md", name: "a.md", is_dir: false },
      { path: "E:/Novel/wiki/outlines/b.md", name: "b.md", is_dir: false },
    ])
    mocks.outlineSnapshotExistsMock
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
    mocks.ingestOutlineMock.mockResolvedValueOnce({
      snapshot: { chapterId: "outline-b", chapterNumber: -2 },
      truncated: false,
      originalLength: 100,
      bodyLength: 100,
      bodyBudget: 1000,
      failureReason: null,
    })

    const result = await runBulkOutlineIngest("E:/Novel", { mode: "pending" })

    expect(result).toMatchObject({ total: 1, succeeded: 1, failed: 0 })
    expect(mocks.ingestOutlineMock).toHaveBeenCalledTimes(1)
    expect(mocks.ingestOutlineMock.mock.calls[0]?.[1]).toContain("b.md")
  })

  it("pending mode returns already_extracted when nothing is left", async () => {
    mocks.listDirectoryMock.mockResolvedValueOnce([
      { path: "E:/Novel/wiki/outlines/a.md", name: "a.md", is_dir: false },
    ])
    mocks.outlineSnapshotExistsMock.mockResolvedValueOnce(true)

    const result = await runBulkOutlineIngest("E:/Novel", { mode: "pending" })

    expect(result).toEqual({
      total: 0,
      succeeded: 0,
      failed: 0,
      failures: [],
      emptyReason: "already_extracted",
    })
    expect(mocks.ingestOutlineMock).not.toHaveBeenCalled()
  })

  /*
   * 「选中（AI 不读取）」：一键提取也必须跳过。
   *
   * 只禁用单篇按钮是不够的 —— 大纲面板与大纲工作台都有「一键提取」，
   * 那条路直接列目录调 ingest，不经过任何按钮状态。
   */
  it("跳过被选中的大纲且不计失败，其余照常提取", async () => {
    mocks.listDirectoryMock.mockResolvedValueOnce([
      { path: "E:/Novel/wiki/outlines/a.md", name: "a.md", is_dir: false },
      { path: "E:/Novel/wiki/outlines/b.md", name: "b.md", is_dir: false },
    ])
    mocks.readFileMock.mockImplementation(async (path: string) => (
      String(path).endsWith("a.md")
        ? "---\ntype: outline\nai_exclude: true\n---\n\n# a\n不参与 AI"
        : "---\ntype: outline\n---\n\n# b\n正常大纲"
    ))
    mocks.ingestOutlineMock.mockResolvedValueOnce({
      snapshot: { chapterId: "outline-b", chapterNumber: -2 },
      truncated: false,
      originalLength: 10,
      bodyLength: 10,
      bodyBudget: 100,
      failureReason: null,
    })

    const result = await runBulkOutlineIngest("E:/Novel", { mode: "all" })

    expect(result).toMatchObject({ total: 1, succeeded: 1, failed: 0 })
    expect(mocks.ingestOutlineMock).toHaveBeenCalledTimes(1)
    expect(mocks.ingestOutlineMock.mock.calls[0]?.[1]).toContain("b.md")
    expect(mocks.ingestOutlineMock.mock.calls[0]?.[1]).not.toContain("a.md")
  })

  it("取消批量提取时不启动其他文件，不同步已返回的快照", async () => {
    const started = createDeferred()
    const finish = createDeferred()
    const snapshot = { chapterId: "outline-a", chapterNumber: -1 }
    mocks.ingestOutlineMock.mockImplementation(async () => {
      if (mocks.ingestOutlineMock.mock.calls.length === 2) started.resolve()
      await finish.promise
      return { snapshot, truncated: false, failureReason: null }
    })
    const paths = ["a", "b", "c"].map(name => `E:/Novel/wiki/outlines/${name}.md`)
    const onProgressTaskStarted = vi.fn()
    const job = runOutlineIngestPaths("E:/Novel", paths, { onProgressTaskStarted })
    await started.promise
    const progress = mocks.importProgressStore.tasks[0]
    progress.abortController!.abort()
    finish.resolve()

    expect(await job).toEqual({ total: 3, succeeded: 0, failed: 0, cancelled: true, failures: [] })
    expect(formatBulkOutlineIngestResult(await job)).toContain("取消")
    expect(onProgressTaskStarted).toHaveBeenCalledExactlyOnceWith(progress.id)
    expect(mocks.ingestOutlineMock).toHaveBeenCalledTimes(2)
    expect(mocks.syncSnapshotToMemoryMock).not.toHaveBeenCalled()
    expect(mocks.refreshProjectStateMock).not.toHaveBeenCalled()
    expect(mocks.outlineStore.tasks.every(task => task.status === "error" && task.error?.includes("取消"))).toBe(true)
    expect(mocks.importProgressStore.finishTask).toHaveBeenCalledExactlyOnceWith(progress.id, "cancelled", expect.objectContaining({ completed: 0 }))
  })

  it("分段快照同步失败保留对应文件和原因，其余截断提示随成功结果保留", async () => {
    const a = "E:/Novel/wiki/outlines/a.md"
    const b = "E:/Novel/wiki/outlines/b.md"
    const checkpoint = "E:/Novel/.qmai/progress/a.json"
    const aSnapshot = { chapterId: "outline-a", chapterNumber: -1 }
    mocks.ingestOutlineMock.mockResolvedValueOnce({ snapshot: aSnapshot, checkpointPath: checkpoint, truncated: false })
      .mockResolvedValueOnce({ snapshot: { chapterId: "outline-b", chapterNumber: -2 }, truncated: true, bodyLength: 120, originalLength: 500, bodyBudget: 180 })
    mocks.syncSnapshotToMemoryMock.mockRejectedValueOnce("快照文件无法写入")
    const result = await runOutlineIngestPaths("E:/Novel", [a, b])
    expect(result).toMatchObject({ total: 2, succeeded: 1, failed: 1, failures: [{ path: a, reason: "快照文件无法写入" }] })
    expect(mocks.syncSnapshotToMemoryMock).toHaveBeenNthCalledWith(1, "E:/Novel", aSnapshot, {
      deferDerivedRebuild: true, outlineExtraction: { filePath: a, checkpointPath: checkpoint },
    })
    expect(mocks.outlineStore.tasks.find(task => task.outlinePath === b)).toMatchObject({ status: "done", message: expect.stringContaining("120") })
    expect(mocks.refreshProjectStateMock).toHaveBeenCalledExactlyOnceWith("E:/Novel")
  })

  it.each([
    { status: "done", response: { snapshot: { chapterNumber: -1 }, truncated: true, bodyLength: 30, originalLength: 90, bodyBudget: 50 } },
    { status: "error", response: { snapshot: null, failureReason: "no_llm" } },
    { status: "error", response: { snapshot: null, failureReason: "parse_failed" } },
  ])("单文件任务将结果同步到进度面板（$status）", async ({ response, status }) => {
    mocks.ingestOutlineMock.mockResolvedValueOnce(response)
    const path = "E:/Novel/wiki/outlines/主要大纲.md"
    const id = startOutlineIngestTask("E:/Novel", path)
    await expect.poll(() => mocks.outlineStore.tasks.find(task => task.id === id)?.status).toBe(status)
    expect(mocks.importProgressStore.startTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectPath: "E:/Novel", total: 1, kind: "outline" }))
    expect(mocks.importProgressStore.finishTask).toHaveBeenCalledExactlyOnceWith(
      "import-progress-1", status, expect.objectContaining({ completed: response.snapshot ? 1 : 0, total: 1 }),
    )
    expect(mocks.refreshProjectStateMock).toHaveBeenCalledTimes(response.snapshot ? 1 : 0)
  })

  it("重启清理只关闭当前项目的孤立摄取任务，实际运行时保留任务", () => {
    const local = mocks.outlineStore.createTask({ projectPath: "E:/Novel", kind: "ingest", outlinePath: "E:/Novel/卷纲.md" })
    const other = mocks.outlineStore.createTask({ projectPath: "E:/Other", kind: "ingest", outlinePath: "E:/Other/卷纲.md" })
    mocks.importProgressStore.startTask({ projectPath: "E:/Novel", kind: "outline" })
    reconcileStaleOutlineIngestTasks("E:/Novel")
    expect(mocks.outlineStore.tasks.find(task => task.id === local)?.status).toBe("ingesting")

    mocks.importProgressStore.tasks = []
    reconcileStaleOutlineIngestTasks("E:/Novel")
    expect(mocks.outlineStore.tasks.find(task => task.id === local)).toMatchObject({ status: "error", error: expect.stringContaining("取消") })
    expect(mocks.outlineStore.tasks.find(task => task.id === other)?.status).toBe("ingesting")
  })
})
