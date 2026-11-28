// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@/i18n"
import { confirmAction } from "@/lib/confirm-action"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { IconSidebar } from "./icon-sidebar"

vi.mock("@/lib/confirm-action", () => ({ confirmAction: vi.fn() }))

const project = { id: "navigation", name: "侧栏测试", path: "/books/current" }
const chapter = `${project.path}/wiki/chapters/第1章.md`
let host: HTMLDivElement
let root: Root

function icon(name: string) {
  return host.querySelector<HTMLButtonElement>(`button:has(.lucide-${name})`)
}

async function click(name: string) {
  const button = icon(name)
  if (!button) throw new Error(`找不到侧栏图标：${name}`)
  await act(async () => button.click())
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project })
  useReviewStore.setState(useReviewStore.getInitialState())
  sessionStorage.removeItem("lk-last-chapter-path")
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  sessionStorage.removeItem("lk-last-chapter-path")
  vi.unstubAllGlobals()
})

describe("侧栏导航", () => {
  it("切换大纲时清空章节选择，回到写作时恢复当前书的章节", async () => {
    useWikiStore.setState({ selectedFile: chapter, searchPanelOpen: true })
    await act(async () => root.render(<IconSidebar onSwitchProject={vi.fn()} />))
    expect(icon("file-text")?.classList.contains("qm-selected")).toBe(true)
    await click("folder-open")
    expect(useWikiStore.getState()).toMatchObject({ activeView: "sources", selectedFile: null, searchPanelOpen: false })
    expect(sessionStorage.getItem("lk-last-chapter-path")).toBe(chapter)
    expect(icon("folder-open")?.classList.contains("qm-selected")).toBe(true)

    await act(async () => useWikiStore.setState({ selectedFile: `${project.path}/wiki/outlines/主线.md` }))
    await click("file-text")
    expect(useWikiStore.getState()).toMatchObject({ activeView: "wiki", selectedFile: chapter })

    await click("folder-open")
    sessionStorage.setItem("lk-last-chapter-path", "/books/another/wiki/chapters/第1章.md")
    await click("file-text")
    expect(useWikiStore.getState().selectedFile).toBeNull()
  })

  it("取消放弃草稿时留在原视图，确认后才清除草稿状态", async () => {
    vi.mocked(confirmAction).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    useWikiStore.setState({ activeView: "skillLibrary", skillLibraryDraftDirty: true, searchPanelOpen: true })
    await act(async () => root.render(<IconSidebar onSwitchProject={vi.fn()} />))
    await click("search")
    expect(useWikiStore.getState()).toMatchObject({ activeView: "skillLibrary", skillLibraryDraftDirty: true, searchPanelOpen: true })
    await click("search")
    expect(useWikiStore.getState()).toMatchObject({ activeView: "search", skillLibraryDraftDirty: false, searchPanelOpen: false })
  })

  it("隐藏已配置的图标，更新待审计数，并调用目录和切书入口", async () => {
    const toggle = vi.fn()
    const open = vi.fn()
    const switchProject = vi.fn()
    useWikiStore.getState().setSidebarNavConfig({ hidden: ["plugins"] })
    useWikiStore.setState({ activeView: "personaSkillLibrary" })
    useReviewStore.getState().setItems(Array.from({ length: 102 }, (_, index) => ({
      id: String(index), title: `待审 ${index}`, description: "复查", type: "confirm",
      createdAt: index, options: [], resolved: index === 0,
    })))
    await act(async () => root.render(<IconSidebar onToggleSidebar={toggle} onOpenSidebar={open} onSwitchProject={switchProject} />))
    expect(icon("puzzle")).toBeNull()
    expect(icon("folder-open")?.classList.contains("qm-selected")).toBe(true)
    expect(icon("layout-dashboard")?.textContent).toBe("99+")
    await act(async () => useReviewStore.getState().setItems(useReviewStore.getState().items.slice(0, 3)))
    expect(icon("layout-dashboard")?.textContent).toBe("2")

    await click("trash-2")
    expect(open).toHaveBeenCalledOnce()
    expect(useWikiStore.getState().activeView).toBe("trash")
    await act(async () => host.querySelector<HTMLButtonElement>('button[title="展开或隐藏章节栏"]')?.click())
    expect(toggle).toHaveBeenCalledOnce()
    await act(async () => useWikiStore.setState({ searchPanelOpen: true }))
    await click("arrow-left-right")
    expect(switchProject).toHaveBeenCalledOnce()
    expect(useWikiStore.getState().searchPanelOpen).toBe(false)
  })
})
