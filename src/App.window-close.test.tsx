// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { registerChapterSaveFlush } from "@/lib/chapter-save-flush"
import { registerPreCloseFlush } from "@/lib/pre-close-flush"
import { useChatStore } from "@/stores/chat-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import App from "./App"

const desktop = vi.hoisted(() => ({
  register: vi.fn(),
  unregister: vi.fn(),
  confirm: vi.fn(),
  destroy: vi.fn(),
  invoke: vi.fn(),
  flushApp: vi.fn(),
  saveChat: vi.fn(),
  saveReview: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: desktop.invoke,
}))
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(),
  listen: async () => () => undefined,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: desktop.register, destroy: desktop.destroy, setTitle: async () => undefined }),
}))
vi.mock("@/lib/platform", async (original) => ({
  ...await original<typeof import("@/lib/platform")>(), isTauri: () => true,
}))
vi.mock("@/lib/web-store", () => ({
  getStore: async () => ({
    get: async () => undefined, set: async () => undefined, save: async () => undefined,
  }),
  flushAppState: desktop.flushApp,
}))
vi.mock("@/lib/persist", async (original) => ({
  ...await original<typeof import("@/lib/persist")>(),
  saveChatHistory: desktop.saveChat,
  saveReviewItems: desktop.saveReview,
}))
vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(),
  readFile: async () => "",
  listDirectory: async () => [],
}))
vi.mock("@/components/uitest/models/model-draft-guard", async (original) => ({
  ...await original<typeof import("@/components/uitest/models/model-draft-guard")>(),
  confirmAppQuit: desktop.confirm,
}))
vi.mock("@/components/uitest/ui-test-shell", () => ({ UiTestShell: () => <main>书架</main> }))

const book = { id: "closing-book", name: "渡口", path: "/fixture/closing-book" }
type CloseHandler = (event: { preventDefault: () => void }) => Promise<void>
let root: Root
let host: HTMLDivElement
let close: CloseHandler
let unregisterFlushes: Array<() => void>

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  for (const mock of Object.values(desktop)) mock.mockReset()
  desktop.register.mockResolvedValue(desktop.unregister)
  desktop.invoke.mockImplementation(async (command: string) => command === "reserve_window_exit" ? true : null)
  desktop.confirm.mockResolvedValue(true)
  desktop.destroy.mockResolvedValue(undefined)
  desktop.flushApp.mockResolvedValue(undefined)
  desktop.saveChat.mockResolvedValue(undefined)
  desktop.saveReview.mockResolvedValue(undefined)
  useWikiStore.setState(useWikiStore.getInitialState())
  useChatStore.setState(useChatStore.getInitialState())
  useReviewStore.setState(useReviewStore.getInitialState())
  unregisterFlushes = []
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<App />))
  await vi.waitFor(async () => {
    await act(async () => {})
    expect(host.querySelector("main")?.textContent).toBe("书架")
    expect(desktop.register).toHaveBeenCalledOnce()
  })
  close = desktop.register.mock.calls[0][0] as CloseHandler
})

afterEach(async () => {
  await act(async () => root.unmount())
  for (const unregister of unregisterFlushes) unregister()
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("用户取消退出时保持窗口和未保存的内容", async () => {
  desktop.confirm.mockResolvedValueOnce(false)
  const pending = vi.fn()
  unregisterFlushes.push(registerChapterSaveFlush(pending))
  const preventDefault = vi.fn()
  await act(async () => close({ preventDefault }))
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(pending).not.toHaveBeenCalled()
  expect(desktop.flushApp).not.toHaveBeenCalled()
  expect(desktop.invoke).not.toHaveBeenCalledWith("reserve_window_exit")
  expect(desktop.destroy).not.toHaveBeenCalled()
})

it("等待排版、应用状态、正文、聊天和审查全部写完，再关闭窗口", async () => {
  await act(async () => {
    useWikiStore.setState({ project: book })
    const chat = useChatStore.getState()
    chat.createConversation()
    chat.addMessage("user", "保存渡口讨论")
    useReviewStore.getState().addItem({ type: "confirm", title: "核对章号", description: "下一章改在夜里", options: [] })
  })
  const order: string[] = []
  const entered = createDeferred()
  const finishChapter = createDeferred()
  unregisterFlushes.push(
    registerPreCloseFlush(() => { order.push("排版") }),
    registerChapterSaveFlush(async () => {
      order.push("正文")
      entered.resolve()
      await finishChapter.promise
    }),
  )
  desktop.flushApp.mockImplementation(async () => { order.push("应用配置") })
  desktop.saveChat.mockImplementation(async () => { order.push("聊天") })
  desktop.saveReview.mockImplementation(async () => { order.push("审查") })
  desktop.destroy.mockImplementation(async () => { order.push("关闭") })
  const first = close({ preventDefault: vi.fn() })
  await entered.promise
  await close({ preventDefault: vi.fn() })
  expect(order).toEqual(["排版", "应用配置", "正文"])
  expect(desktop.confirm).toHaveBeenCalledOnce()
  expect(desktop.destroy).not.toHaveBeenCalled()
  await act(async () => {
    finishChapter.resolve()
    await first
  })
  expect(order).toEqual(["排版", "应用配置", "正文", "聊天", "审查", "关闭"])
  const chat = useChatStore.getState()
  expect(desktop.saveChat).toHaveBeenCalledExactlyOnceWith(book.path, chat.conversations, chat.messages, chat.maxHistoryMessages, chat.runStates)
  expect(desktop.saveReview).toHaveBeenCalledExactlyOnceWith(book.path, useReviewStore.getState().items)
  expect(desktop.invoke).toHaveBeenCalledWith("reserve_window_exit")
})

it("原生迁移阻止退出时可重试，窗口销毁失败时释放退出锁", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  let reserved = false
  desktop.invoke.mockImplementation(async (command: string) => {
    if (command === "reserve_window_exit") return reserved
    return null
  })
  const preventDefault = vi.fn()
  await act(async () => close({ preventDefault }))
  expect(desktop.destroy).not.toHaveBeenCalled()
  reserved = true
  desktop.destroy.mockRejectedValueOnce(new Error("窗口仍有系统对话框"))
  await act(async () => close({ preventDefault }))
  expect(desktop.invoke).toHaveBeenCalledWith("cancel_window_exit")
  expect(errors).toHaveBeenCalledWith("关闭窗口失败:", expect.any(Error))
  await act(async () => close({ preventDefault }))
  expect(desktop.destroy).toHaveBeenCalledTimes(2)
  expect(preventDefault).toHaveBeenCalledTimes(3)
})
