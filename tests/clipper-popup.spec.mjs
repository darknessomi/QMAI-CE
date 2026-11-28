// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import popupHtml from "../extension/popup.html?raw"

const activePage = { id: 12, title: "浏览器标签页", url: "https://example.com/river" }
const pageMarkdown = "# 河道报告\n\n春季水位上涨。"
const article = {
  title: "河道春季水位报告",
  content: pageMarkdown,
  excerpt: "连续三周水位上涨",
}

let fetchMock
let executeScript

function control(id) {
  return document.getElementById(id)
}

function respond(routes) {
  fetchMock.mockImplementation(async (url) => {
    const path = new URL(url).pathname
    const response = routes[path]
    if (!response) throw new Error(`意外的测试请求：${path}`)
    if (response instanceof Error) throw response
    return Response.json(response)
  })
}

async function openPopup(contentExpected) {
  await import("../extension/popup.js")
  await vi.waitFor(() => expect(control("contentPreview").textContent).toContain(contentExpected))
}

beforeEach(() => {
  vi.resetModules()
  document.body.innerHTML = new DOMParser().parseFromString(popupHtml, "text/html").body.innerHTML
  fetchMock = vi.fn()
  executeScript = vi.fn(async (request) => request.files ? [] : [{ result: article }])
  vi.stubGlobal("fetch", fetchMock)
  vi.stubGlobal("chrome", {
    tabs: { query: vi.fn(async () => [activePage]) },
    scripting: { executeScript },
  })
})

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe("网页剪藏弹窗", () => {
  it("优先选中当前项目，可改标题和目标后保存文章正文", async () => {
    respond({
      "/status": { ok: true },
      "/projects": { ok: true, projects: [
        { path: "/books/a", name: "旧资料库", current: true },
        { path: "/books/b", name: "河道资料库" },
      ] },
      "/clip": { ok: true },
    })
    await openPopup(pageMarkdown)
    expect(executeScript).toHaveBeenNthCalledWith(1, {
      target: { tabId: 12 }, files: ["Readability.js", "Turndown.js"],
    })
    expect(control("statusBar").textContent).toBe("✓ Connected to LLM Wiki")
    expect(control("projectSelect").value).toBe("/books/a")
    expect(control("titleInput").value).toBe(article.title)
    expect(control("urlPreview").textContent).toBe(activePage.url)
    expect(control("contentPreview").textContent).toContain(article.excerpt)

    control("projectSelect").value = "/books/b"
    control("titleInput").value = "编辑后的标题"
    control("clipBtn").click()
    await vi.waitFor(() => expect(control("clipBtn").textContent).toBe("✓ Clipped!"))
    expect(control("statusBar").textContent).toBe("✓ Saved to 河道资料库")
    const [, request] = fetchMock.mock.calls.find(([url]) => new URL(url).pathname === "/clip")
    expect(request.method).toBe("POST")
    expect(JSON.parse(request.body)).toEqual({
      title: "编辑后的标题", url: activePage.url, content: pageMarkdown, projectPath: "/books/b",
    })
    expect(control("clipBtn").disabled).toBe(true)
  })

  it("项目列表和正文提取都可回退，保存失败后允许重试", async () => {
    let attempts = 0
    fetchMock.mockImplementation(async (url) => {
      switch (new URL(url).pathname) {
        case "/status": return Response.json({ ok: true })
        case "/projects": return Response.json({ ok: true, projects: [] })
        case "/project": return Response.json({ ok: true, path: "/books/当前项目" })
        case "/clip":
          if (++attempts === 1) return Response.json({ ok: false, error: "文件已存在" })
          if (attempts === 2) throw new Error("连接中断")
          return Response.json({ ok: true })
        default: throw new Error("意外的测试请求")
      }
    })
    executeScript
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ result: { error: "无法识别正文" } }])
      .mockResolvedValueOnce([{ result: "回退提取的正文" }])
    await openPopup("回退提取的正文")
    expect(control("projectSelect").value).toBe("/books/当前项目")
    expect(control("titleInput").value).toBe(activePage.title)

    control("clipBtn").click()
    await vi.waitFor(() => expect(control("statusBar").textContent).toBe("✗ Error: 文件已存在"))
    expect(control("clipBtn").disabled).toBe(false)
    control("clipBtn").click()
    await vi.waitFor(() => expect(control("statusBar").textContent).toBe("✗ Connection failed: 连接中断"))
    expect(control("clipBtn").disabled).toBe(false)
    control("clipBtn").click()
    await vi.waitFor(() => expect(control("statusBar").textContent).toBe("✓ Saved to 当前项目"))
  })

  it("桌面应用未启动时仍显示预览，保存按钮保持禁用", async () => {
    respond({ "/status": new Error("连接中断") })
    await openPopup(pageMarkdown)
    expect(control("statusBar").textContent).toBe("✗ LLM Wiki app is not running")
    expect(control("clipBtn").textContent).toContain("cannot save")
    expect(control("clipBtn").disabled).toBe(true)
    control("clipBtn").click()
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/status"])
  })

  it("没有活动项目时向用户说明原因，无需发起保存请求", async () => {
    respond({
      "/status": { ok: true },
      "/projects": { ok: false },
      "/project": new Error("没有活动项目"),
    })
    await openPopup(pageMarkdown)
    expect(control("projectSelect").textContent).toBe("No projects")
    control("clipBtn").click()
    expect(control("statusBar").textContent).toBe("✗ Please select a project")
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/status", "/projects", "/project"])
  })

  it("两种提取都没有正文时不启用保存", async () => {
    respond({ "/status": { ok: true }, "/projects": { ok: true, projects: [{ path: "/books/a", name: "资料库" }] } })
    executeScript.mockResolvedValue([])
    await openPopup("Failed to extract content")
    expect(control("clipBtn").disabled).toBe(true)
  })
})
