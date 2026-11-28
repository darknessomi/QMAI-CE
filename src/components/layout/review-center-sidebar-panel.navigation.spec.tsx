// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import type { FileNode } from "@/types/wiki"
import { ReviewCenterSidebarPanel } from "./review-center-sidebar-panel"

const disk = vi.hoisted(() => ({ listDirectory: vi.fn(), readFile: vi.fn() }))
vi.mock("@/commands/fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/commands/fs")>(), ...disk,
}))

const project = { id: "review-nav", name: "审查测试", path: "/books/review" }
const chapterPath = (file: string) => `${project.path}/wiki/chapters/${file}`
const chapters: FileNode[] = ["第1章.md", "第2章.md", "第3章.md"].map((name) => ({
  name, path: chapterPath(name), is_dir: false,
}))

let host: HTMLDivElement
let root: Root

const selection = () => host.querySelector("select")!

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim().startsWith(label))
  if (!button) throw new Error(`找不到审查入口：${label}`)
  await act(async () => button.click())
  return button
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  disk.listDirectory.mockReset().mockResolvedValue(chapters)
  disk.readFile.mockReset().mockImplementation(async (path: string) => {
    if (path === chapters[0].path) return "---\ntitle: 第1章 城门\n---\n# 不采用这个标题"
    if (path === chapters[1].path) return "# 第2章 夜色\n\n正文"
    throw new Error("此文件无法读取")
  })
  useWikiStore.setState(useWikiStore.getInitialState())
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe("审查侧栏章节导航", () => {
  it("选择正在编辑的章节，保留有效的手动选择并回退到首章", async () => {
    useWikiStore.setState({ project, selectedFile: chapters[1].path })
    await act(async () => root.render(<ReviewCenterSidebarPanel />))
    expect([...selection().options].map(({ text }) => text)).toEqual(["第1章 城门", "第2章 夜色", "第3章"])
    expect(selection().value).toBe(chapters[1].path)
    await act(async () => {
      selection().value = chapters[2].path
      selection().dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(useWikiStore.getState().selectedReviewFilePath).toBe(chapters[2].path)
    await act(async () => useWikiStore.setState({ selectedFile: `${project.path}/wiki/outlines/主线.md` }))
    expect(selection().value).toBe(chapters[2].path)

    disk.listDirectory.mockResolvedValue(chapters.slice(0, 2))
    await act(async () => useWikiStore.setState({ selectedFile: null }))
    expect(selection().value).toBe(chapters[0].path)
  })

  it("章节列表读取失败或无项目时不能选择目标", async () => {
    await act(async () => root.render(<ReviewCenterSidebarPanel />))
    expect(selection().disabled).toBe(true)
    expect(selection().textContent).toBe("暂无可审查章节")

    await act(async () => useWikiStore.setState({ project }))
    expect(selection().value).toBe(chapters[0].path)
    disk.listDirectory.mockRejectedValueOnce(new Error("章节目录不可读"))
    await act(async () => useWikiStore.setState({ selectedFile: chapters[1].path }))
    expect(selection().disabled).toBe(true)
    expect(useWikiStore.getState().selectedReviewFilePath).toBe("")
  })

  it("运行审查时锁定章节选择，展示维度问题统计并可切换查看", async () => {
    useWikiStore.setState({
      project,
      reviewRun: {
        runId: "six-dimensions", projectPath: project.path, filePath: chapters[0].path, running: true,
        results: [], activeDimension: "pacing",
        dimensionResults: {
          pacing: {
            dimensionKey: "pacing", score: 65, status: "high", summary: "节奏需要修改", thinking: "",
            issues: (["error", "warning", "info"] as const).map((severity) => ({
              dimensionKey: "pacing", severity, type: "pacing", message: "城门片段节奏", evidence: "", relatedMemory: "", suggestion: "",
            })),
          },
        },
      },
    })
    await act(async () => root.render(<ReviewCenterSidebarPanel />))
    expect(selection().disabled).toBe(true)
    expect(host.textContent).toContain("阻塞:0 高:1 中:1 低:1")
    const pacing = await click("节奏张力")
    expect(pacing.textContent).toContain("3")
    expect(pacing.classList.contains("qm-selected")).toBe(true)
    expect(useWikiStore.getState().selectedReviewDimension).toBe("pacing")
    await click("角色命中报告")
    expect(useWikiStore.getState().selectedReviewDimension).toBe("character-report")
    await click("AI审稿")
    expect(useWikiStore.getState().selectedReviewDimension).toBe("ai-review")
  })
})
