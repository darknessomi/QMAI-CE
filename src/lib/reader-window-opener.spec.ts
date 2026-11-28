// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { openDocumentInReaderWindow } from "./reader-window-opener"
import { parseReaderWindowSearch } from "./reader-window"

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), native: false, error: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }))
vi.mock("@/lib/platform", () => ({ isTauri: () => bridge.native }))
vi.mock("@/lib/toast", () => ({ toast: { error: bridge.error } }))

const rootPath = "C:/书架/渡口"
const path = `${rootPath}/wiki/chapters/第1章 # 城门.md`

beforeEach(() => {
  bridge.native = false
  bridge.invoke.mockReset()
  bridge.error.mockClear()
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({
    project: { id: "ferry", name: "渡口", path: rootPath },
    uiBodyFontPx: 22,
    uiBodyMarginX: 48,
  })
})

afterEach(() => {
  document.documentElement.classList.remove("dark")
  useWikiStore.setState(useWikiStore.getInitialState())
  vi.restoreAllMocks()
})

it("浏览器阅读窗保留中文标题与排版，仍以同一文档标识复用窗口", async () => {
  document.documentElement.classList.add("dark")
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  await openDocumentInReaderWindow(path, "chapter")
  await openDocumentInReaderWindow(path, "chapter")
  const [url, label, features] = open.mock.calls[0]
  expect(parseReaderWindowSearch(new URL(url!).search)).toMatchObject({
    kind: "chapter", path, projectPath: rootPath, theme: "dark",
    appearance: { bodyFontPx: 22, bodyMarginX: 48 },
  })
  expect(label).toMatch(/^reader-[a-z0-9]+$/)
  expect(open.mock.calls[1][1]).toBe(label)
  expect(features).toBe("width=920,height=780")
  expect(bridge.invoke).not.toHaveBeenCalled()
})

it("桌面阅读窗发送文档快照并显示原生建窗失败原因", async () => {
  bridge.native = true
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  const other = "C:\\书架\\渡口\\wiki\\outlines\\卷纲.MD"
  bridge.invoke.mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce("无法创建窗口")
    .mockRejectedValueOnce(new Error("IPC disconnected"))
  await openDocumentInReaderWindow(other, "outline")
  expect(bridge.invoke).toHaveBeenCalledWith("open_reader_window", {
    label: expect.stringMatching(/^reader-/), title: "卷纲",
    payload: expect.objectContaining({ path: other, projectPath: rootPath, kind: "outline", theme: "light" }),
  })
  await expect(openDocumentInReaderWindow(other, "outline")).rejects.toBe("无法创建窗口")
  await expect(openDocumentInReaderWindow(other, "outline")).rejects.toThrow("IPC disconnected")
  expect(bridge.error.mock.calls).toEqual([
    ["无法创建窗口", { dedupeKey: "reader-window-open-failed" }],
    ["独立窗口打开失败", { dedupeKey: "reader-window-open-failed" }],
  ])
  expect(log).toHaveBeenCalledTimes(2)
  expect(open).not.toHaveBeenCalled()
})
