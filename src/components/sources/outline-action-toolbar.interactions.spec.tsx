// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"
import { OutlineIngestNotReadyError, runBulkOutlineIngest } from "@/lib/novel/outline-generation"
import { openDefaultModelSettings } from "@/lib/open-settings"
import { toast } from "@/lib/toast"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useOutlineGenerationStore } from "@/stores/outline-generation-store"
import { useWikiStore } from "@/stores/wiki-store"
import { OutlineActionToolbar } from "./outline-action-toolbar"

vi.mock("@/lib/novel/outline-generation", async (original) => ({
  ...await original<typeof import("@/lib/novel/outline-generation")>(),
  runBulkOutlineIngest: vi.fn(),
}))
vi.mock("@/lib/open-settings", () => ({ openDefaultModelSettings: vi.fn() }))
vi.mock("@/lib/toast", async (original) => {
  const { toast, ...rest } = await original<typeof import("@/lib/toast")>()
  return { ...rest, toast: { ...toast, error: vi.fn() } }
})

const project = { id: "outline-toolbar", name: "渡口", path: "/fixture/outline-toolbar" }
const ingest = vi.mocked(runBulkOutlineIngest)
const report = vi.fn()
let host: HTMLDivElement
let root: Root

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const element = [...scope.querySelectorAll("button")].find(item => item.textContent?.trim() === label)
  if (!element) throw new Error(`找不到「${label}」按钮`)
  return element
}

async function click(label: string) {
  await act(async () => button(label).click())
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  ingest.mockReset()
  report.mockClear()
  vi.mocked(toast.error).mockClear()
  useOutlineGenerationStore.setState(useOutlineGenerationStore.getInitialState())
  useOutlineGenerationStore.getState().setPanelOpen(false)
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project })
  useImportProgressStore.setState(useImportProgressStore.getInitialState())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it("大纲面板按钮同步开合状态，父界面接管时发出切换事件", async () => {
  await act(async () => root.render(<OutlineActionToolbar />))
  expect(button("AI大纲").getAttribute("aria-pressed")).toBe("false")
  await click("AI大纲")
  expect(useWikiStore.getState().activeView).toBe("sources")
  expect(button("AI大纲").getAttribute("aria-pressed")).toBe("true")
  await click("AI大纲")
  expect(button("AI大纲").getAttribute("aria-pressed")).toBe("false")

  const toggle = vi.fn()
  await act(async () => root.render(<OutlineActionToolbar onToggleOutlineChat={toggle} />))
  await click("AI大纲")
  expect(toggle).toHaveBeenCalledOnce()
  expect(button("AI大纲").getAttribute("aria-pressed")).toBe("false")
})

it("选择未提取范围后锁住重复提交并展示结果，取消确认时保留状态", async () => {
  type Result = Awaited<ReturnType<typeof runBulkOutlineIngest>>
  const pending = createDeferred<Result>()
  ingest.mockReturnValue(pending.promise)
  await act(async () => root.render(<OutlineActionToolbar onBulkIngestResult={report} />))
  await click("一键提取")
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("选择提取范围")
  await click("取消")
  expect(ingest).not.toHaveBeenCalled()
  await click("一键提取")
  await click("仅未提取")
  expect(ingest).toHaveBeenCalledExactlyOnceWith(project.path, { mode: "pending" })
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(button("一键提取中...").disabled).toBe(true)
  expect(report.mock.calls).toEqual([[null]])

  await act(async () => pending.resolve({ total: 2, succeeded: 2, failed: 0, failures: [] }))
  expect(report).toHaveBeenLastCalledWith("一键提取完成：共 2 个大纲，成功 2 个，失败 0 个。")
  expect(button("一键提取").disabled).toBe(false)
})

it("当前项目有提取任务时禁用入口，模型错误可跳转设置，其他错误留在结果中", async () => {
  const progress = useImportProgressStore.getState()
  progress.startTask({ projectPath: "/fixture/other-book", kind: "outline", total: 1 })
  const active = progress.startTask({ projectPath: project.path, kind: "outline", total: 3 })
  await act(async () => root.render(<OutlineActionToolbar onBulkIngestResult={report} />))
  expect(button("一键提取中...").disabled).toBe(true)
  await act(async () => progress.clearTask(active))
  expect(button("一键提取").disabled).toBe(false)

  const missingModel = new OutlineIngestNotReadyError()
  ingest.mockRejectedValueOnce(missingModel).mockRejectedValueOnce("资料不可读")
  await click("一键提取")
  await click("提取全部")
  expect(ingest).toHaveBeenCalledWith(project.path, { mode: "all" })
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(missingModel.message, { onClick: openDefaultModelSettings })
  expect(report).toHaveBeenLastCalledWith(missingModel.message)

  await click("一键提取")
  await click("提取全部")
  expect(report).toHaveBeenLastCalledWith("一键提取失败：资料不可读")
  expect(button("一键提取").disabled).toBe(false)
})
