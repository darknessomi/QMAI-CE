import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useChatStore } from "@/stores/chat-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { flushQueuedReviewBeforeMigration, setupAutoSave, teardownAutoSave } from "./auto-save"

const fixture = vi.hoisted(() => ({
  frozen: false,
  desktop: true,
  saveReview: vi.fn(),
  saveChat: vi.fn(),
}))
vi.mock("./persist", () => ({ saveReviewItems: fixture.saveReview, saveChatHistory: fixture.saveChat }))
vi.mock("@/lib/platform", async (original) => ({
  ...await original<typeof import("@/lib/platform")>(), isTauri: () => fixture.desktop,
}))
vi.mock("./novel-migration", async (original) => ({
  ...await original<typeof import("./novel-migration")>(),
  getMigrationView: () => fixture.frozen ? { ioFrozen: true } : null,
}))

const project = { id: "autosave", path: "/fixture/autosave", name: "渡口" }
const review = { type: "confirm" as const, title: "核对船期", description: "最后一班", options: [] }

beforeEach(() => {
  vi.useFakeTimers()
  useChatStore.setState(useChatStore.getInitialState())
  useReviewStore.setState(useReviewStore.getInitialState())
  useWikiStore.setState({ project })
  fixture.frozen = false
  fixture.desktop = true
  fixture.saveChat.mockReset().mockResolvedValue(undefined)
  fixture.saveReview.mockReset().mockResolvedValue(undefined)
  setupAutoSave()
})

afterEach(() => {
  teardownAutoSave()
  vi.useRealTimers()
})

it("审查项变更合并成一次写盘，迁移前只刷仍在等待的变更", async () => {
  await flushQueuedReviewBeforeMigration(project.path)
  expect(fixture.saveReview).not.toHaveBeenCalled()
  const store = useReviewStore.getState()
  store.addItem(review)
  await vi.advanceTimersByTimeAsync(500)
  store.addItem({ ...review, title: "核对潮位" })
  await vi.advanceTimersByTimeAsync(500)
  expect(fixture.saveReview).not.toHaveBeenCalled()

  await flushQueuedReviewBeforeMigration(project.path)
  expect(fixture.saveReview).toHaveBeenCalledExactlyOnceWith(project.path, useReviewStore.getState().items)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(fixture.saveReview).toHaveBeenCalledOnce()
})

it("会话在防抖期间开始流式生成后，完成时再保存最终消息", async () => {
  const chat = useChatStore.getState()
  const id = chat.createConversation()
  chat.addMessage("user", "整理航运规则")
  await vi.advanceTimersByTimeAsync(1_000)
  chat.startStreaming(id)
  chat.appendStreamToken("夜间", id)
  await vi.advanceTimersByTimeAsync(31_000)
  expect(fixture.saveChat).not.toHaveBeenCalled()
  chat.finalizeStream("夜间停航。", undefined, id)
  await vi.advanceTimersByTimeAsync(2_000)
  const state = useChatStore.getState()
  expect(fixture.saveChat).toHaveBeenCalledExactlyOnceWith(project.path, state.conversations, state.messages, 20, {})
  expect(state.messages.at(-1)?.content).toBe("夜间停航。")
})

it("迁移冻结时保留现有磁盘内容，解冻后定期保存聊天历史", async () => {
  const chat = useChatStore.getState()
  chat.createConversation()
  chat.addMessage("user", "留下渡船记录")
  useReviewStore.getState().addItem(review)
  fixture.frozen = true
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fixture.saveChat).not.toHaveBeenCalled()
  expect(fixture.saveReview).not.toHaveBeenCalled()
  fixture.frozen = false
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fixture.saveChat).toHaveBeenCalledOnce()
  expect(fixture.saveChat.mock.calls[0][0]).toBe(project.path)
})

it("卸载清理监听与定时器，重新挂载后可继续保存", async () => {
  const chat = useChatStore.getState()
  chat.createConversation()
  useReviewStore.getState().addItem(review)
  teardownAutoSave()
  chat.addMessage("user", "已卸载窗口")
  useReviewStore.getState().addItem({ ...review, title: "暂未挂载" })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fixture.saveChat).not.toHaveBeenCalled()
  expect(fixture.saveReview).not.toHaveBeenCalled()

  setupAutoSave()
  chat.addMessage("user", "重新打开后继续")
  await vi.advanceTimersByTimeAsync(2_000)
  expect(fixture.saveChat).toHaveBeenCalledOnce()
  expect(fixture.saveChat.mock.calls[0][2].at(-1).content).toBe("重新打开后继续")
})
