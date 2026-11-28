// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FileEditAction } from "@/lib/novel/agent-parser"
import { FileEditPreview } from "./file-edit-preview"

const first = { filePath: "第一章.md", search: "雾气散开\n城门紧闭", replace: "雾气渐浓" }
const second = { filePath: "第二章.md", search: "夜色沉沉", replace: "天快亮了" }
const third = { filePath: "第三章.md", search: "脚步声远了", replace: "脚步声停了" }

let host: HTMLDivElement
let root: Root

function button(label: string, within: ParentNode = host) {
  const match = [...within.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)
  if (!match) throw new Error(`找不到按钮：${label}`)
  return match
}

function actionButton(file: string, icon: "pencil" | "x") {
  const match = button(file).parentElement?.querySelector<HTMLButtonElement>(`button:has(.lucide-${icon})`)
  if (!match) throw new Error(`找不到文件操作：${file}`)
  return match
}

async function click(element: HTMLElement) {
  await act(async () => element.click())
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe("文件修改预览", () => {
  it("展开差异，编辑替换内容后只应用选中的文件", async () => {
    const apply = vi.fn(async (edits: FileEditAction[]) => edits.map(({ filePath }) => ({ filePath, success: true })))
    await act(async () => root.render(<FileEditPreview edits={[first, second]} onApply={apply} onDismiss={vi.fn()} />))
    await click(button(first.filePath))
    expect(host.textContent).toContain("-城门紧闭")
    expect(host.textContent).toContain("+雾气渐浓")

    await click(actionButton(first.filePath, "pencil"))
    await click(button("取消"))
    await click(actionButton(first.filePath, "pencil"))
    const input = host.querySelector("textarea")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "薄雾越过城门")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await click(button("确认"))
    await click(button("应用", button(first.filePath).parentElement!))

    expect(apply).toHaveBeenCalledExactlyOnceWith([{ ...first, replace: "薄雾越过城门" }])
    expect(host.textContent).toContain("+薄雾越过城门")
    expect(button(second.filePath)).toBeInstanceOf(HTMLButtonElement)
  })

  it("批量应用跳过已忽略项，并保留失败文件的错误信息", async () => {
    const apply = vi.fn(async () => [
      { filePath: first.filePath, success: true },
      { filePath: third.filePath, success: false, error: "原文已变动" },
    ])
    const dismiss = vi.fn()
    await act(async () => root.render(<FileEditPreview edits={[first, second, third]} onApply={apply} onDismiss={dismiss} />))
    await click(button("全部忽略"))
    expect(dismiss).toHaveBeenCalledOnce()
    await click(actionButton(second.filePath, "x"))
    expect(host.textContent).toContain("第二章.md (已忽略)")
    await click(button("全部应用 (2)"))

    expect(apply).toHaveBeenCalledExactlyOnceWith([first, third])
    expect(host.textContent).toContain("原文已变动")
    expect(host.textContent).toContain("✗ 第二章.md")
    await click(button("✓ 第一章.md"))
    expect(host.textContent).toContain("+雾气渐浓")
    await click(button("✓ 第一章.md"))
    expect(host.textContent).not.toContain("+雾气渐浓")
  })

  it("消息更新时保留已有修改状态，并清理已移除条目的展开状态", async () => {
    const apply = vi.fn()
    const dismiss = vi.fn()
    await act(async () => root.render(<FileEditPreview edits={[first, second]} onApply={apply} onDismiss={dismiss} applied />))
    await click(button("✓ 第二章.md"))
    expect(host.textContent).toContain("+天快亮了")
    await act(async () => root.render(<FileEditPreview edits={[first]} onApply={apply} onDismiss={dismiss} />))
    await act(async () => root.render(<FileEditPreview edits={[first, third]} onApply={apply} onDismiss={dismiss} />))

    expect(button("✓ 第一章.md")).toBeInstanceOf(HTMLButtonElement)
    expect(button(third.filePath)).toBeInstanceOf(HTMLButtonElement)
    expect(host.textContent).not.toContain("+脚步声停了")
    expect(apply).not.toHaveBeenCalled()
  })
})
