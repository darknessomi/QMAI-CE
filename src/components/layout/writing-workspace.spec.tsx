// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { WritingWorkspace } from "./writing-workspace"

vi.mock("./preview-panel", () => ({ PreviewPanel: () => <main>正文预览</main> }))
vi.mock("@/components/skill-library/persona-pane", () => ({ PersonaPane: () => <main>人物面板</main> }))
vi.mock("@/components/chat/chat-panel", () => ({ ChatPanel: () => <aside>写作助手</aside> }))

const widthPreference = "lk-chat-right-width"
let host: HTMLDivElement
let root: Root

function setViewportWidth(width: number) {
  vi.stubGlobal("innerWidth", width)
}

function dragDivider(to: number) {
  const divider = host.querySelector<HTMLElement>('[class*="cursor-col-resize"]')!
  divider.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 400 }))
  document.dispatchEvent(new MouseEvent("mousemove", { clientX: to }))
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  setViewportWidth(1200)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  useWikiStore.setState(useWikiStore.getInitialState())
  localStorage.removeItem(widthPreference)
})

afterEach(async () => {
  document.dispatchEvent(new MouseEvent("mouseup"))
  await act(async () => root.unmount())
  host.remove()
  localStorage.removeItem(widthPreference)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("写作工作区", () => {
  it("读取已保存的助手宽度，拖动和缩窗后的宽度受视口约束", async () => {
    localStorage.setItem(widthPreference, "450")
    useWikiStore.setState({ chatExpanded: true })
    await act(async () => root.render(<WritingWorkspace />))
    await act(async () => {})
    expect(host.querySelector("aside")?.parentElement?.style.width).toBe("450px")
    const workspace = host.firstElementChild!
    vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue({ right: 1200 } as DOMRect)

    await act(async () => dragDivider(250))
    expect(document.body.dataset.panelResizing).toBe("true")
    expect(host.querySelector("aside")?.parentElement?.style.width).toBe("600px")
    expect(localStorage.getItem(widthPreference)).toBe("600")
    await act(async () => document.dispatchEvent(new MouseEvent("mouseup")))
    expect(document.body.dataset.panelResizing).toBeUndefined()
    await act(async () => document.dispatchEvent(new MouseEvent("mousemove", { clientX: 1170 })))
    expect(localStorage.getItem(widthPreference)).toBe("600")

    setViewportWidth(700)
    await act(async () => window.dispatchEvent(new Event("resize")))
    expect(host.querySelector("aside")?.parentElement?.style.width).toBe("350px")
    await act(async () => dragDivider(1180))
    expect(localStorage.getItem(widthPreference)).toBe("280")
  })

  it("首次打开保留人物面板，真正切换文档后恢复正文预览", async () => {
    const oldPath = "/books/current/wiki/outlines/之前.md"
    const nextPath = "/books/current/wiki/chapters/第1章.md"
    useWikiStore.setState({ selectedFile: oldPath, personaOutlinePane: { mode: "persona", id: "gatekeeper" } })
    await act(async () => root.render(<WritingWorkspace />))
    expect(host.querySelector("main")?.textContent).toBe("人物面板")
    expect(host.querySelector("aside")).toBeNull()
    await act(async () => useWikiStore.setState({ chatExpanded: true }))
    expect(host.querySelector("main")?.textContent).toBe("人物面板")
    expect(host.querySelector("aside")?.textContent).toBe("写作助手")

    await act(async () => useWikiStore.setState({ selectedFile: nextPath }))
    expect(useWikiStore.getState().personaOutlinePane).toBeNull()
    expect(host.querySelector("main")?.textContent).toBe("正文预览")
    await act(async () => useWikiStore.setState({ chatExpanded: false }))
    expect(host.querySelector("aside")).toBeNull()
    expect(host.querySelector("main")?.textContent).toBe("正文预览")
  })
})
