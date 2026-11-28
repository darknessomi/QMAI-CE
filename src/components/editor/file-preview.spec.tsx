// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { FilePreview } from "./file-preview"
import { WikiReader } from "./wiki-reader"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true

const SOURCE = "<!DOCTYPE html><html><head></head><body>原文</body></html>"
const native = vi.hoisted(() => ({ isTauri: vi.fn(), convertFileSrc: vi.fn() }))
vi.mock("@/lib/platform", async (original) => ({
  ...await original<typeof import("@/lib/platform")>(), isTauri: native.isTauri,
}))
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), convertFileSrc: native.convertFileSrc,
}))

describe("文件预览", () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
    document.documentElement.dataset.uiTestSkin = "dark"
    native.isTauri.mockReset().mockReturnValue(false)
    native.convertFileSrc.mockReset().mockImplementation((path: string) => `asset://fixture${path}`)
    useWikiStore.setState(useWikiStore.getInitialState())
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    delete document.documentElement.dataset.uiTestSkin
    vi.restoreAllMocks()
  })

  it("预览 iframe 带当前皮肤，源码框保持未注入的原文", async () => {
    await act(async () => {
      root.render(<FilePreview filePath="outline.html" textContent={SOURCE} />)
    })

    const iframe = host.querySelector("iframe") as HTMLIFrameElement
    expect(iframe).not.toBeNull()
    expect(iframe.srcdoc).toContain("qmai-document-appearance")
    expect(iframe.srcdoc).toContain("#222f2a")
    expect(iframe.srcdoc).toContain("原文")
    expect(iframe.className).toContain("bg-transparent")

    const sourceButton = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("源码"),
    ) as HTMLButtonElement
    await act(async () => {
      sourceButton.click()
    })

    const textarea = host.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea.value).toBe(SOURCE)
    expect(textarea.value).not.toContain("qmai-document-appearance")
  })

  it("文本预览和阅读页将旧 Mermaid 内容显示为代码块", async () => {
    const markdown = ["```mermaid", "flowchart LR", "A --> B", "```", "", "```text", "普通代码", "```"].join("\n")
    await act(async () => {
      root.render(
        <>
          <FilePreview filePath="outline.txt" textContent={markdown} />
          <WikiReader body={markdown} />
        </>,
      )
    })

    const codeBlocks = [...host.querySelectorAll("pre > code")]
    expect(codeBlocks.map((block) => block.textContent?.trim())).toEqual([
      "flowchart LR\nA --> B", "普通代码", "flowchart LR\nA --> B", "普通代码",
    ])
  })

  it("HTML 保存失败时保留源码，重试写入原始内容，切文件清除旧编辑状态", async () => {
    const save = vi.fn<(source: string) => Promise<void>>().mockRejectedValueOnce(new Error("文件写入失败")).mockResolvedValue(undefined)
    const click = async (label: string) => {
      const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!
      await act(async () => button.click())
      return button
    }
    await act(async () => root.render(<FilePreview filePath="outline.html" textContent={SOURCE} onSave={save} />))
    expect((await click("保存")).disabled).toBe(true)
    await click("源码")
    const draft = SOURCE.replace("原文", "新版正文")
    const input = host.querySelector("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, draft)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click("保存")
    expect(host.textContent).toContain("保存失败，请重试")
    expect(input.value).toBe(draft)
    const saveButton = await click("保存")
    expect(saveButton.disabled).toBe(true)
    expect(save.mock.calls).toEqual([[draft], [draft]])
    expect(host.textContent).toContain("已保存")
    await click("预览")
    expect(host.querySelector("iframe")?.srcdoc).toContain("新版正文")
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-same-origin")

    await act(async () => root.render(<FilePreview filePath="other.htm" textContent={SOURCE} onSave={save} />))
    await click("源码")
    expect(host.querySelector("textarea")?.value).toBe(SOURCE)
    expect(host.textContent).not.toContain("已保存")
  })

  it.each([["图示.png", "img"], ["片段.mp4", "video"], ["朗读.mp3", "audio"]])("加载媒体 %s 时采用当前平台资源地址", async (name, tag) => {
    const filePath = `/project/${name}`
    await act(async () => root.render(<FilePreview filePath={filePath} textContent="" />))
    expect(host.querySelector(tag)?.getAttribute("src")).toBe(filePath)
    native.isTauri.mockReturnValue(true)
    const nativePath = `/another-book/${name}`
    await act(async () => root.render(<FilePreview filePath={nativePath} textContent="" />))
    await expect.poll(async () => {
      await act(async () => {})
      return host.querySelector(tag)?.getAttribute("src")
    }).toBe(`asset://fixture${nativePath}`)
    expect(host.textContent).toContain(nativePath)
  })

  it.each(["notes.json", "example.ts"])("按原文显示代码和数据文件 %s", async (filePath) => {
    const source = '<元素> & "原始数据"'
    await act(async () => root.render(<FilePreview filePath={filePath} textContent={source} />))
    expect(host.querySelector("pre")?.textContent).toBe(source)
  })

  it("从引用定位到预览内的图片，表格保持可读结构", async () => {
    const source = ["![渡口](harbor.png)", "", "| 站点 | 状态 |", "| --- | --- |", "| 渡口 | 停航 |"].join("\n")
    await act(async () => root.render(<FilePreview filePath="notes.txt" textContent={source} />))
    const scroll = vi.fn()
    const original = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "scrollIntoView")
    Object.defineProperty(HTMLImageElement.prototype, "scrollIntoView", { configurable: true, value: scroll })
    try {
      expect(host.querySelector('img[alt="渡口"]')?.getAttribute("data-mdsrc")).toBe("harbor.png")

      await act(async () => useWikiStore.getState().setPendingScrollImageSrc("harbor.png"))
      expect(scroll).toHaveBeenCalledWith({ behavior: "auto", block: "center" })
      expect(useWikiStore.getState().pendingScrollImageSrc).toBeNull()

      await act(async () => useWikiStore.getState().setPendingScrollImageSrc("missing.png"))
      expect(useWikiStore.getState().pendingScrollImageSrc).toBeNull()
      expect(scroll).toHaveBeenCalledTimes(1)
      expect([...host.querySelectorAll("thead th")].map(cell => cell.textContent)).toEqual(["站点", "状态"])
      expect([...host.querySelectorAll("tbody td")].map(cell => cell.textContent)).toEqual(["渡口", "停航"])
    } finally {
      if (original) Object.defineProperty(HTMLImageElement.prototype, "scrollIntoView", original)
      else Reflect.deleteProperty(HTMLImageElement.prototype, "scrollIntoView")
    }
  })

  it.each(["附件.pdf", "归档.unknown"])("为暂不支持的 %s 展示文件基本信息", async (filePath) => {
    await act(async () => root.render(<FilePreview filePath={`/project/${filePath}`} textContent="" />))
    expect(host.textContent).toContain("暂不支持预览该类型文件")
    expect(host.textContent).toContain(`/project/${filePath}`)
  })
})
