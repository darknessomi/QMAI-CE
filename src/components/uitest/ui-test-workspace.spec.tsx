// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useOutlineGenerationStore } from "@/stores/outline-generation-store"
import { useWikiStore } from "@/stores/wiki-store"
import { UiTestWorkspace } from "./ui-test-workspace"

vi.mock("@/components/layout/preview-panel", () => ({ PreviewPanel: () => <p>文档预览</p> }))
vi.mock("@/components/skill-library/persona-pane", () => ({ PersonaPane: () => <p>当前人物档案</p> }))
vi.mock("@/components/chat/chat-panel", () => ({ ChatPanel: () => <p>章节写作对话</p> }))
vi.mock("@/components/sources/outline-chat-panel", () => ({
  OutlineChatPanel: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>关闭大纲助手</button>,
}))

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  useWikiStore.setState(useWikiStore.getInitialState())
  useOutlineGenerationStore.setState(useOutlineGenerationStore.getInitialState())
})

afterEach(() => vi.unstubAllGlobals())

it("窄窗口的章节与大纲助手可切回文档，关闭后保留原编辑槽", async () => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const render = (mode: "chapter" | "outline") => root.render(
    <UiTestWorkspace mode={mode} requestedWidth={400} viewportWidth={640} onWidthChange={vi.fn()} />,
  )
  const editor = () => host.querySelector<HTMLElement>("#ui-test-editor-pane")!
  const assistant = () => host.querySelector<HTMLElement>("#ui-test-ai-pane")
  const tab = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button => button.textContent === text)!
  try {
    useWikiStore.setState({ chatExpanded: true })
    await act(async () => render("chapter"))
    expect(tab("AI 对话").getAttribute("aria-selected")).toBe("true")
    expect(editor().hidden).toBe(true)
    expect(assistant()?.getAttribute("aria-label")).toBe("写作助手")
    await expect.poll(() => assistant()?.textContent).toBe("章节写作对话")
    await act(async () => tab("正文").click())
    expect(editor().hidden).toBe(false)
    expect(assistant()?.hidden).toBe(true)
    expect(editor().textContent).toBe("文档预览")
    await act(async () => tab("AI 对话").click())
    expect(assistant()?.hidden).toBe(false)

    await act(async () => {
      useOutlineGenerationStore.getState().setPanelOpen(true)
      useWikiStore.getState().setPersonaOutlinePane({ mode: "persona", id: "sailor" })
      render("outline")
    })
    expect(assistant()?.getAttribute("aria-label")).toBe("大纲助手")
    await expect.poll(() => assistant()?.querySelector("button")?.textContent).toBe("关闭大纲助手")
    await act(async () => assistant()?.querySelector("button")?.click())
    expect(assistant()).toBeNull()
    expect(editor().hidden).toBe(false)
    expect(editor().textContent).toBe("当前人物档案")
    expect(tab("AI 对话")).toBeUndefined()
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

it("宽窗口的分隔条支持键盘和拖动，取消或卸载时恢复正文选择", async () => {
  const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 1200, 600))
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const requestWidth = vi.fn()
  const oldUserSelect = document.body.style.userSelect
  document.body.style.userSelect = "text"
  useWikiStore.setState({ chatExpanded: true })
  try {
    await act(async () => root.render(<UiTestWorkspace mode="chapter" requestedWidth={480} viewportWidth={1440} onWidthChange={requestWidth} />))
    const separator = host.querySelector<HTMLElement>('[role="separator"]')!
    const setCapture = vi.fn()
    Object.defineProperty(separator, "setPointerCapture", { value: setCapture })
    const keydown = (key: string) => separator.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
    const pointer = (type: string, clientX: number, button = 0) => separator.dispatchEvent(Object.assign(
      new MouseEvent(type, { clientX, button, bubbles: true, cancelable: true }), { pointerId: 21 },
    ))
    expect(separator.getAttribute("aria-valuenow")).toBe("480")
    await act(async () => {
      keydown("Tab")
      keydown("ArrowLeft")
      keydown("End")
      keydown("Home")
      separator.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
      pointer("pointerdown", 700, 1)
    })
    expect(requestWidth.mock.calls).toEqual([[496], [600], [400], [400]])
    expect(setCapture).not.toHaveBeenCalled()
    await act(async () => pointer("pointerdown", 700))
    expect(setCapture).toHaveBeenCalledExactlyOnceWith(21)
    expect(document.body.style.userSelect).toBe("none")
    expect(document.body.dataset.panelResizing).toBe("true")
    await act(async () => {
      pointer("pointermove", 680)
      pointer("pointermove", 200)
      pointer("pointercancel", 200)
      pointer("pointermove", 650)
    })
    expect(requestWidth.mock.calls.slice(4)).toEqual([[520], [600]])
    expect(document.body.style.userSelect).toBe("text")
    expect(document.body.dataset.panelResizing).toBeUndefined()
    await act(async () => pointer("pointerdown", 700))
  } finally {
    await act(async () => root.unmount())
    host.remove()
    geometry.mockRestore()
  }
  expect(document.body.style.userSelect).toBe("text")
  document.body.style.userSelect = oldUserSelect
  expect(document.body.dataset.panelResizing).toBeUndefined()
})
