// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import i18n from "@/i18n"
import { readMarkdownBatch } from "@/commands/fs"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import { SearchView } from "./search-view"

vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(),
}))
vi.mock("@/commands/fs", () => {
  const read = async (path: string) => {
    if (path === "/book/wiki/1.md") return "# 渡口\n\n林青交还了旧信。\n\n![码头平面图](https://example.invalid/map.png)"
    if (path.endsWith("/canon.md")) return "# 渡船规矩\n暮色停航，行人沿北岸离开。"
    const n = path.match(/(\d+)\.md$/)![1]
    return `---\ntype: chapter\nchapter_number: ${n}\nchapter_status: ${n === "3" ? "draft" : "final"}\ntitle: 第${n}章寄信\n---\n林青交还了旧信。`
  }
  return {
    listDirectory: async (dir: string) => [1, 2, 3].map(n => ({ path: `${dir}/${n}.md`, name: `${n}.md`, is_dir: false })),
    readFile: vi.fn(read),
    readMarkdownBatch: vi.fn((paths: string[]) => Promise.all(paths.map(read))),
  }
})

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

it("SAG2 命中带图片引用的页面时只展示原文搜索结果", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const initial = useWikiStore.getState()
  useWikiStore.setState({
    project: { id: "book", path: "/book", name: "书" }, novelMode: true,
    jevConfig: { endpoint: "https://example.invalid/decisions", model: "回放" },
  })
  vi.mocked(invoke).mockResolvedValue([{ path: "/book/wiki/1.md", title: "渡口", content: "林青交还了旧信。", startLine: 3, endLine: 3, score: 1 }])
  const host = document.createElement("div")
  const root = createRoot(host)
  try {
    act(() => root.render(<SearchView />))
    await act(async () => { useWikiStore.getState().setSearchTrigger({ query: "旧信", ts: 1 }) })
    await vi.waitFor(() => {
      const hit = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("渡口"))
      expect(hit?.textContent).toContain("林青交还了旧信。")
    })
    expect(host.querySelector("img")).toBeNull()
    expect(host.textContent).not.toMatch(/图片|显示全部/)
    expect(invoke).toHaveBeenCalledWith("sag_search", expect.objectContaining({ query: "旧信" }))
  } finally {
    act(() => root.unmount())
    useWikiStore.setState(initial)
    vi.unstubAllGlobals()
  }
})

it("从定稿查证面板设定范围，打开引用所指的章节", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const book = { id: "book", path: "/book", name: "书" }
  useWikiStore.setState({ project: book, novelMode: true })
  const host = document.createElement("div")
  const root = createRoot(host)
  const open = vi.fn()
  try {
    act(() => root.render(<SearchView onOpenFile={open} />))
    act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    const from = host.querySelector<HTMLInputElement>('input[aria-label="起始章号"]')!
    const to = host.querySelector<HTMLInputElement>('input[aria-label="结束章号"]')!
    act(() => {
      setInput(from, "2")
      setInput(to, "1")
    })
    using log = vi.spyOn(console, "error").mockImplementation(() => {})
    await act(async () => { useWikiStore.getState().setSearchTrigger({ query: "旧信", ts: 1 }) })
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent)
      .toBe("原文查证未完成：结束章号不能小于起始章号"))
    expect(log).toHaveBeenCalledWith("[Search] FAILED:", expect.any(Error))
    act(() => setInput(to, "2"))
    await act(async () => { useWikiStore.getState().setSearchTrigger({ query: "旧信", ts: 2 }) })
    await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent).toContain("已核对 1 份"))
    const hit = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("林青交还了旧信。"))
    expect(hit?.textContent).toContain("第2章寄信")
    act(() => hit!.click())
    expect(open).toHaveBeenCalledWith({ path: "/book/wiki/chapters/2.md" })
  } finally {
    act(() => root.unmount())
    useWikiStore.setState({ project: null, searchTrigger: null })
    vi.unstubAllGlobals()
  }
})

it("本地搜索接受完整的中文输入，切换到正史来源后可跳转原文", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const initial = useWikiStore.getState()
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "search-local-fixture", path: "/book", name: "渡口" }, novelMode: true, searchPanelOpen: true })
  const key = "qmai_search_history_search-local-fixture"
  localStorage.setItem(key, JSON.stringify(["旧信", "", 24]))
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  const onClose = vi.fn()
  const mode = (id: string) => [...host.querySelectorAll("button")].find((button) => button.textContent === i18n.t(`novel.search.${id}`))!
  const phase = () => host.querySelector('[data-ui-page="search"]')?.getAttribute("data-ui-state")
  try {
    await act(async () => root.render(<SearchView onClose={onClose} />))
    expect(useWikiStore.getState().searchHistory).toEqual(["旧信"])
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索书内内容"]')!
    const submit = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await act(async () => setInput(input, "交还了旧信"))
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })))
    expect(phase()).toBe("idle")
    await act(async () => {
      submit()
      await expect.poll(() => useWikiStore.getState().searchHistory[0]).toBe("交还了旧信")
    })
    await expect.poll(async () => {
      await act(async () => {})
      return phase()
    }).toBe("results")
    expect(host.querySelector("mark")?.textContent?.length).toBeGreaterThan(0)

    await act(async () => mode("keyword").click())
    await act(async () => submit())
    expect(phase()).toBe("empty")
    await act(async () => {
      mode("canon").click()
      setInput(input, "暮色停航")
    })
    await act(async () => submit())
    await expect.poll(async () => {
      await act(async () => {})
      return phase()
    }).toBe("results")
    const result = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("正史规则"))!
    expect(result.textContent).toContain("行人沿北岸离开")
    await act(async () => result.click())
    expect(useWikiStore.getState()).toMatchObject({
      selectedFile: "/book/wiki/canon.md", fileContent: "# 渡船规矩\n暮色停航，行人沿北岸离开。",
      activeView: "wiki", searchPanelOpen: false,
    })
    expect(onClose).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(["暮色停航", "交还了旧信", "旧信"])
  } finally {
    await act(async () => root.unmount())
    useWikiStore.setState(initial)
    host.remove()
    localStorage.removeItem(key)
    vi.unstubAllGlobals()
  }
})

it("磁盘读取失败可重试，清空检索时忽略上一轮正在读取的结果", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const initial = useWikiStore.getState()
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "search-race-fixture", path: "/book", name: "渡口" }, novelMode: true })
  const pending = createDeferred<(string | null)[]>()
  vi.mocked(readMarkdownBatch).mockClear().mockRejectedValueOnce(new Error("资料目录刚被移动"))
    .mockReturnValueOnce(pending.promise)
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  try {
    await act(async () => root.render(<SearchView />))
    const input = host.querySelector<HTMLInputElement>('[aria-label="搜索书内内容"]')!
    const submit = () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await act(async () => {
      setInput(input, "旧信")
      submit()
    })
    await expect.poll(async () => {
      await act(async () => {})
      return host.querySelector('[data-ui-page="search"]')?.getAttribute("data-ui-state")
    }).toBe("empty")
    await act(async () => submit())
    await expect.poll(() => vi.mocked(readMarkdownBatch).mock.calls.length).toBe(2)
    expect(host.querySelector('[data-ui-page="search"]')).toHaveProperty("dataset.uiState", "loading")
    await act(async () => {
      setInput(input, "")
      submit()
    })
    await act(async () => pending.resolve(["旧信已归还", null, null]))
    expect(host.querySelector('[data-ui-page="search"]')).toHaveProperty("dataset.uiState", "idle")
    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(host.textContent).not.toContain("旧信已归还")
  } finally {
    pending.resolve([])
    await act(async () => root.unmount())
    useWikiStore.setState(initial)
    host.remove()
    localStorage.removeItem("qmai_search_history_search-race-fixture")
    vi.unstubAllGlobals()
  }
})
