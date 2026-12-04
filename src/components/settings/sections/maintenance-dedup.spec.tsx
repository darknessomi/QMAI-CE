// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { MaintenanceSection } from "./maintenance-section"

const scan = vi.hoisted(() => vi.fn())
const confirm = vi.hoisted(() => vi.fn(async () => true))
const apply = vi.hoisted(() => vi.fn())
const undo = vi.hoisted(() => vi.fn())
vi.mock("@/stores/wiki-store", () => ({ useWikiStore: (selector: (s: unknown) => unknown) => selector({ project: { id: "book", path: "/book" }, llmConfig: {}, providerConfigs: [] }) }))
vi.mock("@/lib/confirm-action", () => ({ confirmAction: confirm }))
vi.mock("./memory-cleanup-tool", () => ({ MemoryCleanupTool: () => <p>清理写作记忆</p> }))
vi.mock("./context-cache-maintenance", () => ({ ContextCacheMaintenance: () => <p>孤儿来源</p> }))
vi.mock("./legacy-retrieval-cleanup", () => ({ LegacyRetrievalCleanup: () => <p>旧检索数据</p> }))
vi.mock("@/lib/foreshadowing-cleanup-queue", () => ({
  ensureForeshadowingCleanupQueueActive: async () => {}, getForeshadowingCleanupQueue: () => [],
}))
vi.mock("@/lib/novel/historical-entity-cleanup", () => ({ entityDirectoryStatus: scan, changeEntityDirectory: apply }))
vi.mock("@/lib/novel/historical-entity-transactions", () => ({ undoHistoricalEntityCleanup: undo, hasEntityCleanupToUndo: async () => false }))

it("一次确认归档整目录，从 ZIP 恢复，常规记忆维护独立", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const live = { directories: ["QM/entities"], archivePath: null }
  const archived = { directories: [], archivePath: "/book/.qmai/entity-cleanup/zip-1/entities.zip" }
  scan.mockResolvedValue(live)
  apply.mockResolvedValueOnce(archived).mockResolvedValueOnce(live)
  const host = document.createElement("div")
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label)!
  try {
    await act(async () => root.render(<MaintenanceSection />))
    expect(host.textContent).toContain("清理写作记忆")
    expect(host.textContent).not.toMatch(/核验模型|扫描范围|候选名称/)
    confirm.mockResolvedValueOnce(false)
    await act(async () => button("一键清理实体目录").click())
    expect(apply).not.toHaveBeenCalled()
    await act(async () => button("一键清理实体目录").click())
    expect(apply).toHaveBeenCalledWith("/book", "archive")
    expect(host.textContent).toContain(archived.archivePath)
    expect(button("一键清理实体目录").disabled).toBe(true)
    await act(async () => button("从 ZIP 恢复").click())
    expect(apply).toHaveBeenCalledWith("/book", "restore")
    expect(button("一键清理实体目录").disabled).toBe(false)
  } finally { act(() => root.unmount()) }
})
