// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UserMemorySection } from "./user-memory-section"
import { loadGlobalUserMemoryConfig } from "@/lib/user-memory/store"
import { addManualUserMemoryRule, saveGlobalUserMemoryConfig } from "@/lib/user-memory/store"

// React 19 需要 IS_REACT_ACT_ENVIRONMENT 才能让 act(...) 正常工作且无警告
;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe("UserMemorySection", () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    window.localStorage.clear()
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.restoreAllMocks()
  })

  it("显示三个开关和记忆列表入口", async () => {
    await act(async () => root.render(<UserMemorySection />))

    expect(document.body.textContent).toContain("全局用户记忆")
    expect(document.body.textContent).toContain("启用全局记忆")
    expect(document.body.textContent).toContain("自动学习")
    expect(document.body.textContent).toContain("自动读取")
    expect(document.body.textContent).toContain("新增规则")
    expect(document.body.textContent).toContain("仅使用手动记忆")
    expect(document.body.textContent).toContain("导出记忆")
    expect(document.body.textContent).toContain("清空全部")
    expect(document.body.textContent).toContain("存储占用")
    expect(document.body.textContent).toContain("今日自动学习")
  })

  it("用户可以新增手动规则", async () => {
    await act(async () => root.render(<UserMemorySection />))
    const add = [...document.querySelectorAll("button")].find((button) => button.textContent?.includes("新增规则"))!
    await act(async () => add.click())
    const input = document.querySelector('[aria-label="规则内容"]') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, "回答时先给结论。")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const save = [...document.querySelectorAll("button")].find((button) => button.textContent === "保存规则")!
    await act(async () => save.click())

    expect(loadGlobalUserMemoryConfig().rules[0]?.rule).toBe("回答时先给结论。")
  })

  it("用户可以对单条规则标记有效", async () => {
    saveGlobalUserMemoryConfig(addManualUserMemoryRule(loadGlobalUserMemoryConfig(), {
      rule: "回答时先给结论。", category: "manual", surfaces: ["all"],
    }, 1))
    await act(async () => root.render(<UserMemorySection />))

    const positive = document.querySelector('[title="标记此规则有效"]') as HTMLButtonElement
    await act(async () => positive.click())

    expect(loadGlobalUserMemoryConfig().rules[0]?.positiveFeedback).toBe(1)
  })

  it("按分类搜索，编辑及禁用规则后按原 ID 持久化，删除前须确认", async () => {
    const original = addManualUserMemoryRule(loadGlobalUserMemoryConfig(), {
      rule: "对话优先保留作者措辞", category: "interaction_preference", surfaces: ["all"],
    }, 1)
    const originalId = original.rules[0].id
    saveGlobalUserMemoryConfig(addManualUserMemoryRule(original, {
      rule: "记录出处时标明页码", category: "format_preference", surfaces: ["all"],
    }, 2))
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true)
    await act(async () => root.render(<UserMemorySection />))
    const filter = host.querySelector<HTMLSelectElement>('[aria-label="筛选记忆分类"]')!
    await act(async () => {
      filter.value = "interaction_preference"
      filter.dispatchEvent(new Event("change", { bubbles: true }))
    })
    expect(host.textContent).toContain("对话优先保留作者措辞")
    expect(host.textContent).not.toContain("记录出处时标明页码")

    const query = host.querySelector<HTMLInputElement>('[aria-label="搜索用户记忆"]')!
    const fill = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
      const type = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
      Object.getOwnPropertyDescriptor(type.prototype, "value")!.set!.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }
    await act(async () => fill(query, "页码"))
    expect(host.textContent).toContain("暂无符合条件的用户记忆")
    await act(async () => fill(query, "作者"))
    expect(host.textContent).toContain("对话优先保留作者措辞")
    await act(async () => host.querySelector<HTMLButtonElement>('[title="编辑规则"]')!.click())
    const draft = document.querySelector<HTMLTextAreaElement>('[aria-label="规则内容"]')!
    expect(draft.value).toBe("对话优先保留作者措辞")
    const label = "保留作者措辞与停顿"
    await act(async () => fill(draft, label))
    await act(async () => [...document.querySelectorAll("button")].find(item => item.textContent === "保存规则")!.click())
    expect(loadGlobalUserMemoryConfig().rules.find(item => item.id === originalId)?.rule).toBe(label)

    const ruleSwitch = host.querySelector<HTMLInputElement>(`[aria-label="启用 ${label}"]`)!
    await act(async () => ruleSwitch.click())
    expect(loadGlobalUserMemoryConfig().rules.find(item => item.id === originalId)?.enabled).toBe(false)
    await act(async () => host.querySelector<HTMLButtonElement>('[title="标记此规则无效"]')!.click())
    expect(loadGlobalUserMemoryConfig().rules.find(item => item.id === originalId)?.negativeFeedback).toBe(1)

    const remove = host.querySelector<HTMLButtonElement>('[title="删除规则"]')!
    await act(async () => remove.click())
    expect(loadGlobalUserMemoryConfig().rules).toHaveLength(2)
    await act(async () => remove.click())
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(loadGlobalUserMemoryConfig().rules.map(item => item.rule)).toEqual(["记录出处时标明页码"])
  })
})
