// @vitest-environment jsdom

import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { formatChapterWriting } from "@/lib/chapter-formatting"
import { supportsFieldSizingContent, WikiEditor } from "./wiki-editor"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

async function nextFrame() {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve())
  })
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
  setter?.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("WikiEditor immersive writing", () => {
  it("prevents the writing textarea from creating a second scrollbar", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    act(() => {
      root.render(
        <WikiEditor
          content={"# 第1章\n\n这是一段正文。"}
          onSave={() => {}}
          immersiveWriting
        />,
      )
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    expect(textarea?.className).toContain("overflow-hidden")

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("prefers CSS field-sizing when supported, otherwise keeps JS height sizing", () => {
    const originalSupports = globalThis.CSS?.supports
    const cssStub = {
      supports: (property: string, value?: string) =>
        property === "field-sizing" && value === "content",
    }
    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: cssStub,
    })
    expect(supportsFieldSizingContent()).toBe(true)

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    act(() => {
      root.render(
        <WikiEditor
          content={"# 第1章\n\n这是一段正文。"}
          onSave={() => {}}
          immersiveWriting
        />,
      )
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    // `field-sizing` (camelCase: fieldSizing) is not in TypeScript's DOM lib yet, so read the
    // property through the typed CSSStyleDeclaration API instead of the untyped camelCase accessor.
    expect(textarea?.style.getPropertyValue("field-sizing")).toBe("content")

    act(() => root.unmount())
    document.body.removeChild(container)

    Object.defineProperty(globalThis, "CSS", {
      configurable: true,
      writable: true,
      value: {
        supports: () => false,
      },
    })
    expect(supportsFieldSizingContent()).toBe(false)

    const fallbackContainer = document.createElement("div")
    document.body.appendChild(fallbackContainer)
    const fallbackRoot = createRoot(fallbackContainer)

    act(() => {
      fallbackRoot.render(
        <WikiEditor
          content={"# 第1章\n\n这是一段正文。"}
          onSave={() => {}}
          immersiveWriting
        />,
      )
    })

    const fallbackTextarea = fallbackContainer.querySelector("textarea")
    expect(fallbackTextarea).not.toBeNull()
    expect(fallbackTextarea?.style.getPropertyValue("field-sizing")).toBe("")

    act(() => fallbackRoot.unmount())
    document.body.removeChild(fallbackContainer)

    if (originalSupports) {
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        writable: true,
        value: { supports: originalSupports },
      })
    } else {
      // jsdom may not define CSS.supports
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        writable: true,
        value: undefined,
      })
    }
  })

  it("keeps typing on the inserted line after the parent normalizes chapter content", async () => {
    function ControlledEditor() {
      const [content, setContent] = useState("# 第4章\n\n这个是怎么回事呢?")
      return (
        <WikiEditor
          content={content}
          onSave={(markdown) => setContent(formatChapterWriting(markdown))}
          immersiveWriting
        />
      )
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<ControlledEditor />)
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")

    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)

    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
      await nextFrame()
    })

    const insertedLineStart = textarea.value.lastIndexOf("\n") + 1
    expect(insertedLineStart).toBeGreaterThan(0)

    await act(async () => {
      const caret = textarea.selectionStart
      setTextareaValue(textarea, `${textarea.value.slice(0, caret)}雄${textarea.value.slice(textarea.selectionEnd)}`)
      await nextFrame()
    })

    const lines = textarea.value.split("\n")
    expect(lines[0]).toBe("这个是怎么回事呢?")
    expect(lines[lines.length - 1]).toContain("雄")
    expect(textarea.selectionStart).toBeGreaterThan(insertedLineStart)

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("opens find bar on Cmd+F and selects matching text", async () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <WikiEditor
          content={"# 第1章\n\n这是一段正文，正文里有重复正文。"}
          onSave={() => {}}
          immersiveWriting
        />,
      )
      await nextFrame()
    })

    const textarea = container.querySelector("textarea")
    expect(textarea).not.toBeNull()
    if (!textarea) throw new Error("textarea not found")

    textarea.focus()

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", {
        key: "f",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }))
      await nextFrame()
    })

    const findInput = container.querySelector("[data-find-bar='true'] input")
    expect(findInput).not.toBeNull()

    await act(async () => {
      const input = findInput as HTMLInputElement
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
      setter?.call(input, "正文")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new Event("change", { bubbles: true }))
      await nextFrame()
      await nextFrame()
    })

    expect(container.querySelector("[data-find-highlight-active='true']")?.textContent).toBe("正文")

    act(() => root.unmount())
    document.body.removeChild(container)
  })

  it("右键替换支持回绕查找、单处替换和按字面全量替换", async () => {
    const host = document.body.appendChild(document.createElement("div"))
    const root = createRoot(host)
    const save = vi.fn()
    const heading = "# 渡口"
    const body = "a.b 到岸，acb 离开，A.B 停泊，a.b 再航。"

    try {
      await act(async () => root.render(<WikiEditor content={`${heading}\n\n${body}`} onSave={save} immersiveWriting />))
      const textarea = host.querySelector("textarea")!
      await act(async () => {
        textarea.setSelectionRange(0, 3)
        textarea.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
      })
      const menu = host.querySelector('[role="menu"]')!
      await act(async () => [...menu.querySelectorAll("button")].find(button => button.textContent === "替换")!.click())
      const bar = host.querySelector("[data-find-bar]")!
      const search = bar.querySelector<HTMLInputElement>('[aria-label="查找正文"]')!
      const replacement = bar.querySelector<HTMLInputElement>('[aria-label="替换内容"]')!
      expect(search.value).toBe("a.b")
      expect(bar.textContent).toContain("1/3")
      await act(async () => {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }))
        await nextFrame()
      })
      expect(textarea.selectionStart).toBe(body.lastIndexOf("a.b"))
      await act(async () => {
        bar.querySelector<HTMLButtonElement>('[aria-label="下一条"]')!.click()
        await nextFrame()
      })
      expect(textarea.selectionStart).toBe(0)

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(replacement, "西岸")
        replacement.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await act(async () => [...bar.querySelectorAll("button")].find(button => button.textContent === "替换")!.click())
      expect(textarea.value).toBe("西岸 到岸，acb 离开，A.B 停泊，a.b 再航。")
      await act(async () => [...bar.querySelectorAll("button")].find(button => button.textContent === "全部")!.click())
      expect(textarea.value).toBe("西岸 到岸，acb 离开，西岸 停泊，西岸 再航。")
      expect(save).toHaveBeenLastCalledWith(`${heading}\n\n${textarea.value}`)
      expect(bar.textContent).toContain("未找到")

      await act(async () => {
        search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
        await nextFrame()
      })
      expect(host.querySelector("[data-find-bar]")).toBeNull()
      expect(document.activeElement).toBe(textarea)
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it("编辑器定位审稿命中的原文，找不到时也消费定位请求", async () => {
    const host = document.body.appendChild(document.createElement("div"))
    const root = createRoot(host)
    const onHighlightHandled = vi.fn()
    const save = vi.fn()
    const body = "河水暴涨。船队改向东岸，守桥人准备绳索。"
    const target = "船队改向东岸"
    const render = (text: string, nonce: number) => root.render(
      <WikiEditor
        content={`# 第1章\n\n${body}`} onSave={save} immersiveWriting
        highlightRequest={{ path: "/fixture/chapter.md", text, nonce }}
        onHighlightHandled={onHighlightHandled}
      />,
    )
    try {
      await act(async () => render(`  ${target}  `, 1))
      await act(async () => nextFrame())
      const textarea = host.querySelector("textarea")!
      expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(target)
      expect(document.activeElement).toBe(textarea)
      expect(onHighlightHandled).toHaveBeenCalledTimes(1)
      await act(async () => render("已经删除的片段", 2))
      await act(async () => render("  ", 3))
      expect(onHighlightHandled).toHaveBeenCalledTimes(3)
      expect(textarea.value).toBe(body)
      expect(save).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
