// @vitest-environment jsdom

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import * as fs from "@/commands/fs"
import i18n from "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import { createTempProject, readFileRaw, realFs } from "@/test-helpers/fs-temp"
import { OutlineCreatorDialog } from "./outline-editor"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

const source = readFileSync(resolve(__dirname, "outline-editor.tsx"), "utf8")

describe("OutlineCreatorDialog", () => {
  it("不保留非 AI 大纲对话式的大纲生成入口", () => {
    expect(source).not.toContain("streamChat")
    expect(source).not.toContain("PROMPTS.outlineGeneration")
    expect(source).not.toContain("novel.outline.useAi")
    expect(source).not.toContain("createWithAi")
    expect(source).not.toContain("setUseAi")
  })

  it("新建卷纲时保留标题，能从创建及质量检查失败中重试", async () => {
    const project = await createTempProject("outline-creator")
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    const initialState = useWikiStore.getState()
    useWikiStore.setState({ project: { id: "outline-creator", name: "渡口", path: project.path } })
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    const delayed = createDeferred<string>()
    const writes = vi.spyOn(fs, "writeFile").mockRejectedValueOnce(new Error("目录暂不可写"))
    const reads = vi.spyOn(fs, "readFile").mockRejectedValueOnce(new Error("无法读取新卷纲"))
      .mockReturnValueOnce(delayed.promise)
    function Harness() {
      const [open, setOpen] = useState(true)
      return <><button type="button" onClick={() => setOpen(true)}>打开大纲表单</button><OutlineCreatorDialog open={open} onOpenChange={setOpen} /></>
    }
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
    const button = (label: string, within: ParentNode = dialog()) => [...within.querySelectorAll("button")].find(item => item.textContent?.trim() === label)!
    const setInput = (element: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
      element.dispatchEvent(new Event("input", { bubbles: true }))
    }
    try {
      await act(async () => root.render(<Harness />))
      const create = button(i18n.t("novel.outline.create"))
      expect(create.disabled).toBe(true)
      await act(async () => {
        const select = dialog().querySelector("select")!
        select.value = "volume-outline"
        select.dispatchEvent(new Event("change", { bubbles: true }))
      })
      const title = dialog().querySelector<HTMLInputElement>('input[type="text"]')!
      await act(async () => {
        setInput(title, " 东岸 / 渡口 ")
        setInput(dialog().querySelector<HTMLInputElement>('input[type="number"]')!, "2")
      })
      await act(async () => create.click())
      await expect.poll(async () => {
        await act(async () => {})
        return dialog().textContent
      }).toContain("目录暂不可写")
      expect(title.value).toBe(" 东岸 / 渡口 ")
      expect(useWikiStore.getState().dataVersion).toBe(initialState.dataVersion)

      await act(async () => {
        create.click()
        await expect.poll(() => useWikiStore.getState().dataVersion).toBe(initialState.dataVersion + 1)
      })
      const path = `${project.path}/wiki/outlines/volume-2-东岸---渡口.md`
      expect(writes).toHaveBeenLastCalledWith(path, expect.stringContaining("# 东岸 / 渡口"))
      expect(await readFileRaw(path)).toContain("# 东岸 / 渡口")
      await act(async () => button("检查大纲质量").click())
      expect(dialog().textContent).toContain("无法读取新卷纲")
      await act(async () => button("检查大纲质量").click())
      expect(dialog().textContent).toContain("正在检查大纲质量")
      await act(async () => delayed.resolve(await realFs.readFile(path)))
      expect(dialog().textContent).toContain("检查结果")
      expect(dialog().textContent).toContain("章节定位分布")
      expect(reads).toHaveBeenCalledWith(path)

      await act(async () => button(i18n.t("project.cancel")).click())
      expect(dialog()).toBeNull()
      await act(async () => button("打开大纲表单", container).click())
      expect(dialog().querySelector("select")?.value).toBe("story-outline")
      expect(dialog().querySelector("input")?.value).toBe("")
      expect(button(i18n.t("novel.outline.create")).disabled).toBe(true)
    } finally {
      delayed.resolve("")
      await act(async () => root.unmount())
      container.remove()
      useWikiStore.setState(initialState)
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      await project.cleanup()
    }
  })
})
