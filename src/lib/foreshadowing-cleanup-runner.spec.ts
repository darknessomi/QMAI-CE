import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { streamChat } from "@/lib/llm-client"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { addForeshadowingKeep } from "./foreshadowing-cleanup-cache"
import {
  deleteInvalidSnapshots, executeBulkNoiseAndStaleCleanup, listInvalidSnapshots,
  rebuildForeshadowingFromSnapshots, runForeshadowingCleanupScan,
} from "./foreshadowing-cleanup-runner"
import { cleanupLegacyForeshadowingSources } from "./novel/memory-cleanup-runner"
import type { Foreshadowing } from "./novel/foreshadowing-tracker"

vi.mock("@/commands/fs", () => realFs)
vi.mock("@/lib/llm-client", async (original) => ({
  ...await original<typeof import("@/lib/llm-client")>(),
  streamChat: vi.fn(),
}))
vi.mock("./novel/memory-cleanup-runner", () => ({ cleanupLegacyForeshadowingSources: vi.fn() }))

const config = { ...useWikiStore.getInitialState().llmConfig, provider: "openai" as const, model: "fixture" }
const chat = vi.mocked(streamChat)
let project: Awaited<ReturnType<typeof createTempProject>>

beforeEach(async () => {
  project = await createTempProject("foreshadowing-runner")
  chat.mockReset()
  vi.mocked(cleanupLegacyForeshadowingSources).mockReset().mockResolvedValue(1)
})
afterEach(async () => project.cleanup())

async function seedTracker(ids: string[]) {
  const items = ids.map((id): Foreshadowing => ({
    id, name: `渡口 ${id}`, description: "", status: "planted", plantedChapter: 16,
    advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "",
  }))
  const content = JSON.stringify({ items, lastUpdated: "2026-01-01" })
  await writeFileRaw(`${project.path}/.qmai/novel/foreshadowing-tracker.json`, content)
  return content
}

it("没有伏笔时返回空结果与完整进度，跳过模型", async () => {
  const progress = vi.fn()
  const log = vi.fn()
  const result = await runForeshadowingCleanupScan(project.path, config, { onProgress: progress, onLog: log })
  expect(result).toMatchObject({ scannedItemCount: 0, currentChapter: 1, issues: [], overview: { total: 0 } })
  expect(progress.mock.calls.map(([event]) => event.percent)).toEqual([2, 8, 100])
  expect(log).toHaveBeenCalledWith("无伏笔数据，跳过检测")
  expect(chat).not.toHaveBeenCalled()
})

it("从快照确定当前章，扫描多批候选并保留白名单", async () => {
  await seedTracker(Array.from({ length: 81 }, (_, i) => `line-${i}`))
  await addForeshadowingKeep(project.path, ["line-2"])
  await writeFileRaw(`${project.path}/.qmai/novel/snapshots/019.snapshot.json`, "{}")
  await writeFileRaw(`${project.path}/.qmai/novel/snapshots/outline-020.snapshot.json`, "{}")
  const response = JSON.stringify({ issues: [
    { kind: "duplicate", ids: ["line-0", "line-1"], canonicalId: "line-1", reason: "同一渡口", confidence: "high" },
    { kind: "noise", ids: ["line-2"], reason: "白名单" },
    { kind: "noise", ids: ["old-item"], reason: "已移除" },
  ] })
  const controller = new AbortController()
  chat.mockImplementationOnce(async (_config, _messages, handlers) => {
    handlers.onToken(response.slice(0, 20))
    handlers.onToken(response.slice(20))
    handlers.onDone()
  }).mockImplementationOnce(async (_config, _messages, handlers) => {
    handlers.onToken('{"issues":[]}')
    handlers.onDone()
  })
  const progress = vi.fn()
  const log = vi.fn()
  const result = await runForeshadowingCleanupScan(project.path, config, { signal: controller.signal, onProgress: progress, onLog: log })
  expect(result).toMatchObject({ scannedItemCount: 81, currentChapter: 19, overview: { active: 81 } })
  expect(result.issues).toEqual([{ kind: "duplicate", ids: ["line-0", "line-1"], canonicalId: "line-1", reason: "同一渡口", confidence: "high" }])
  expect(chat.mock.calls.map(([, messages]) => messages[1].content)).toEqual([
    expect.stringContaining("line-0"), expect.stringContaining("line-80"),
  ])
  expect(chat.mock.calls.every(([, , , signal]) => signal === controller.signal)).toBe(true)
  expect(progress.mock.calls.filter(([event]) => event.batch).map(([event]) => event.batch.batchSize)).toEqual([80, 80, 1, 1])
  expect(progress).toHaveBeenLastCalledWith({ stage: "detecting", percent: 100 })
  expect(log).toHaveBeenCalledWith("已加载 1 组「保留」白名单")
})

it("模型回调报错或拒绝时保留原因，取消后不发起检测", async () => {
  await seedTracker(["harbor"])
  chat.mockImplementationOnce(async (_config, _messages, handlers) => handlers.onError(new Error("模型繁忙")))
  await expect(runForeshadowingCleanupScan(project.path, config)).rejects.toThrow("模型繁忙")
  chat.mockRejectedValueOnce("连接中断")
  await expect(runForeshadowingCleanupScan(project.path, config)).rejects.toThrow("连接中断")
  await expect(runForeshadowingCleanupScan(project.path, config, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" })
  expect(chat).toHaveBeenCalledTimes(2)
})

it("重建从章快照派生伏笔前，保留原追踪器和读者可见的页面", async () => {
  const original = await seedTracker(["legacy"])
  const page = "# 伏笔追踪器\n\n旧的归档。"
  await writeFileRaw(`${project.path}/wiki/memory/foreshadowing-tracker.md`, page)
  const log = vi.fn()
  await rebuildForeshadowingFromSnapshots(project.path, { onLog: log })
  const message = log.mock.calls.find(([entry]) => entry.startsWith("已备份"))
  expect(message?.[0]).toContain(`${project.path}/.qmai/page-history/foreshadowing-rebuild-`)
  const backup = message![0].slice("已备份 → ".length)
  expect(await readFileRaw(`${backup}/foreshadowing-tracker.json`)).toBe(original)
  expect(await readFileRaw(`${backup}/wiki_memory_foreshadowing-tracker.md`)).toBe(page)
  expect(log).toHaveBeenLastCalledWith(expect.stringContaining("重建完成"))
})

it("列出旧版无效快照，删除选中的快照及其配套说明", async () => {
  const root = `${project.path}/.qmai/novel/snapshots`
  const first = `${root}/outline-002.snapshot.json`
  const companion = `${root}/outline-002.snapshot.md`
  const second = `${root}/outline-001.snapshot.json`
  const current = `${root}/019.snapshot.json`
  await Promise.all([
    writeFileRaw(first, JSON.stringify({ chapterNumber: -2, foreshadowingChanges: ["f1"] })),
    writeFileRaw(companion, "旧大纲"),
    writeFileRaw(second, JSON.stringify({ chapterNumber: -1 })),
    writeFileRaw(current, JSON.stringify({ chapterNumber: 19 })),
    writeFileRaw(`${root}/broken.snapshot.json`, "{"),
    writeFileRaw(`${root}/unknown.snapshot.json`, "{}"),
  ])
  expect(await listInvalidSnapshots(project.path)).toEqual([
    { fileName: "outline-002.snapshot.json", path: first, chapterNumber: -2, foreshadowingChangeCount: 1 },
    { fileName: "outline-001.snapshot.json", path: second, chapterNumber: -1, foreshadowingChangeCount: 0 },
  ])
  const log = vi.fn()
  await expect(deleteInvalidSnapshots(project.path, [first], { onLog: log })).resolves.toBe(1)
  expect(await realFs.fileExists(first)).toBe(false)
  expect(await realFs.fileExists(companion)).toBe(false)
  expect(await realFs.fileExists(second)).toBe(true)
  expect(await realFs.fileExists(current)).toBe(true)
  expect(log).toHaveBeenCalledWith("已删除 outline-002.snapshot.json")
})

it("旧版清理只处理作者确认的删除项，重复 ID 只记一次", async () => {
  const cleanup = vi.mocked(cleanupLegacyForeshadowingSources)
  await expect(executeBulkNoiseAndStaleCleanup(project.path, { deleteIds: [], abandonIds: [] })).resolves.toEqual({ deleted: 0, abandoned: 0 })
  await expect(executeBulkNoiseAndStaleCleanup(project.path, { deleteIds: ["a"], abandonIds: ["b"] })).rejects.toThrow("重新扫描")
  expect(cleanup).not.toHaveBeenCalled()
  const progress = vi.fn()
  const log = vi.fn()
  await expect(executeBulkNoiseAndStaleCleanup(project.path, { deleteIds: ["a", "a"], abandonIds: [], onProgress: progress, onLog: log })).resolves.toEqual({ deleted: 1, abandoned: 0 })
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(project.path, ["a", "a"], log)
  expect(progress.mock.calls).toEqual([["applying"], ["writing"]])
})
