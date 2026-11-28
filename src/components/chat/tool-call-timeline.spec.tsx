// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ToolCallTimeline } from "./tool-call-timeline"
import type { AgentRunRecord } from "@/lib/agent/types"

type Call = AgentRunRecord["toolCalls"][number]
const calls: Call[] = [
  {
    id: "read", name: "read_outline", params: { name: "海港设定" },
    result: "原文记录潮位。", status: "done", startedAt: 1, finishedAt: 2,
  },
  {
    id: "failure", name: "read_chapter", params: { name: "第一章" },
    result: "原稿不可读", status: "error", startedAt: 2, finishedAt: 3,
  },
  {
    id: "write", name: "write_outline_node", params: { outlineName: "渡船安排", nodeTitle: "夜航" },
    result: "等候批准", preview: "夜间停航。", status: "approval_required", startedAt: 3, finishedAt: 4,
  },
  {
    id: "skill", name: "apply_skill", params: { skillName: "简练" },
    result: "已准备", status: "cancelled", startedAt: 4, finishedAt: 5,
  },
  {
    id: "context", name: "load_context", params: { chapterNumber: 1 },
    result: "加载中", status: "running", startedAt: 5, finishedAt: 0,
  },
]
let host: HTMLDivElement
let root: Root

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

function getButton(label: string) {
  const found = [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === label)
  if (!found) throw new Error(`未找到「${label}」`)
  return found
}

function card(tool: string) {
  const found = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(item => item.textContent?.includes(tool))
  if (!found) throw new Error(`找不到工具 ${tool}`)
  return found
}

async function click(target: string | HTMLButtonElement) {
  await act(async () => (typeof target === "string" ? getButton(target) : target).click())
}

it("按错误、类别和结果关键词过滤工具，可恢复全部记录", async () => {
  await act(async () => root.render(<ToolCallTimeline toolCalls={calls} />))
  expect(host.textContent).toContain("(5/5)")
  expect(host.textContent).toContain("1 错误")
  await click("过滤")
  await click("只看错误")
  expect(host.textContent).toContain("(1/5)")
  expect(host.textContent).toContain("read_chapter")
  expect(host.textContent).not.toContain("load_context")
  await click("只看错误")
  await click("虚拟")
  expect(host.textContent).toContain("加载小说上下文（第1章）")
  expect(host.textContent).not.toContain("read_chapter")
  await click("全部")
  const search = host.querySelector<HTMLInputElement>('input[placeholder^="搜索工具名称"]')!
  const enter = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value)
      search.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  await enter("潮位")
  expect(host.textContent).toContain("(1/5)")
  expect(host.textContent).toContain("read_outline")
  await enter("没有此结果")
  expect(host.textContent).toContain("没有匹配的工具调用")
  await enter("")
  expect(host.textContent).toContain("(5/5)")
})

it("全部折叠与展开按过滤后展示的卡片状态切换", async () => {
  await act(async () => root.render(<ToolCallTimeline toolCalls={calls} />))
  await click("过滤")
  await click("写入")
  const write = card("write_outline_node")
  await click(write)
  expect(write.getAttribute("aria-expanded")).toBe("true")
  expect(host.textContent).toContain("拟写入内容预览")
  await click("全部折叠")
  expect(write.getAttribute("aria-expanded")).toBe("false")
  expect(host.textContent).not.toContain("夜间停航。")
  await click("全部展开")
  expect(write.getAttribute("aria-expanded")).toBe("true")
})

it("拟写入内容可预览，确认或放弃都交给上层处理", async () => {
  const confirm = vi.fn()
  const reject = vi.fn()
  await act(async () => root.render(
    <ToolCallTimeline toolCalls={calls} onConfirmSave={confirm} onReject={reject} />,
  ))
  await click(card("write_outline_node"))
  expect(host.textContent).toContain("夜间停航。")
  await click("确认保存")
  await click("放弃")
  expect(confirm).toHaveBeenCalledExactlyOnceWith(calls[2])
  expect(reject).toHaveBeenCalledExactlyOnceWith(calls[2])
  expect(card("write_outline_node").getAttribute("aria-expanded")).toBe("true")
})
