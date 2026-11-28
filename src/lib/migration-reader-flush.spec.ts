import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { flushMigrationReaders, registerMigrationReaderFlush } from "./migration-reader-flush"

type Reply = { id: string; label: string; ok: boolean }
type EventHandler = (event: { payload: string | Reply }) => void | Promise<void>
const desktop = vi.hoisted(() => ({
  listeners: new Map<string, EventHandler>(),
  listen: vi.fn(),
  emitTo: vi.fn(),
  getAllWindows: vi.fn(),
  getCurrentWindow: vi.fn(),
  unlisten: vi.fn(),
}))
vi.mock("@tauri-apps/api/event", () => ({ emitTo: desktop.emitTo, listen: desktop.listen }))
vi.mock("@tauri-apps/api/window", () => ({ getAllWindows: desktop.getAllWindows, getCurrentWindow: desktop.getCurrentWindow }))

const request = "novel-migration-save-reader"
const response = "novel-migration-reader-saved"
const bookWindows = [{ label: "main" }, { label: "reader-chapter" }, { label: "reader-outline" }, { label: "settings" }]

function reply(id: string, label: string, ok: boolean) {
  desktop.listeners.get(response)?.({ payload: { id, label, ok } })
}

beforeEach(() => {
  vi.resetAllMocks()
  desktop.listeners.clear()
  desktop.getAllWindows.mockResolvedValue(bookWindows)
  desktop.getCurrentWindow.mockReturnValue({ label: "reader-chapter" })
  desktop.emitTo.mockResolvedValue(undefined)
  desktop.listen.mockImplementation(async (name: string, handler: EventHandler) => {
    desktop.listeners.set(name, handler)
    return () => {
      desktop.listeners.delete(name)
      desktop.unlisten(name)
    }
  })
})
afterEach(() => vi.useRealTimers())

it("只向阅读窗口请求保存，等到每个窗口确认后解绑事件", async () => {
  const saved = flushMigrationReaders()
  await expect.poll(() => desktop.emitTo.mock.calls.length).toBe(2)
  const [, , id] = desktop.emitTo.mock.calls[0]
  expect(desktop.emitTo.mock.calls).toEqual([
    ["reader-chapter", request, id],
    ["reader-outline", request, id],
  ])
  reply("previous-migration", "reader-chapter", false)
  reply(id, "other-window", false)
  reply(id, "reader-chapter", true)
  reply(id, "reader-chapter", false)
  expect(desktop.unlisten).not.toHaveBeenCalled()
  reply(id, "reader-outline", true)
  await expect(saved).resolves.toBeUndefined()
  expect(desktop.unlisten).toHaveBeenCalledExactlyOnceWith(response)
})

it("阅读窗口存在未保存的修改时停止迁移", async () => {
  const saved = flushMigrationReaders()
  const error = expect(saved).rejects.toThrow("独立编辑窗口有未保存的修改")
  await expect.poll(() => desktop.emitTo.mock.calls.length).toBe(2)
  reply(desktop.emitTo.mock.calls[0][2], "reader-chapter", false)
  await error
  expect(desktop.listeners.has(response)).toBe(false)
})

it("阅读窗口未应答时超时并清理事件", async () => {
  vi.useFakeTimers()
  const saved = expect(flushMigrationReaders()).rejects.toThrow("独立编辑窗口未确认保存")
  await vi.advanceTimersByTimeAsync(15_000)
  await saved
  expect(desktop.unlisten).toHaveBeenCalledExactlyOnceWith(response)
})

it("没有阅读窗口时直接返回，跳过事件注册", async () => {
  desktop.getAllWindows.mockResolvedValue([{ label: "main" }, { label: "settings" }])
  await flushMigrationReaders()
  expect(desktop.listen).not.toHaveBeenCalled()
  expect(desktop.emitTo).not.toHaveBeenCalled()
})

it("阅读窗口保存成功时回传确认，异常时回传失败并保留错误", async () => {
  const save = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("保存冲突"))
  const stop = await registerMigrationReaderFlush(save)
  const handler = desktop.listeners.get(request)!
  await handler({ payload: "first" })
  await expect(handler({ payload: "second" })).rejects.toThrow("保存冲突")
  expect(desktop.emitTo.mock.calls).toEqual([
    ["main", response, { id: "first", label: "reader-chapter", ok: true }],
    ["main", response, { id: "second", label: "reader-chapter", ok: false }],
  ])
  stop()
  expect(desktop.listeners.has(request)).toBe(false)
})
