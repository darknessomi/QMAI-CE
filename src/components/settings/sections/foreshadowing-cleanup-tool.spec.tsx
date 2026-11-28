// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import "@/i18n"
import { loadForeshadowingCleanupScanCache, loadForeshadowingKeep, saveForeshadowingCleanupScanCache } from "@/lib/foreshadowing-cleanup-cache"
import { getForeshadowingCleanupQueue, pauseForeshadowingCleanupQueue } from "@/lib/foreshadowing-cleanup-queue"
import * as projectIdentity from "@/lib/project-identity"
import { streamChat } from "@/lib/llm-client"
import { loadSnapshot, type ChapterSnapshot } from "@/lib/novel/chapter-ingest"
import type { Foreshadowing } from "@/lib/novel/foreshadowing-tracker"
import { toast } from "@/lib/toast"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { ForeshadowingCleanupTool } from "./foreshadowing-cleanup-tool"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)
vi.mock("@/lib/llm-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/llm-client")>(),
  streamChat: vi.fn(),
}))

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

function button(label: string): HTMLButtonElement {
  const match = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  if (!match) throw new Error(`找不到按钮「${label}」`)
  return match
}

async function waitForText(text: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(text)
}

function clue(id: string, name: string): Foreshadowing {
  return {
    id, name, description: "留在锁箱上的记号", status: "planted", plantedChapter: 1,
    advancedChapters: [], relatedCharacters: ["守卫"], relatedEvents: [], notes: "",
  }
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("foreshadowing-tool")
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({
    project: { id: "foreshadowing-book", name: "伏笔清理测试", path: project.path },
    defaultLlmModel: "openai/fixture-model",
    providerConfigs: { openai: { enabled: true, apiKey: "fixture-key", model: "fixture-model" } },
  })
  vi.mocked(streamChat).mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await pauseForeshadowingCleanupQueue()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await project.cleanup()
})

describe("伏笔清理工具", () => {
  it("展示扫描进度，持久化候选和保留名单，并在重新扫描时跳过保留项", async () => {
    await writeFileRaw(`${project.path}/.qmai/novel/foreshadowing-tracker.json`, JSON.stringify({
      items: [clue("F001", "锁箱的标记"), clue("F002", "锁箱留下的图案")],
      lastUpdated: "2026-11-01T00:00:00.000Z",
    }))
    const started = createDeferred()
    const respond = createDeferred()
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      started.resolve()
      await respond.promise
      callbacks.onToken(JSON.stringify({
        issues: [{ kind: "duplicate", ids: ["F001", "F002"], canonicalId: "F001", confidence: "high", reason: "同一锁箱的标记" }],
      }))
      callbacks.onDone()
    })
    await act(async () => root.render(<ForeshadowingCleanupTool />))
    await waitForText("活跃 2")

    await act(async () => {
      button("开始扫描伏笔问题").click()
      await started.promise
    })
    expect(button("扫描中...").disabled).toBe(true)
    expect(host.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("10")

    await act(async () => {
      respond.resolve()
      await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues).toHaveLength(1)
    })
    expect(host.textContent).toContain("发现 1 个问题候选")
    expect(host.textContent).toContain("同一锁箱的标记")
    expect(host.textContent).toContain("锁箱留下的图案")

    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    expect(radios.map(({ checked }) => checked)).toEqual([true, false])
    await act(async () => radios[1].click())
    expect(radios.map(({ checked }) => checked)).toEqual([false, true])
    await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues[0]?.canonicalId)
      .toBe("F002")

    await act(async () => {
      button("保留").click()
      await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues[0]?.skipped).toBe(true)
    })
    expect(await loadForeshadowingKeep(project.path)).toEqual([["F001", "F002"]])
    expect(host.textContent).toContain("未发现明显问题。")

    await act(async () => {
      button("开始扫描伏笔问题").click()
      await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues).toEqual([])
    })
    expect(host.textContent).toContain("未发现明显问题。")
    expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(0)
  })

  it("仅在确认后删除异常快照和伴生文件，保留正式快照", async () => {
    const snapshots = `${project.path}/.qmai/novel/snapshots`
    const invalid = `${snapshots}/chapter-0000.snapshot.json`
    const companion = `${snapshots}/chapter-0000.snapshot.md`
    const valid = `${snapshots}/chapter-0001.snapshot.json`
    await writeFileRaw(invalid, JSON.stringify({ chapterNumber: 0, foreshadowingChanges: ["F001"] }))
    await writeFileRaw(companion, "失效快照的预览")
    await writeFileRaw(valid, JSON.stringify({ chapterNumber: 1, foreshadowingChanges: [] }))
    await act(async () => root.render(<ForeshadowingCleanupTool />))
    await waitForText("chapter-0000.snapshot.json（chapterNumber=0，伏笔变化 1）")
    expect(host.textContent).not.toContain("chapter-0001.snapshot.json")

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    await act(async () => button("删除 1 个异常快照").click())
    expect(await realFs.fileExists(invalid)).toBe(true)
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("将删除 1 个"))

    await act(async () => {
      button("删除 1 个异常快照").click()
      await expect.poll(() => realFs.fileExists(companion)).toBe(false)
    })
    expect(await realFs.fileExists(invalid)).toBe(false)
    expect(await realFs.fileExists(valid)).toBe(true)
    expect(host.textContent).toContain("重建 / 清理日志")
  })

  it("从界面重建追踪器时先确认并保留旧文件的备份", async () => {
    const tracker = `${project.path}/.qmai/novel/foreshadowing-tracker.json`
    const oldTracker = JSON.stringify({ items: [clue("F001", "锁箱的标记")] })
    await writeFileRaw(tracker, oldTracker)
    await act(async () => root.render(<ForeshadowingCleanupTool />))
    await waitForText("活跃 1")
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    const complete = vi.spyOn(toast, "success")
    await act(async () => button("从快照重建追踪器").click())
    expect(await readFileRaw(tracker)).toBe(oldTracker)
    expect(host.textContent).not.toContain("正在备份当前伏笔数据")

    await act(async () => {
      button("从快照重建追踪器").click()
      await expect.poll(() => complete.mock.calls.some(([message]) => message === "重建完成")).toBe(true)
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    const log = host.querySelector("pre")?.textContent ?? ""
    const backupDir = log.match(/已备份 → ([^\n]+)/)?.[1]
    expect(backupDir).toContain(`${project.path}/.qmai/page-history/foreshadowing-rebuild-`)
    expect(await readFileRaw(`${backupDir}/foreshadowing-tracker.json`)).toBe(oldTracker)
    expect(log).toContain("正在从快照全量重建伏笔追踪器")
    expect(button("从快照重建追踪器").disabled).toBe(false)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("逐条删除失败时保留追踪器和候选，项目恢复注册后可重试清理", async () => {
    const tracker = `${project.path}/.qmai/novel/foreshadowing-tracker.json`
    const items = [clue("F001", "误记的船票"), { ...clue("F002", "灯塔号音"), status: "resolved" as const, resolvedChapter: 5 }]
    const original = JSON.stringify({ items })
    await writeFileRaw(tracker, original)
    await writeFileRaw(`${project.path}/.qmai/novel/snapshots/001.snapshot.json`, JSON.stringify({
      chapterNumber: 1, foreshadowingChanges: ["新增：误记的船票", "新增：灯塔号音"],
    }))
    await saveForeshadowingCleanupScanCache(project.path, {
      version: 1, projectId: "foreshadowing-book", scannedAt: 100, scannedItemCount: 2, currentChapter: 5,
      issues: [{ issue: { kind: "noise", ids: ["F001"], confidence: "high", reason: "把船票当成了伏笔" }, canonicalId: "F001", skipped: false }],
    })
    const lookup = vi.spyOn(projectIdentity, "getProjectPathById").mockResolvedValueOnce(null).mockResolvedValue(project.path)
    const confirmation = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true)
    await act(async () => root.render(<ForeshadowingCleanupTool />))
    await waitForText("把船票当成了伏笔")
    await act(async () => button("删除").click())
    expect(getForeshadowingCleanupQueue()).toEqual([])
    expect(await readFileRaw(tracker)).toBe(original)

    await act(async () => button("删除").click())
    await expect.poll(() => getForeshadowingCleanupQueue()[0]?.status).toBe("failed")
    await expect.poll(async () => {
      await act(async () => {})
      return host.textContent
    }, { timeout: 2400 }).toContain("项目未在注册表中找到")
    expect(host.textContent).toContain("清理任务队列")
    expect(await readFileRaw(tracker)).toBe(original)
    expect((await loadForeshadowingCleanupScanCache(project.path))?.issues).toHaveLength(1)

    await act(async () => button("重试").click())
    await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues).toEqual([])
    await waitForText("未发现明显问题。")
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(confirmation).toHaveBeenCalledTimes(2)
    expect(getForeshadowingCleanupQueue()).toEqual([])
    expect((await loadSnapshot(project.path, 1))?.foreshadowingChanges).toEqual(["新增：灯塔号音"])
    expect(JSON.parse(await readFileRaw(tracker)).items).toContainEqual(expect.objectContaining({ name: "灯塔号音" }))
    expect(await realFs.fileExists(`${project.path}/.qmai/memory-cleanup-last.json`)).toBe(true)
    expect(streamChat).not.toHaveBeenCalled()
  })

  it("拒绝旧版放弃任务，确认单独清理噪声后只改命中的章节快照记录", async () => {
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-1", chapterNumber: 1, revision: 1, summary: "渡船在夜里靠岸。",
      characters: [], locations: [], organizations: [], items: [], events: [],
      characterStateChanges: [], relationshipChanges: [], knowledgeChanges: [],
      foreshadowingChanges: ["新增：船票噪声", "新增：旧灯塔"], newCanonFacts: [],
      timelineEvents: [], conflicts: [], endingHook: "", graphNodes: [], graphEdges: [],
    }
    await writeFileRaw(`${project.path}/.qmai/novel/snapshots/001.snapshot.json`, JSON.stringify(snapshot))
    await writeFileRaw(`${project.path}/.qmai/novel/foreshadowing-tracker.json`, JSON.stringify({
      items: [clue("F001", "船票噪声"), clue("F002", "旧灯塔")],
    }))
    await saveForeshadowingCleanupScanCache(project.path, {
      version: 1, projectId: "foreshadowing-book", scannedAt: 100, scannedItemCount: 2, currentChapter: 1,
      issues: [
        { issue: { kind: "noise", ids: ["F001"], confidence: "high", reason: "误提取船票" }, canonicalId: "F001", skipped: false },
        { issue: { kind: "stale", ids: ["F002"], confidence: "medium", reason: "灯塔线待作者确认" }, canonicalId: "F002", skipped: false },
      ],
    })
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true)
    const error = vi.spyOn(toast, "error")
    await act(async () => root.render(<ForeshadowingCleanupTool />))
    await waitForText("发现 2 个问题候选")
    const combined = "一键清理噪声与失效（删 1 / 弃 1）"
    await act(async () => button(combined).click())
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(error).not.toHaveBeenCalled()
    expect((await loadSnapshot(project.path, 1))?.foreshadowingChanges).toEqual(snapshot.foreshadowingChanges)
    await act(async () => button(combined).click())
    expect(error).toHaveBeenCalledWith(expect.stringContaining("重新扫描"))
    expect(host.textContent).toContain("发现 2 个问题候选")

    await act(async () => {
      button("一键删除全部噪声（1）").click()
      await expect.poll(async () => (await loadForeshadowingCleanupScanCache(project.path))?.issues).toHaveLength(1)
    })
    await waitForText("发现 1 个问题候选")
    expect((await loadSnapshot(project.path, 1))?.foreshadowingChanges).toEqual(["新增：旧灯塔"])
    expect(await realFs.fileExists(`${project.path}/.qmai/memory-cleanup-last.json`)).toBe(true)
    expect(host.textContent).toContain("灯塔线待作者确认")
    expect(host.textContent).toContain("一键清理日志")
    expect(streamChat).not.toHaveBeenCalled()
  })
})
