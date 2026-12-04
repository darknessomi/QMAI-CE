import { beforeEach, expect, it, vi } from "vitest"
import { flushMicrotasks } from "@/test-helpers/deferred"
import { useWikiStore } from "@/stores/wiki-store"
import {
  ensureForeshadowingCleanupQueueActive, getForeshadowingCleanupQueue, pauseForeshadowingCleanupQueue,
  retryForeshadowingCleanupTask,
} from "./foreshadowing-cleanup-queue"

const { disk, apply, indexed } = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  apply: vi.fn(),
  indexed: { value: true },
}))
vi.mock("@/commands/fs", () => ({
  readFile: async (path: string) => {
    if (!disk.has(path)) throw Error("ENOENT")
    return disk.get(path)
  },
  writeFileAtomic: async (path: string, content: string) => { disk.set(path, content) },
  writeFile: async (path: string, content: string) => { disk.set(path, content) },
  fileExists: async (path: string) => path.endsWith("/lancedb") ? indexed.value : disk.has(path),
}))
vi.mock("@/lib/project-identity", () => ({ getProjectPathById: async (id: string) => "/" + id }))
vi.mock("@/lib/has-usable-llm", () => ({ hasUsableLlm: () => true }))
vi.mock("@/lib/novel/model-resolver", () => ({ resolveDefaultModel: () => ({}), resolveModelConfig: () => ({}) }))
vi.mock("@/lib/foreshadowing-cleanup-cache", () => ({ removeIssueFromForeshadowingScanCache: async () => {} }))
vi.mock("@/lib/foreshadowing-cleanup-runner", () => ({
  resolveCurrentChapter: () => 5,
  executeCleanupTask: (...args: unknown[]) => apply(...args),
}))

const cleanup = { id: "old-cleanup", projectId: "A", status: "pending", issue: { ids: ["p1"], kind: "noise", reason: "噪声", confidence: "high" }, retryCount: 0, addedAt: 1, error: null }
const cleanupPath = "/A/.qmai/foreshadowing-cleanup-queue.json"

function openProject(id: string) {
  useWikiStore.getState().setProject({ id, path: "/" + id, name: id })
  return ensureForeshadowingCleanupQueueActive(id, "/" + id)
}
function closeProject() {
  return pauseForeshadowingCleanupQueue()
}

beforeEach(async () => {
  await closeProject()
  disk.clear()
  apply.mockReset()
  indexed.value = true
})

it("旧伏笔清理任务等待作者恢复", async () => {
  disk.set(cleanupPath, JSON.stringify([cleanup]))
  await openProject("A")
  await flushMicrotasks(20)
  expect(apply).not.toHaveBeenCalled()
  expect(getForeshadowingCleanupQueue()[0].status).toBe("awaiting_resume")
  await closeProject()
  await openProject("A")
  await retryForeshadowingCleanupTask(cleanup.id)
  await flushMicrotasks(30)
  expect(apply).toHaveBeenCalledTimes(1)
})

it("只暂停带旧索引的历史删除任务，其余本地清理照常恢复", async () => {
  indexed.value = false
  disk.set(cleanupPath, JSON.stringify([cleanup]))
  await openProject("A")
  await flushMicrotasks(25)
  expect(apply).toHaveBeenCalledTimes(1)
})

it("hydrates newly created interrupted tasks after switching away and back, keeping legacy neighbors held", async () => {
  disk.set(cleanupPath, JSON.stringify([cleanup, { ...cleanup, id: "new-cleanup", autoResume: true, status: "processing" }]))
  await openProject("A")
  await flushMicrotasks(25)
  expect(apply).toHaveBeenCalledTimes(1)
  await closeProject()
  await openProject("B")
  expect(getForeshadowingCleanupQueue()).toHaveLength(0)
  await closeProject()
  await openProject("A")
  await flushMicrotasks(30)
  expect(apply).toHaveBeenCalledTimes(1)
  expect(getForeshadowingCleanupQueue().map(task => [task.id, task.status])).toEqual([[cleanup.id, "awaiting_resume"]])
})
