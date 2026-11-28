// @vitest-environment jsdom
import { act, Profiler } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import type { DedupScanCacheEntry } from "@/lib/dedup-scan-cache"
import type { DedupTask, getMergeProgress } from "@/lib/dedup-queue"
import { removeMergedDedupGroupFromSession } from "@/lib/dedup-scan-session"
import type { runDuplicateDetection } from "@/lib/dedup-runner"
import { createDeferred } from "@/test-helpers/deferred"
import { MaintenanceSection } from "./maintenance-section"

const mocks = vi.hoisted(() => ({
  load: vi.fn(), missing: vi.fn(), enqueueBatch: vi.fn(), enqueueSingle: vi.fn(),
  queue: [] as DedupTask[], save: vi.fn(), logs: [] as string[],
  resume: vi.fn(), cancelAll: vi.fn(), retry: vi.fn(), cancel: vi.fn(),
  detect: vi.fn<typeof runDuplicateDetection>(), markDistinct: vi.fn(),
  counts: { merged: 0, skipped: 0, cancelled: 0 }, progress: null as ReturnType<typeof getMergeProgress>,
}))
vi.mock("@/lib/dedup-scan-cache", () => ({ loadDedupScanCache: mocks.load, saveDedupScanCache: mocks.save }))
vi.mock("@/lib/dedup-model-prefs", () => ({ loadDedupModelPrefs: async () => ({ detectModelId: "检测", mergeModelId: "合并甲" }), saveDedupModelPrefs: async () => {} }))
vi.mock("@/components/chat/chat-model-selector", () => ({
  ChatModelSelector: ({ value, onChange }: { value: string; onChange: (id: string) => void }) =>
    <button onClick={() => onChange("合并乙")}>{value}</button>,
}))
vi.mock("@/lib/dedup-runner", () => ({ missingDedupSlugs: mocks.missing, runDuplicateDetection: mocks.detect }))
vi.mock("@/lib/dedup-storage", async (original) => ({
  ...await original<typeof import("@/lib/dedup-storage")>(), addNotDuplicate: mocks.markDistinct,
}))
vi.mock("@/lib/dedup-queue", async (original) => ({
  ...await original<typeof import("@/lib/dedup-queue")>(),
  getMergeCounts: () => mocks.counts, getMergeProgress: () => mocks.progress,
  getQueue: () => mocks.queue, getMergeLogs: () => mocks.logs, ensureQueueActive: async () => {},
  enqueueMergeBatch: mocks.enqueueBatch, enqueueMerge: mocks.enqueueSingle,
  resumePausedMerges: mocks.resume, cancelAllMerges: mocks.cancelAll,
  retryTask: mocks.retry, cancelTask: mocks.cancel,
}))
vi.mock("@/lib/foreshadowing-cleanup-queue", () => ({ ensureForeshadowingCleanupQueueActive: async () => {}, getForeshadowingCleanupQueue: () => [] }))
vi.mock("@/lib/has-usable-llm", () => ({ hasUsableLlm: () => true }))
vi.mock("./memory-cleanup-tool", () => ({ MemoryCleanupTool: () => null }))
vi.mock("./context-cache-maintenance", () => ({ ContextCacheMaintenance: () => null }))

it("维护页载入 1196 组时只挂载本页卡片，默认勾选高置信，跨页和跨组批量入队", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers()
  const project = { id: "book", path: "/book", name: "测试项目" }
  const groups: DedupScanCacheEntry[] = Array.from({ length: 1196 }, (_, i) => ({
    group: { slugs: [`甲${i}`, `乙${i}`], reason: "名称相近", confidence: i < 600 ? "high" : i < 1000 ? "medium" : "low" },
    skipped: false, canonicalSlug: `甲${i}`,
  }))
  mocks.queue.push({
    ...groups[0], id: "queued", projectId: project.id, status: "pending", error: null, addedAt: 0, retryCount: 0,
  })
  mocks.load.mockResolvedValue({ groups, projectId: project.id, scannedPageCount: 2000 })
  mocks.missing.mockResolvedValue([])
  mocks.save.mockResolvedValue(undefined)
  mocks.enqueueBatch.mockResolvedValue(622)
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
  useWikiStore.getState().setProviderConfigs({ openai: { enabled: true, model: "合并甲" } })
  useWikiStore.getState().setProject(project)

  const host = document.createElement("div")
  const root = createRoot(host)
  const rendered = vi.fn()
  const checks = () => [...host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
  const buttons = () => [...host.querySelectorAll("button")]
  const click = async (label: string) => {
    const button = buttons().find((item) => item.textContent === label)
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }
  try {
    await act(async () => root.render(<Profiler id="maintenance" onRender={rendered}><MaintenanceSection /></Profiler>))
    expect(checks()).toHaveLength(25)
    expect(checks()[0].disabled).toBe(true)
    expect(checks().filter((input) => input.checked)).toHaveLength(24)
    const count = rendered.mock.calls.length
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(rendered.mock.calls.length).toBe(count)
    mocks.counts = { merged: 7, skipped: 1, cancelled: 1 }
    mocks.queue[0].status = "processing"
    mocks.progress = { taskId: "queued", stage: "merging", requestGroups: 1, requestedAt: Date.now() }
    await act(async () => { vi.advanceTimersByTime(500) })
    const bar = host.querySelector("progress")!
    expect([bar.value, bar.max]).toEqual([7, 10])
    expect(host.textContent).toContain("等待模型回复（本次请求 1 组）")
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(host.textContent).toContain("已等待 0:02")
    mocks.progress = { taskId: "queued", stage: "writing" }
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(host.textContent).toContain("正在备份并写入文件")
    expect([bar.value, bar.max]).toEqual([7, 10])
    const log = host.querySelector("pre")
    expect(log?.classList.contains("h-40")).toBe(true)
    for (const length of [3, 20, 0]) {
      mocks.logs = Array.from({ length }, (_, i) => `进度 ${i}`)
      await act(async () => { vi.advanceTimersByTime(500) })
      expect(host.querySelector("pre")).toBe(log)
      expect(log?.textContent).toBe(mocks.logs.join("\n") || "…")
    }
    await click("下一页")
    await act(async () => checks()[0].click()) // deselect high group 25
    await click("中置信度（400）")
    expect(checks().every((box) => !box.checked)).toBe(true)
    await click("选中本页")
    await click("低置信度（196）")
    expect(checks().every((box) => !box.checked)).toBe(true)
    await click("批量合并（623 组）")
    expect(mocks.missing).not.toHaveBeenCalled()
    expect(mocks.enqueueBatch).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    mocks.missing.mockResolvedValueOnce(["乙1"])
    await click("批量合并（623 组）")
    expect(mocks.missing).toHaveBeenCalledTimes(1)
    expect(mocks.enqueueBatch.mock.calls[0][2]).toBe("合并甲")
    const submitted = mocks.enqueueBatch.mock.calls[0][1]
    expect(submitted).toEqual(groups.slice(2, 625).filter((_, i) => i + 2 !== 25).map((entry) => entry.group))
    expect(mocks.enqueueSingle).not.toHaveBeenCalled()
    await click("清空选择")
    await click("全选所有候选")
    expect(buttons().some((b) => b.textContent === "批量合并（1194 组）")).toBe(true)
    await act(async () => host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1].click())
    await click("合并到 乙1000")
    expect(mocks.enqueueSingle.mock.calls[0].slice(0, 3)).toEqual(["book", groups[1000].group, "乙1000"])
    mocks.queue[0].status = "awaiting_resume"
    mocks.resume.mockImplementation(async () => { mocks.queue[0].status = "processing" })
    mocks.cancelAll.mockImplementation(async () => { mocks.queue.length = 0 })
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(host.querySelector('[aria-label="合并队列"]')?.textContent).toContain("1 组已暂停")
    await click("合并甲")
    await click("继续合并（1 组）")
    expect(mocks.resume).toHaveBeenCalledExactlyOnceWith("book", "合并乙")
    await click("取消全部合并")
    expect(mocks.cancelAll).toHaveBeenCalledExactlyOnceWith("book")
    expect(host.querySelector('[aria-label="合并队列"]')?.textContent).toContain("本轮已结束")
    await click("批量合并（1195 组）")
    expect(mocks.enqueueBatch.mock.calls.at(-1)?.[1]).toHaveLength(1195)
    mocks.queue.push({
      ...groups[0], projectId: project.id, id: "完成组", status: "processing", addedAt: 0, retryCount: 0, error: null,
    })
    await act(async () => { vi.advanceTimersByTime(500) })
    mocks.queue.length = 0
    await act(async () => removeMergedDedupGroupFromSession(project.id, groups[0].group.slugs))
    expect(host.textContent).not.toContain("进行中的合并任务")
    expect(host.querySelector('[aria-label="合并队列"]')?.textContent).toContain("本轮已结束")
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it("扫描可取消并能重试，扫描结果保留覆盖提示和人工判断", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  const project = { id: "dedup-scan-workflow", path: "/dedup-workflow", name: "扫描测试" }
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project, providerConfigs: { openai: { enabled: true, model: "检测" } } })
  mocks.counts = { merged: 0, skipped: 0, cancelled: 0 }
  mocks.queue.length = 0
  mocks.load.mockResolvedValue(null)
  mocks.markDistinct.mockResolvedValue(undefined)
  const detection = createDeferred<Awaited<ReturnType<typeof runDuplicateDetection>>>()
  mocks.detect.mockReset()
    .mockImplementationOnce(async (_path, _config, options) => {
      options?.onProgress?.("detecting")
      options?.onLog?.("正在核对城门相关页面")
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("扫描已取消")), { once: true })
      })
    })
    .mockImplementationOnce(() => detection.promise)
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const click = async (text: string) => {
    const target = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === text)
    if (!target) throw new Error(`缺少扫描按钮：${text}`)
    await act(async () => target.click())
  }

  try {
    await act(async () => root.render(<MaintenanceSection />))
    await click("开始扫描重复项")
    expect(host.textContent).toContain("正在核对城门相关页面")
    expect(mocks.detect.mock.calls[0][0]).toBe(project.path)
    await click("取消扫描")
    expect(mocks.detect.mock.calls[0][2]?.signal?.aborted).toBe(true)
    expect(host.textContent).toContain("扫描已取消")

    await click("开始扫描重复项")
    const group = { slugs: ["西门", "西侧城门"], reason: "名称相近", confidence: "high" } as const
    await act(async () => detection.resolve({
      groups: [{ ...group, slugs: [...group.slugs] }], scannedPageCount: 4,
      coverage: "有 1 页无法读取", manualReview: ["东门和南门需核对原文"],
    }))
    expect(host.textContent).toContain("有 1 页无法读取")
    expect(host.textContent).toContain("东门和南门需核对原文")
    expect(host.textContent).toContain("名称相近")
    await click("不是重复")
    expect(mocks.markDistinct).toHaveBeenCalledExactlyOnceWith(project.path, group.slugs)
    expect(host.textContent).not.toContain("名称相近")
    expect(mocks.save).toHaveBeenLastCalledWith(project.path, expect.objectContaining({
      coverage: "有 1 页无法读取", groups: [expect.objectContaining({ skipped: true })],
    }))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

it("重开的失败任务保留原因，单项重试和清理分别使用该任务的 ID", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const project = { id: "dedup-orphan", path: "/dedup-orphan", name: "重开测试" }
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project, providerConfigs: { openai: { enabled: true, model: "合并甲" } } })
  mocks.load.mockResolvedValue(null)
  mocks.queue = [{
    id: "old-failure", projectId: project.id,
    group: { slugs: ["旧城门", "古城门"], confidence: "high", reason: "名称相近" },
    status: "failed", canonicalSlug: null, retryCount: 3, addedAt: 1, error: "模型输出格式不完整",
  }]
  mocks.counts = { merged: 0, skipped: 0, cancelled: 0 }
  mocks.progress = null
  mocks.logs = []
  mocks.retry.mockReset().mockRejectedValueOnce(new Error("当前不能继续"))
    .mockImplementationOnce(async () => { mocks.queue[0] = { ...mocks.queue[0], status: "pending", error: null } })
  mocks.cancel.mockReset().mockRejectedValueOnce(new Error("当前不能取消"))
    .mockImplementationOnce(async () => { mocks.queue = [] })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const click = async (label: string) => {
    const target = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label)!
    expect(target, label).toBeDefined()
    await act(async () => target.click())
  }
  try {
    await act(async () => root.render(<MaintenanceSection />))
    expect(host.textContent).toContain("旧城门 + 古城门")
    expect(host.textContent).toContain("模型输出格式不完整")
    await click("重试")
    expect(mocks.retry).toHaveBeenCalledExactlyOnceWith("old-failure", "合并甲")
    expect(host.textContent).toContain("模型输出格式不完整")
    await click("重试")
    expect(host.textContent).not.toContain("模型输出格式不完整")
    expect(host.textContent).toContain("已排队")

    await click("删除")
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith("old-failure")
    expect(host.textContent).toContain("旧城门 + 古城门")
    await click("删除")
    expect(host.textContent).not.toContain("旧城门 + 古城门")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    mocks.queue = []
    vi.unstubAllGlobals()
  }
})
