// @vitest-environment jsdom

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import { AppLayout } from "./app-layout"

vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(),
  ...(await import("@/test-helpers/fs-temp")).realFs,
}))
vi.mock("./sidebar-panel", () => ({ SidebarPanel: () => <div data-testid="directory-content" /> }))
vi.mock("./content-area", () => ({ ContentArea: () => <main>{useWikiStore(state => state.activeView)}</main> }))

const source = readFileSync(resolve(__dirname, "app-layout.tsx"), "utf8")

describe("非章节视图不显示右侧正文预览", () => {
  it("关闭 secondary preview panel", () => {
    expect(source).not.toContain('import { PreviewPanel } from "./preview-panel"')
    expect(source).toContain("<ContentArea />")
  })

  it("恢复目录折叠状态，拖动宽度限制在可用范围，引导入口进入独立设置区", async () => {
    const project = await createTempProject("app-layout")
    const chapter = `${project.path}/wiki/chapters/第1章.md`
    await writeFileRaw(chapter, "# 第1章\n\n渡船出发。")
    const host = document.createElement("div")
    document.body.append(host)
    const root = createRoot(host)
    const previousState = useWikiStore.getState()
    useWikiStore.setState({ project: { id: "layout", path: project.path, name: "渡口" }, activeView: "wiki" })
    const collapsedKey = "lk-sidebar-collapsed"
    const dismissedKey = "qmai-usage-guide-prompt-dismissed"
    const priorCollapsed = localStorage.getItem(collapsedKey)
    const priorDismissed = localStorage.getItem(dismissedKey)
    localStorage.setItem(collapsedKey, "1")
    localStorage.removeItem(dismissedKey)
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    const directory = () => host.querySelector<HTMLElement>('[data-testid="directory-content"]')
    const guide = () => [...host.querySelectorAll("button")].find(item => item.textContent?.includes(i18n.t("appLayout.usageGuidePrompt.title")))
    const resize = (x: number) => document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: x }))
    const mount = async () => act(async () => root.render(<AppLayout onSwitchProject={vi.fn()} />))

    try {
      await mount()
      expect(directory()).toBeNull()
      await expect.poll(async () => {
        await act(async () => {})
        return useWikiStore.getState().projectPathIndex.filesByName.get("第1章.md")?.map(item => item.path)
      }).toEqual([chapter])
      const toggle = host.querySelector<HTMLButtonElement>(`button[title="${i18n.t("iconSidebar.toggleSidebar")}"]`)!
      await act(async () => toggle.click())
      const sidebar = directory()?.parentElement?.parentElement!
      expect(localStorage.getItem(collapsedKey)).toBe("0")
      expect(sidebar.style.width).toBe("220px")
      await act(async () => sidebar.nextElementSibling!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
      expect(document.body.dataset.panelResizing).toBe("true")
      await act(async () => resize(500))
      expect(sidebar.style.width).toBe("400px")
      await act(async () => resize(80))
      expect(sidebar.style.width).toBe("150px")
      await act(async () => document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })))
      expect(document.body.dataset.panelResizing).toBeUndefined()

      await act(async () => guide()!.click())
      expect(useWikiStore.getState().activeSettingsCategory).toBe("usage-guide")
      expect(host.querySelector("main")?.textContent).toBe("settings")
      expect(directory()).toBeNull()
      expect(localStorage.getItem(dismissedKey)).toBe("1")
      await act(async () => useWikiStore.getState().setActiveView("wiki"))
      expect(guide()).toBeUndefined()
    } finally {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
      await act(async () => root.unmount())
      host.remove()
      for (const [key, value] of [[collapsedKey, priorCollapsed], [dismissedKey, priorDismissed]] as const) {
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      }
      useWikiStore.setState(previousState)
      vi.unstubAllGlobals()
      await project.cleanup()
    }
  })
})
