import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import {
  addForeshadowingKeep,
  loadForeshadowingCleanupModelPrefs,
  loadForeshadowingCleanupScanCache,
  loadForeshadowingKeep,
  removeIssueFromForeshadowingScanCache,
  removeIssuesFromForeshadowingScanCache,
  saveForeshadowingCleanupModelPrefs,
  saveForeshadowingCleanupScanCache,
} from "./foreshadowing-cleanup-cache"

vi.mock("@/commands/fs", () => realFs)

let project: Awaited<ReturnType<typeof createTempProject>>

beforeEach(async () => {
  project = await createTempProject("foreshadowing-cache")
})

afterEach(async () => {
  await project.cleanup()
})

describe("伏笔清理扫描缓存", () => {
  it("读取旧条目并只保留可恢复的候选项", async () => {
    await writeFileRaw(`${project.path}/.qmai/foreshadowing-scan-cache.json`, JSON.stringify({
      version: 1,
      projectId: "book-a",
      scannedAt: 42,
      scannedItemCount: 15,
      modelId: "detect/model",
      issues: [
        null,
        { issue: { kind: "obsolete", ids: ["x"] } },
        { issue: { kind: "duplicate", ids: ["bridge", 7] } },
        { issue: { kind: "stale", ids: ["rain", "river"] } },
        { issue: { kind: "duplicate", ids: ["bridge", "bridge-copy", false], canonicalId: "missing" } },
        { issue: { kind: "stale", ids: ["rain"], confidence: "high", reason: "多年未回收" }, skipped: true },
      ],
    }))

    expect(await loadForeshadowingCleanupScanCache(project.path)).toEqual({
      version: 1,
      projectId: "book-a",
      scannedAt: 42,
      scannedItemCount: 15,
      currentChapter: null,
      modelId: "detect/model",
      applyModelId: undefined,
      issues: [
        {
          issue: { kind: "duplicate", ids: ["bridge", "bridge-copy"], canonicalId: "bridge", confidence: "low", reason: "" },
          canonicalId: "bridge",
          skipped: false,
        },
        {
          issue: { kind: "stale", ids: ["rain"], canonicalId: undefined, confidence: "high", reason: "多年未回收" },
          canonicalId: "rain",
          skipped: true,
        },
      ],
    })
  })

  it.each([
    ["无效 JSON", "{"],
    ["未知格式版本", JSON.stringify({ version: 2, projectId: "book-a", scannedAt: 42 })],
    ["空项目 ID", JSON.stringify({ version: 1, projectId: " ", scannedAt: 42 })],
    ["非数字扫描时间", JSON.stringify({ version: 1, projectId: "book-a", scannedAt: "42" })],
  ])("忽略%s的缓存", async (_label, raw) => {
    await writeFileRaw(`${project.path}/.qmai/foreshadowing-scan-cache.json`, raw)
    expect(await loadForeshadowingCleanupScanCache(project.path)).toBeNull()
  })

  it("按类型和伏笔 ID 删除单个或多个候选，保留同 ID 的其他类型", async () => {
    const duplicate = { kind: "duplicate", ids: ["b", "a"], confidence: "high", reason: "", canonicalId: "a" } as const
    const stale = { kind: "stale", ids: ["a"], confidence: "low", reason: "" } as const
    const noise = { kind: "noise", ids: ["a"], confidence: "medium", reason: "" } as const
    const entries = [duplicate, stale, noise].map((issue) => ({
      issue: { ...issue, ids: [...issue.ids] },
      canonicalId: "a",
      skipped: false,
    }))
    await saveForeshadowingCleanupScanCache(project.path, {
      version: 1, projectId: "book-a", scannedAt: 42, scannedItemCount: 12, currentChapter: 5,
      issues: entries,
    })

    await removeIssueFromForeshadowingScanCache(project.path, { ...duplicate, ids: ["a", "b"] })
    expect((await loadForeshadowingCleanupScanCache(project.path))?.issues.map(({ issue }) => issue.kind))
      .toEqual(["stale", "noise"])

    await removeIssuesFromForeshadowingScanCache(project.path, [{ ...stale, ids: ["a"] }])
    expect(await loadForeshadowingCleanupScanCache(project.path)).toMatchObject({
      scannedAt: 42,
      currentChapter: 5,
      issues: [{ issue: { kind: "noise", ids: ["a"] } }],
    })
  })
})

describe("伏笔保留名单和模型偏好", () => {
  it("跳过坏名单条目并按 ID 集合去重", async () => {
    await writeFileRaw(`${project.path}/.qmai/foreshadowing-keep.json`, JSON.stringify([
      ["bridge", "river"], ["bad", 3], "bad",
    ]))
    await addForeshadowingKeep(project.path, ["river", "bridge"])
    await addForeshadowingKeep(project.path, [])
    await addForeshadowingKeep(project.path, ["wind", "moon"])

    expect(await loadForeshadowingKeep(project.path)).toEqual([["bridge", "river"], ["moon", "wind"]])
  })

  it("读取无文件或损坏文件时回退，保存时去除模型 ID 的首尾空白", async () => {
    expect(await loadForeshadowingKeep(project.path)).toEqual([])
    expect(await loadForeshadowingCleanupModelPrefs(project.path)).toBeNull()
    await writeFileRaw(`${project.path}/.qmai/foreshadowing-keep.json`, "{")
    await writeFileRaw(`${project.path}/.qmai/foreshadowing-cleanup-models.json`, "{")
    expect(await loadForeshadowingKeep(project.path)).toEqual([])
    expect(await loadForeshadowingCleanupModelPrefs(project.path)).toBeNull()

    await saveForeshadowingCleanupModelPrefs(project.path, {
      detectModelId: " provider/scanner ",
      applyModelId: " ",
    })
    expect(await loadForeshadowingCleanupModelPrefs(project.path)).toEqual({
      detectModelId: "provider/scanner",
      applyModelId: undefined,
    })
  })
})
