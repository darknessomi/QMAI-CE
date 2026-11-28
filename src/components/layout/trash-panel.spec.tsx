// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import "@/i18n"
import { listTrashItems, moveFileToTrash, type TrashItemKind } from "@/lib/trash"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { TrashPanel } from "./trash-panel"

vi.mock("@/commands/fs", async () => {
  const { realFs } = await import("@/test-helpers/fs-temp")
  const { readdir } = await import("node:fs/promises")
  return {
    ...realFs,
    listDirectory: async (path: string) => {
      await readdir(path)
      return realFs.listDirectory(path)
    },
  }
})

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

async function addTrashItem(name: string, kind: TrashItemKind, now = Date.now()) {
  const path = `${project.path}/${name}`
  await writeFileRaw(path, `草稿：${name}`)
  return moveFileToTrash(project.path, path, kind, now)
}

async function renderTrashPanel() {
  await act(async () => root.render(<TrashPanel />))
}

async function waitForText(text: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(text)
}

function getButton(container: HTMLElement, match: (button: HTMLButtonElement) => boolean) {
  const button = [...container.querySelectorAll("button")].find(match)
  if (!button) throw new Error(`找不到回收站按钮：${container.textContent}`)
  return button
}

function getRow(originalPath: string): HTMLElement {
  const title = [...host.querySelectorAll<HTMLElement>("[title]")].find((element) => element.title === originalPath)
  const row = title?.closest<HTMLElement>(".group")
  if (!row) throw new Error(`回收站缺少 ${originalPath}`)
  return row
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("trash-panel")
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({
    project: { id: "trash-book", name: "回收站测试", path: project.path },
    activeView: "trash",
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  await project.cleanup()
})

describe("回收站面板", () => {
  it("清除过期条目，预览有效条目，并将恢复的正文重新选入编辑器", async () => {
    const expired = await addTrashItem("expired.md", "page", Date.now() - 31 * 24 * 60 * 60 * 1000)
    const draft = await addTrashItem("chapter.md", "chapter")
    await renderTrashPanel()
    await waitForText(draft.name)

    expect(host.textContent).toContain("剩余30天 · 章节")
    expect(host.textContent).not.toContain(expired.name)
    expect(await realFs.fileExists(expired.trashPath)).toBe(false)

    const row = getRow(draft.originalPath)
    await act(async () => {
      row.click()
      await expect.poll(() => useWikiStore.getState().selectedTrashItem?.id).toBe(draft.id)
    })
    expect(useWikiStore.getState().fileContent).toBe("草稿：chapter.md")

    await act(async () => {
      getButton(row, ({ title }) => title.startsWith("恢复到原位置")).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(draft.originalPath)
    })

    expect(useWikiStore.getState().activeView).toBe("wiki")
    expect(useWikiStore.getState().selectedTrashItem).toBeNull()
    expect(await readFileRaw(draft.originalPath)).toBe("草稿：chapter.md")
    expect(await listTrashItems(project.path)).toEqual([])
    expect(host.textContent).toContain("回收站为空")
  })

  it("永久删除单项后保留其余条目，再清空回收站", async () => {
    const outline = await addTrashItem("outline.md", "outline")
    const history = await addTrashItem("history.json", "history")
    await renderTrashPanel()
    await waitForText(outline.name)

    expect(host.textContent).toContain("历史记录")
    await act(async () => {
      getRow(outline.originalPath).click()
      await expect.poll(() => useWikiStore.getState().selectedTrashItem?.id).toBe(outline.id)
    })
    await act(async () => {
      getButton(getRow(outline.originalPath), ({ title }) => title === "永久删除").click()
      await expect.poll(() => useWikiStore.getState().selectedTrashItem).toBeNull()
    })

    expect(host.textContent).not.toContain(outline.name)
    expect(host.textContent).toContain(history.name)
    expect(await realFs.fileExists(outline.trashPath)).toBe(false)

    await act(async () => {
      getButton(host, ({ textContent }) => textContent === "清空回收站").click()
      await expect.poll(() => listTrashItems(project.path)).toEqual([])
    })
    await waitForText("回收站为空")

    expect(await realFs.fileExists(history.trashPath)).toBe(false)
    expect(await realFs.fileExists(history.originalPath)).toBe(false)
  })
})
