// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { outlineConversationRunRegistry } from "@/lib/conversation-run-registry"
import { saveOutlineWorkflowMode } from "@/lib/project-store"
import { useOutlineChatStore, type OutlineChatConversation } from "@/stores/outline-chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { OutlineChatPanel } from "./outline-chat-panel"

vi.mock("@/lib/project-store", async (original) => ({
  ...await original<typeof import("@/lib/project-store")>(),
  saveOutlineWorkflowMode: vi.fn(async () => undefined),
}))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const historyLabel = "大纲会话历史"
const clearLabel = "一键清理会话历史"
const menuSelector = '[data-ui-ai-menu="history"]'
let host: HTMLDivElement
let root: Root
let run: AbortController

function conversation(id: string, title: string, updatedAt: number): OutlineChatConversation {
  return {
    id, title, createdAt: updatedAt, updatedAt,
    messages: [{ id: `message-${id}`, role: "user", content: `${title}里的写作问题`, timestamp: updatedAt }],
  }
}

function labelled(label: string, scope: ParentNode = document): HTMLButtonElement {
  const button = scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  if (!button) throw new Error(`未渲染按钮 ${label}`)
  return button
}

async function click(button: HTMLButtonElement) {
  await act(async () => button.click())
}

async function openMenu(label: string) {
  await click(labelled(label, host))
  await act(async () => window.dispatchEvent(new Event("resize")))
}

function confirmDialogButton(kind: "cancel" | "confirm"): HTMLButtonElement {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
  expect(buttons).toHaveLength(2)
  return buttons[kind === "cancel" ? 0 : 1]
}

beforeEach(async () => {
  vi.mocked(saveOutlineWorkflowMode).mockClear()
  useWikiStore.setState(useWikiStore.getInitialState())
  useOutlineChatStore.setState(useOutlineChatStore.getInitialState())
  const now = Date.now()
  useOutlineChatStore.setState({
    loaded: true, activeConversationId: "current",
    conversations: [
      conversation("current", "当前会话", now),
      conversation("working", "正在写的会话", now - 48 * 60 * 60 * 1000),
      conversation("old", "待清理的旧会话", now - 72 * 60 * 60 * 1000),
    ],
  })
  run = new AbortController()
  expect(useOutlineChatStore.getState().startConversationRun("working", "run-fixture")).toBe(true)
  outlineConversationRunRegistry.register("working", run)
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => root.render(<OutlineChatPanel onClose={vi.fn()} />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  outlineConversationRunRegistry.remove("working", run)
})

it("历史菜单支持切换到旧会话，并可用 Escape 或点击菜单外关闭", async () => {
  await openMenu(historyLabel)
  const menu = document.querySelector(menuSelector)!
  expect(menu.textContent).toContain("全部会话 3 条")
  expect(menu.textContent).toContain("正在写的会话")
  await click(menu.querySelector<HTMLButtonElement>('button[title="待清理的旧会话"]')!)
  expect(useOutlineChatStore.getState().activeConversationId).toBe("old")
  expect(host.textContent).toContain("待清理的旧会话里的写作问题")
  expect(document.querySelector(menuSelector)).toBeNull()

  await openMenu(historyLabel)
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
  expect(labelled(historyLabel, host).getAttribute("aria-expanded")).toBe("false")
  await openMenu(historyLabel)
  await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
  expect(document.querySelector(menuSelector)).toBeNull()
})

it("清理旧会话前请求确认，确认后保留当前会话和运行中的会话", async () => {
  await openMenu(historyLabel)
  await click(labelled(clearLabel, document.querySelector(menuSelector)!))
  expect(useOutlineChatStore.getState().conversations).toHaveLength(3)
  await click(confirmDialogButton("cancel"))
  expect(useOutlineChatStore.getState().conversations).toHaveLength(3)

  await openMenu(historyLabel)
  await click(labelled(clearLabel, document.querySelector(menuSelector)!))
  await click(confirmDialogButton("confirm"))
  const state = useOutlineChatStore.getState()
  expect(state.conversations.map(({ id }) => id)).toEqual(["current", "working"])
  expect(state.activeConversationId).toBe("current")
  expect(state.runStates.working?.status).toBe("running")
  expect(run.signal.aborted).toBe(false)
})

it("删除运行中的大纲会话需确认，并终止对应任务", async () => {
  await openMenu(historyLabel)
  await click(labelled("删除大纲会话：正在写的会话", document.querySelector(menuSelector)!))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("停止并删除会话")
  await click(confirmDialogButton("cancel"))
  expect(run.signal.aborted).toBe(false)

  const menu = document.querySelector(menuSelector)
  if (!menu) await openMenu(historyLabel)
  await click(labelled("删除大纲会话：正在写的会话", document.querySelector(menuSelector)!))
  await click(confirmDialogButton("confirm"))
  expect(run.signal.aborted).toBe(true)
  expect(useOutlineChatStore.getState().conversations.map(({ id }) => id)).toEqual(["current", "old"])
  expect(useOutlineChatStore.getState().runStates.working).toBeUndefined()
})

it("从执行模式菜单选中共创后保存，并在重新打开时标记当前选择", async () => {
  const mode = "AI 大纲执行模式"
  await openMenu(mode)
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('[data-ui-ai-menu="mode"] [role="option"]')]
  expect(options().find(item => item.getAttribute("aria-selected") === "true")?.textContent).toContain("标准")
  await click(options().find(item => item.textContent?.startsWith("共创"))!)
  expect(useWikiStore.getState().outlineWorkflowMode).toBe("discuss")
  expect(saveOutlineWorkflowMode).toHaveBeenCalledExactlyOnceWith("discuss")
  expect(labelled(mode, host).getAttribute("aria-expanded")).toBe("false")
  expect(labelled(mode, host).textContent).toContain("共创")
  await openMenu(mode)
  expect(options().find(item => item.getAttribute("aria-selected") === "true")?.textContent).toContain("共创")
})
