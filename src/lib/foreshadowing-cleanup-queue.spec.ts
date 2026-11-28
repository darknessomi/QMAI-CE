import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { useWikiStore } from "@/stores/wiki-store"
import { cleanupLegacyForeshadowingSources } from "./novel/memory-cleanup-runner"
import { getProjectPathById } from "./project-identity"
import { loadForeshadowingCleanupScanCache, saveForeshadowingCleanupScanCache } from "./foreshadowing-cleanup-cache"
import {
  cancelForeshadowingCleanupTask, enqueueForeshadowingCleanup, getForeshadowingCleanupLogs,
  getForeshadowingCleanupProgress, getForeshadowingCleanupQueue, onForeshadowingCleanupComplete,
  pauseForeshadowingCleanupQueue, restoreForeshadowingCleanupQueue, retryForeshadowingCleanupTask,
  type ForeshadowingCleanupTask,
} from "./foreshadowing-cleanup-queue"
import type { CleanupIssue } from "./foreshadowing-cleanup"

vi.mock("@/commands/fs", () => realFs)
vi.mock("./novel/memory-cleanup-runner", () => ({ cleanupLegacyForeshadowingSources: vi.fn() }))
vi.mock("./project-identity", () => ({ getProjectPathById: vi.fn() }))

const cleanup = vi.mocked(cleanupLegacyForeshadowingSources)
const registry = vi.mocked(getProjectPathById)
const issue: CleanupIssue = { kind: "noise", ids: ["harbor"], reason: "重复的环境说明", confidence: "high" }
const otherIssue: CleanupIssue = { kind: "noise", ids: ["letter"], reason: "例行状态变更", confidence: "medium" }
let project: Awaited<ReturnType<typeof createTempProject>>
let queuePath: string

async function savedQueue(): Promise<ForeshadowingCleanupTask[]> {
  return JSON.parse(await readFileRaw(queuePath)) as ForeshadowingCleanupTask[]
}

beforeEach(async () => {
  project = await createTempProject("foreshadowing-queue")
  queuePath = `${project.path}/.qmai/foreshadowing-cleanup-queue.json`
  registry.mockReset().mockResolvedValue(project.path)
  cleanup.mockReset().mockResolvedValue(1)
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "book-a", name: "渡口", path: project.path } })
  await saveForeshadowingCleanupScanCache(project.path, {
    version: 1, projectId: "book-a", scannedAt: 100, scannedItemCount: 9, currentChapter: 4,
    issues: [issue, otherIssue].map(item => ({ issue: item, canonicalId: item.ids[0], skipped: false })),
  })
})

afterEach(async () => {
  await pauseForeshadowingCleanupQueue()
  await project.cleanup()
})

it("旧索引项目的删除任务先等待手动确认，确认后清理缓存并通知订阅者", async () => {
  const stored = { id: "legacy", issue, status: "processing", addedAt: 10, error: null, retryCount: 0 }
  await writeFileRaw(queuePath, JSON.stringify([stored, { ...stored, id: "foreign", projectId: "book-b" }]))
  await realFs.createDirectory(`${project.path}/.qmai/lancedb`)
  await restoreForeshadowingCleanupQueue("book-a", project.path)
  expect(await savedQueue()).toEqual([expect.objectContaining({ id: "legacy", status: "awaiting_resume", legacyRecovery: true, projectId: "book-a" })])
  expect(cleanup).not.toHaveBeenCalled()

  cleanup.mockImplementationOnce(async (_root, _ids, log) => {
    log?.("已处理旧伏笔来源")
    return 1
  })
  const completed = vi.fn()
  const stop = onForeshadowingCleanupComplete(completed)
  try {
    await retryForeshadowingCleanupTask("legacy")
    await expect.poll(() => completed.mock.calls.length).toBe(1)
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(project.path, issue.ids, expect.any(Function))
    expect(await savedQueue()).toEqual([])
    expect(getForeshadowingCleanupProgress()).toBeNull()
    expect(getForeshadowingCleanupLogs().at(-1)).toContain("已处理旧伏笔来源")
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ id: "legacy", autoResume: true }))
    expect((await loadForeshadowingCleanupScanCache(project.path))?.issues).toEqual([
      expect.objectContaining({ issue: expect.objectContaining({ ids: otherIssue.ids }) }),
    ])
  } finally {
    stop()
  }
})

it("失败三次后持久化原因，重复提交复用任务，手动重试可完成", async () => {
  cleanup.mockRejectedValue(new Error("临时写入错误"))
  const id = await enqueueForeshadowingCleanup("book-a", issue, { modelId: " openai/fixture " })
  await expect.poll(() => savedQueue()).toEqual([
    expect.objectContaining({ id, status: "failed", error: "临时写入错误", retryCount: 3, modelId: "openai/fixture" }),
  ])
  expect(cleanup).toHaveBeenCalledTimes(3)
  await expect(enqueueForeshadowingCleanup("book-a", issue)).resolves.toBe(id)
  expect(getForeshadowingCleanupLogs().at(-1)).toContain("失败：临时写入错误")

  cleanup.mockResolvedValueOnce(1)
  const version = useWikiStore.getState().dataVersion
  await retryForeshadowingCleanupTask(id)
  await expect.poll(() => useWikiStore.getState().dataVersion).toBe(version + 1)
  expect(await savedQueue()).toEqual([])
  expect(cleanup).toHaveBeenCalledTimes(4)
})

it("运行中的任务取消后让下一项继续，旧任务返回错误也不会改写当前队列", async () => {
  const started = createDeferred()
  const release = createDeferred()
  cleanup.mockImplementationOnce(async () => {
    started.resolve()
    await release.promise
    throw new Error("已取消的任务退出")
  })
  const first = await enqueueForeshadowingCleanup("book-a", issue)
  await started.promise
  try {
    expect(getForeshadowingCleanupProgress()).toEqual({ taskId: first, stage: "applying" })
    const second = await enqueueForeshadowingCleanup("book-a", otherIssue)
    expect(getForeshadowingCleanupQueue().map(({ id, status }) => [id, status])).toEqual([[first, "processing"], [second, "pending"]])
    await cancelForeshadowingCleanupTask(first)
    release.resolve()

    await expect.poll(() => savedQueue()).toEqual([])
    expect(cleanup.mock.calls.map(([, ids]) => ids)).toEqual([issue.ids, otherIssue.ids])
    expect((await loadForeshadowingCleanupScanCache(project.path))?.issues).toEqual([
      expect.objectContaining({ issue: expect.objectContaining({ ids: issue.ids }) }),
    ])
  } finally {
    release.resolve()
  }
})

it("失效候选会从缓存移除，未登记项目保留失败任务供作者检查", async () => {
  cleanup.mockRejectedValueOnce(new Error("候选已不存在"))
  await enqueueForeshadowingCleanup("book-a", issue)
  await expect.poll(() => getForeshadowingCleanupLogs().at(-1)).toContain("候选伏笔已不存在，已从列表移除")
  expect(await savedQueue()).toEqual([])
  expect((await loadForeshadowingCleanupScanCache(project.path))?.issues).toHaveLength(1)

  registry.mockResolvedValueOnce(null)
  const id = await enqueueForeshadowingCleanup("book-a", otherIssue)
  await expect.poll(() => savedQueue()).toEqual([
    expect.objectContaining({ id, status: "failed", error: expect.stringContaining("未在注册表中找到") }),
  ])
  expect(cleanup).toHaveBeenCalledOnce()
  await expect(enqueueForeshadowingCleanup("book-b", issue)).rejects.toThrow("not the active project")
})
