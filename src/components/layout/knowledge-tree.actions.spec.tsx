// @vitest-environment jsdom

import { act, useState, type ComponentProps } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { listVersions, saveVersion } from "@/lib/novel/version-store"
import { loadPersonaSkillIndex, savePersonaSkillIndex } from "@/lib/novel/persona-skill-store"
import type { PersonaSkillMeta } from "@/lib/novel/persona-skill-types"
import { listTrashItems } from "@/lib/trash"
import * as reader from "@/lib/reader-window-opener"
import { useWikiStore } from "@/stores/wiki-store"
import { useWritingStatsStore } from "@/stores/writing-stats-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { KnowledgeTree } from "./knowledge-tree"

const diskErrors = vi.hoisted(() => ({ writePath: "" }))
vi.mock("@/commands/fs", async () => {
  const { realFs } = await import("@/test-helpers/fs-temp")
  const { rename, rmdir, stat } = await import("node:fs/promises")
  return {
    ...realFs,
    listDirectory: async (path: string) => {
      if (!(await stat(path)).isDirectory()) throw new Error("路径不是目录")
      return realFs.listDirectory(path)
    },
    writeFile: async (path: string, content: string) => {
      if (diskErrors.writePath === path) throw new Error("章节写入失败")
      return realFs.writeFile(path, content)
    },
    movePathIfAbsent: async (source: string, target: string) => {
      if (await realFs.fileExists(target)) throw new Error("目标已存在")
      await rename(source, target)
    },
    removeEmptyDirectory: async (path: string) => {
      try {
        await rmdir(path)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") return false
        throw error
      }
    },
  }
})

const chapter = "---\nchapter_number: 1\ntitle: 第1章 城门\n---\n\n# 第1章 城门\n\n守卫巡查。\n"
const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView")
let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>
let chapterPath: string

function button(label: string, scope: ParentNode = host) {
  const item = [...scope.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)
  if (!item) throw new Error(`找不到按钮「${label}」。当前文本：${scope.textContent}`)
  return item
}

function row(path: string) {
  const element = [...host.querySelectorAll<HTMLElement>("[data-page-path]")]
    .find((item) => item.dataset.pagePath === path)
  if (!element) throw new Error(`目录缺少文件 ${path}`)
  return element
}

function folderRow(path: string) {
  const element = [...host.querySelectorAll<HTMLElement>("[data-folder-path]")]
    .find(item => item.dataset.folderPath === path)
  if (!element) throw new Error(`目录缺少文件夹 ${path}`)
  return element
}

async function openFolderMenu(path: string) {
  await act(async () => {
    folderRow(path).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 20 }))
  })
}

async function openMenu(path = chapterPath) {
  await act(async () => {
    row(path).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 20 }))
  })
  const menu = host.querySelector<HTMLElement>('[role="menu"][aria-label="文档更多操作"]')
  if (!menu) throw new Error("文档菜单未打开")
  return menu
}

async function mount(props: Partial<ComponentProps<typeof KnowledgeTree>> = {}, readyTitle = "第1章 城门") {
  useWikiStore.getState().setFileTree(await realFs.listDirectory(project.path))
  let loadedWords = 0
  const recordWords = (words: number) => {
    loadedWords = words
    props.onChapterTotalWordsChange?.(words)
  }
  await act(async () => root.render(<KnowledgeTree filterType="chapter" {...props} onChapterTotalWordsChange={recordWords} />))
  await expect.poll(async () => {
    await act(async () => {})
    if (props.filterType !== "outline" && loadedWords === 0) return false
    return [...host.querySelectorAll<HTMLButtonElement>("[data-page-path] button[title]")].some((item) => item.title === readyTitle)
  }).toBe(true)
}

async function dragChapterBelow(sourcePath: string, targetPath: string) {
  await dragSelectedPage(sourcePath, row(targetPath))
}

async function dragSelectedPage(sourcePath: string, target: HTMLElement, holdMs = 310) {
  const source = row(sourcePath)
  const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint")
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true, value: (_x: number, y: number) => y < 20 ? source : target,
  })
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue({ top: 20, height: 20 } as DOMRect)
  const pointer = (name: string, y: number) => {
    const event = new MouseEvent(name, { bubbles: true, clientX: 8, clientY: y, button: 0 })
    return Object.assign(event, { pointerId: 7, pointerType: "mouse" })
  }
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    await act(async () => {
      source.dispatchEvent(pointer("pointerdown", 10))
      await vi.advanceTimersByTimeAsync(holdMs)
      source.dispatchEvent(pointer("pointermove", 36))
      window.dispatchEvent(pointer("pointerup", 36))
    })
  } finally {
    vi.useRealTimers()
    if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest)
    else Reflect.deleteProperty(document, "elementFromPoint")
  }
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  diskErrors.writePath = ""
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("knowledge-actions")
  chapterPath = `${project.path}/wiki/chapters/第1章-城门.md`
  await writeFileRaw(chapterPath, chapter)
  useWikiStore.setState(useWikiStore.getInitialState())
  useWritingStatsStore.setState(useWritingStatsStore.getInitialState())
  useWikiStore.setState({
    project: { id: "knowledge-book", name: "目录测试", path: project.path },
    novelMode: true,
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  sessionStorage.removeItem("lk-last-chapter-path")
  if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollIntoView)
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView")
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await project.cleanup()
})

describe("章节目录的文档操作", () => {
  it("从空白处按标题查找章节，支持取消和清除筛选", async () => {
    const other = `${project.path}/wiki/chapters/第2章-渡船.md`
    await writeFileRaw(other, "---\nchapter_number: 2\ntitle: 第2章 渡船\n---\n\n出发。")
    useWikiStore.getState().setFileTree(await realFs.listDirectory(project.path))
    const changes = vi.fn()
    function Directory() {
      const [query, setQuery] = useState("")
      return <KnowledgeTree filterType="chapter" searchQuery={query} onSearchQueryChange={(value) => {
        changes(value)
        setQuery(value)
      }} />
    }
    await act(async () => root.render(<Directory />))
    const page = () => host.querySelector(".ui-test-knowledge-tree")!
    const find = async () => {
      await act(async () => page().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))
      const entry = [...host.querySelectorAll("button")].find((item) => /查找/.test(item.textContent ?? ""))!
      await act(async () => entry.click())
      return document.querySelector<HTMLElement>('[role="dialog"]')!
    }
    let modal = await find()
    const input = modal.querySelector("input")!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  渡船  ")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }))
    })
    expect(changes).not.toHaveBeenCalled()
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
    expect(changes).toHaveBeenLastCalledWith("渡船")
    const paths = () => [...host.querySelectorAll<HTMLElement>("[data-page-path]")].map((element) => element.dataset.pagePath)
    expect(paths()).toEqual([other])
    modal = await find()
    expect(modal.querySelector("input")?.value).toBe("渡船")
    await act(async () => button("取消", modal).click())
    expect(paths()).toEqual([other])
    modal = await find()
    await act(async () => button("清除筛选", modal).click())
    expect(changes.mock.calls).toEqual([["渡船"], [""]])
    expect(paths()).toEqual([chapterPath, other])
  })

  it("右键删除先保留文件，二次确认后回收正文并清除预览选中状态", async () => {
    const remainingPath = `${project.path}/wiki/chapters/第2章-换岗.md`
    const remaining = "---\nchapter_number: 2\ntitle: 第2章 换岗\n---\n\n# 第2章 换岗\n\n换班。"
    await writeFileRaw(remainingPath, remaining)
    const removedPage = vi.fn()
    await mount({ onRemovePendingPage: removedPage })
    await act(async () => useWikiStore.getState().setSelectedFile(chapterPath))
    const menu = await openMenu()
    await act(async () => button("删除", menu).click())
    expect(await readFileRaw(chapterPath)).toBe(chapter)
    expect(await listTrashItems(project.path)).toEqual([])
    expect(removedPage).not.toHaveBeenCalled()

    const version = useWikiStore.getState().dataVersion
    await act(async () => {
      button("确认删除", row(chapterPath)).click()
      await expect.poll(() => useWikiStore.getState().dataVersion).toBeGreaterThan(version)
    })
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(removedPage).toHaveBeenCalledExactlyOnceWith(chapterPath)
    expect(await realFs.fileExists(chapterPath)).toBe(false)
    expect(await readFileRaw(remainingPath)).toBe(remaining)
    expect(await listTrashItems(project.path)).toContainEqual(expect.objectContaining({ originalPath: chapterPath }))
    expect([...host.querySelectorAll<HTMLElement>("[data-page-path]")].map(item => item.dataset.pagePath)).toEqual([remainingPath])
    expect(row(remainingPath).textContent).toContain("换岗")
  })

  it("读取章节并更新最近位置，从菜单把引用发送到 AI 会话", async () => {
    const onSendToChat = vi.fn()
    await mount({ onSendToChat })
    const open = row(chapterPath).querySelector<HTMLButtonElement>('button[title="第1章 城门"]')
    if (!open) throw new Error("缺少章节打开按钮")
    await act(async () => open.click())
    expect(useWikiStore.getState().selectedFile).toBe(chapterPath)
    expect(sessionStorage.getItem("lk-last-chapter-path")).toBe(chapterPath)

    const menu = await openMenu()
    const create = button("新建章节", menu)
    expect(document.activeElement).toBe(create)
    await act(async () => create.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })))
    expect(document.activeElement).toBe(button("新建卷", menu))
    await act(async () => button("发送到AI会话", menu).click())

    expect(onSendToChat).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      category: "chapter", title: "第1章 城门", path: chapterPath,
    }))
    expect(host.querySelector('[aria-label="文档更多操作"]')).toBeNull()
  })

  it("重命名保留章号和正文，并让当前选中项指向新文件", async () => {
    await mount()
    await act(async () => useWikiStore.setState({ selectedFile: chapterPath }))
    const menu = await openMenu()
    await act(async () => button("重命名", menu).click())
    const input = row(chapterPath).querySelector("input")
    if (!input) throw new Error("未显示章节重命名输入框")
    expect(input.value).toBe("第1章 城门")
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    await act(async () => {
      setValue?.call(input, "第1章 夜色")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const destination = `${project.path}/wiki/chapters/第1章-夜色.md`
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(destination)
    })

    expect(await realFs.fileExists(chapterPath)).toBe(false)
    expect(await readFileRaw(destination)).toBe(
      "---\nchapter_number: 1\ntitle: \"第1章-夜色\"\n---\n\n# 第1章-夜色\n\n守卫巡查。\n",
    )
  })

  it("移动到另一卷后保留章节内容并更新选择", async () => {
    const volume = `${project.path}/wiki/chapters/第二卷`
    await realFs.createDirectory(volume)
    await mount()
    await act(async () => useWikiStore.setState({ selectedFile: chapterPath }))
    const menu = await openMenu()
    await act(async () => button("移动到卷", menu).click())
    const moved = `${volume}/第1章-城门.md`
    await act(async () => {
      button("第二卷", menu).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(moved)
    })

    expect(await readFileRaw(moved)).toBe(chapter)
    expect(await realFs.fileExists(chapterPath)).toBe(false)
  })

  it("批量移动预检每个目标，冲突时保留所有文件，再移到可用卷", async () => {
    const conflict = `${project.path}/wiki/chapters/冲突卷`
    const volume = `${project.path}/wiki/chapters/目标卷`
    const secondPath = `${project.path}/wiki/chapters/第2章-夜色.md`
    const second = "---\nchapter_number: 2\ntitle: 第2章 夜色\n---\n\n# 第2章 夜色\n\n守卫换岗。\n"
    await writeFileRaw(secondPath, second)
    await writeFileRaw(`${conflict}/第2章-夜色.md`, "目标卷原有正文。")
    await realFs.createDirectory(volume)
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    await mount()
    await act(async () => useWikiStore.setState({ selectedFile: chapterPath }))
    const menu = await openMenu()
    await act(async () => button("移动到卷", menu).click())
    await act(async () => button("批量", menu).click())
    await act(async () => button("全选章节").click())
    const inConflictVolume = row(`${conflict}/第2章-夜色.md`).querySelector<HTMLInputElement>('input[type="checkbox"]')!
    await act(async () => inConflictVolume.click())
    expect(host.textContent).toContain("已选 2 章")

    const select = host.querySelector<HTMLSelectElement>('select[aria-label="移动选中到卷"]')!
    const choose = (path: string) => {
      select.value = path
      select.dispatchEvent(new Event("change", { bubbles: true }))
    }
    await act(async () => {
      choose(conflict)
      await expect.poll(() => alert.mock.calls.length).toBe(1)
    })
    expect(alert).toHaveBeenCalledWith("目标卷中已存在同名文件，无法移动")
    expect(await readFileRaw(chapterPath)).toBe(chapter)
    expect(await readFileRaw(secondPath)).toBe(second)
    expect(await readFileRaw(`${conflict}/第2章-夜色.md`)).toBe("目标卷原有正文。")

    await act(async () => {
      choose(volume)
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(`${volume}/第1章-城门.md`)
    })
    expect(await readFileRaw(`${volume}/第1章-城门.md`)).toBe(chapter)
    expect(await readFileRaw(`${volume}/第2章-夜色.md`)).toBe(second)
    expect(await realFs.fileExists(chapterPath)).toBe(false)
    expect(await realFs.fileExists(secondPath)).toBe(false)
    expect(select.isConnected).toBe(false)
  })

  it("长按拖动重排章号，第二次写入失败时恢复第一次写入", async () => {
    const secondPath = `${project.path}/wiki/chapters/第2章-换岗.md`
    const second = "# 第2章 换岗\n\n守卫换岗。\n"
    await writeFileRaw(secondPath, second)
    await mount()
    await act(async () => useWikiStore.setState({ selectedFile: chapterPath }))
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    diskErrors.writePath = chapterPath
    await act(async () => {
      await dragChapterBelow(chapterPath, secondPath)
      await expect.poll(() => error.mock.calls.some(([message]) => message === "[KnowledgeTree] chapter reorder failed:")).toBe(true)
    })
    expect(await readFileRaw(chapterPath)).toBe(chapter)
    expect(await readFileRaw(secondPath)).toBe(second)

    diskErrors.writePath = ""
    const version = useWikiStore.getState().dataVersion
    await act(async () => {
      await dragChapterBelow(chapterPath, secondPath)
      await expect.poll(() => useWikiStore.getState().dataVersion).toBe(version + 1)
    })
    expect(await readFileRaw(chapterPath)).toBe(chapter.replace("chapter_number: 1", "chapter_number: 2"))
    expect(await readFileRaw(secondPath)).toBe(`---\nchapter_number: 1\n---\n${second}`)
  })

  it("从历史版本恢复时先保留当前正文，恢复后仍可撤销", async () => {
    const earlier = chapter.replace("守卫巡查。", "城门依然关着。")
    await saveVersion({
      projectPath: project.path, kind: "chapter", key: 1, content: earlier,
      at: new Date(Date.now() - 24 * 60 * 60 * 1000),
    })
    await mount()
    const menu = await openMenu()
    await act(async () => button("历史版本", menu).click())
    await expect.poll(async () => {
      await act(async () => {})
      return host.querySelector('[role="dialog"]')?.textContent
    }).toContain("城门依然关着。")
    const dialog = host.querySelector('[role="dialog"]')
    if (!dialog) throw new Error("历史版本弹窗未打开")
    expect(dialog.textContent).toContain("守卫巡查。")
    expect(await readFileRaw(chapterPath)).toBe(chapter)

    await act(async () => {
      button("恢复这个版本", dialog).click()
      await expect.poll(() => readFileRaw(chapterPath)).toBe(earlier)
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(chapterPath)
    })
    expect((await listVersions(project.path, "chapter", 1)).map(({ content }) => content))
      .toEqual([chapter, earlier])
  })
})

describe("大纲目录的伴生文件", () => {
  it.each([true, false])("删除大纲回收两种文件，连带移除符合条件的人物为 %s", async (removePersona) => {
    const directory = `${project.path}/wiki/outlines`
    const markdown = `${directory}/渡口.md`
    const html = `${directory}/渡口.html`
    const keep = `${directory}/内河.md`
    await writeFileRaw(markdown, "# 渡口大纲\n\n安排渡船离港。")
    await writeFileRaw(html, "<h1>渡口伴生页</h1>")
    await writeFileRaw(keep, "# 内河大纲")
    const meta = (id: string, characterName: string, outlineRefs: string[], pinned = false): PersonaSkillMeta => ({
      id, characterName, aliases: [], roleType: "", tier: "minor", pinned,
      status: "active", firstChapter: 1, lastChapter: 3, appearanceCount: 1, createdChapter: 1,
      lastLearnedChapter: 3, skillRevision: 1, editedByUser: false, hasResearch: false,
      updatedAt: "2026-10-10T00:00:00.000Z", origin: "auto", outlineRefs, asOfChapter: 1,
    })
    await savePersonaSkillIndex(project.path, { version: 1, skills: [
      meta("sailor", "船工", ["渡口.html"]),
      meta("captain", "船长", ["渡口.md"], true),
      meta("guard", "守卫", ["渡口.md", "内河.md"]),
    ] })
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(removePersona)
    await mount({ filterType: "outline" }, "渡口大纲")
    const tree = await realFs.listDirectory(project.path)
    await act(async () => {
      useWikiStore.getState().setFileTree(tree)
      await useWikiStore.getState().setSelectedFile(markdown)
    })
    const menu = await openMenu(markdown)
    await act(async () => button("删除", menu).click())
    expect(await realFs.fileExists(markdown)).toBe(true)
    const version = useWikiStore.getState().dataVersion
    await act(async () => {
      button("确认删除", row(markdown)).click()
      await expect.poll(() => useWikiStore.getState().dataVersion).toBeGreaterThan(version)
    })
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("船工"))
    expect(await realFs.fileExists(markdown)).toBe(false)
    expect(await realFs.fileExists(html)).toBe(false)
    expect(await readFileRaw(keep)).toBe("# 内河大纲")
    expect(await listTrashItems(project.path)).toContainEqual(expect.objectContaining({
      originalPath: markdown, companions: expect.arrayContaining([expect.objectContaining({ originalPath: html })]),
    }))
    const { skills } = await loadPersonaSkillIndex(project.path)
    expect(skills).toContainEqual(expect.objectContaining({ id: "captain", pinned: true, outlineRefs: [] }))
    expect(skills).toContainEqual(expect.objectContaining({ id: "guard", outlineRefs: ["内河.md"] }))
    const sailor = skills.find((item) => item.id === "sailor")
    expect(sailor).toEqual(removePersona ? undefined : expect.objectContaining({
      outlineRefs: [], status: "dormant", asOfChapter: 3,
    }))
    expect(useWikiStore.getState().selectedFile).toBeNull()
  })

  it("移动主文档时保留 HTML 和 JSON，更新当前选择", async () => {
    const rootPath = `${project.path}/wiki/outlines`
    const target = `${rootPath}/设定`
    const contents = { md: "# 东岸渡口\n\n渡口改在东岸。", html: "<h1>渡口</h1>", json: '{"name":"渡口"}' }
    for (const [extension, content] of Object.entries(contents)) await writeFileRaw(`${rootPath}/渡口.${extension}`, content)
    await realFs.createDirectory(target)
    const source = `${rootPath}/渡口.md`
    await mount({ filterType: "outline" }, "东岸渡口")
    await act(async () => useWikiStore.setState({ selectedFile: source }))

    const menu = await openMenu(source)
    await act(async () => button("移动", menu).click())
    await act(async () => {
      button("设定", menu).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(`${target}/渡口.md`)
    })
    for (const [extension, content] of Object.entries(contents)) {
      expect(await readFileRaw(`${target}/渡口.${extension}`)).toBe(content)
      expect(await realFs.fileExists(`${rootPath}/渡口.${extension}`)).toBe(false)
    }
  })

  it("短按不移文档，长按拖入指定文件夹才更新大纲及其引用", async () => {
    const directory = `${project.path}/wiki/outlines`
    const source = `${directory}/渡口.md`
    const html = `${directory}/渡口.html`
    const target = `${directory}/设定`
    const moved = `${target}/渡口.md`
    await writeFileRaw(source, "# 东岸渡口")
    await writeFileRaw(html, "<h1>东岸渡口</h1>")
    await realFs.createDirectory(target)
    const persona: PersonaSkillMeta = {
      id: "sailor", characterName: "船工", aliases: [], roleType: "", tier: "minor", pinned: false,
      status: "active", firstChapter: 1, lastChapter: 2, appearanceCount: 2, createdChapter: 1,
      lastLearnedChapter: 2, skillRevision: 1, editedByUser: false, hasResearch: false,
      updatedAt: "2026-11-28T00:00:00.000Z", origin: "auto", outlineRefs: ["渡口.md", "渡口.html"], asOfChapter: 2,
    }
    await savePersonaSkillIndex(project.path, { version: 1, skills: [persona] })
    const send = vi.fn()
    const openReader = vi.spyOn(reader, "openDocumentInReaderWindow").mockResolvedValue(undefined)
    await mount({ filterType: "outline", onSendToOutline: send }, "东岸渡口")
    await act(async () => useWikiStore.setState({ selectedFile: source }))
    const version = useWikiStore.getState().personaDataVersion

    await dragSelectedPage(source, folderRow(target), 100)
    expect(await realFs.fileExists(moved)).toBe(false)
    expect(useWikiStore.getState().selectedFile).toBe(source)

    await act(async () => {
      await dragSelectedPage(source, folderRow(target))
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(moved)
    })
    expect(await readFileRaw(moved)).toBe("# 东岸渡口")
    expect(await readFileRaw(`${target}/渡口.html`)).toBe("<h1>东岸渡口</h1>")
    expect(await realFs.fileExists(source)).toBe(false)
    expect((await loadPersonaSkillIndex(project.path)).skills[0].outlineRefs.toSorted()).toEqual(["设定/渡口.html", "设定/渡口.md"])
    expect(useWikiStore.getState().personaDataVersion).toBeGreaterThan(version)

    const folderToggle = folderRow(target).querySelector<HTMLButtonElement>("button[aria-expanded]")!
    if (folderToggle.getAttribute("aria-expanded") === "false") await act(async () => folderToggle.click())
    await expect.poll(async () => {
      await act(async () => {})
      return [...host.querySelectorAll<HTMLElement>("[data-page-path]")].some(item => item.dataset.pagePath === moved)
    }).toBe(true)
    let menu = await openMenu(moved)
    await act(async () => button("在独立窗口中打开", menu).click())
    expect(openReader).toHaveBeenCalledExactlyOnceWith(moved, "outline")
    menu = await openMenu(moved)
    await act(async () => button("发送到对话", menu).click())
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: moved, category: "outline", title: "东岸渡口" }))
  })

  it("文件夹改名冲突时保留文档，成功后更新深层文档的位置", async () => {
    const directory = `${project.path}/wiki/outlines`
    const source = `${directory}/当前设定`
    const collision = `${directory}/已有设定`
    const target = `${directory}/新设定`
    await writeFileRaw(`${directory}/索引.md`, "# 可见索引")
    await writeFileRaw(`${source}/人物/渡口.md`, "# 东岸人物")
    await writeFileRaw(`${source}/人物/渡口.html`, "<h1>东岸人物</h1>")
    await writeFileRaw(`${collision}/概览.md`, "# 隔壁设定")
    const onRemovePendingPage = vi.fn()
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    await mount({ filterType: "outline", onRemovePendingPage }, "可见索引")
    await act(async () => useWikiStore.setState({ selectedFile: `${source}/人物/渡口.md` }))

    await openFolderMenu(source)
    await act(async () => button("重命名").click())
    const input = folderRow(source).querySelector<HTMLInputElement>("input")!
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    const renameTo = (value: string) => {
      setValue.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    }
    await act(async () => {
      renameTo("已有设定")
      await expect.poll(() => alert.mock.calls.length).toBe(1)
    })
    expect(await readFileRaw(`${collision}/概览.md`)).toBe("# 隔壁设定")
    expect(await readFileRaw(`${source}/人物/渡口.md`)).toBe("# 东岸人物")

    await act(async () => {
      renameTo("新设定")
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(`${target}/人物/渡口.md`)
    })
    expect(await readFileRaw(`${target}/人物/渡口.md`)).toBe("# 东岸人物")
    expect(await readFileRaw(`${target}/人物/渡口.html`)).toBe("<h1>东岸人物</h1>")
    expect(await realFs.fileExists(source)).toBe(false)
    expect(onRemovePendingPage).toHaveBeenCalledExactlyOnceWith(`${source}/人物/渡口.md`)
  })

  it("取消删除时目录原样保留，确认后回收文档和附属 HTML，保留目录内其他文件", async () => {
    const directory = `${project.path}/wiki/outlines`
    const folder = `${directory}/废弃备选`
    const nested = `${folder}/支线`
    const markdown = `${nested}/旧线.md`
    const html = `${nested}/旧线.html`
    const protectedFile = `${folder}/参考资料.csv`
    await Promise.all([
      writeFileRaw(`${directory}/索引.md`, "# 可见索引"),
      writeFileRaw(markdown, "# 暂停推进"),
      writeFileRaw(html, "<h1>暂停推进</h1>"),
      writeFileRaw(protectedFile, "time,place"),
    ])
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    const onRemovePendingPage = vi.fn()
    await mount({ filterType: "outline", onRemovePendingPage }, "可见索引")
    await act(async () => useWikiStore.setState({ selectedFile: markdown }))
    await openFolderMenu(folder)
    await act(async () => button("删除文件夹").click())
    expect(await readFileRaw(markdown)).toBe("# 暂停推进")
    expect(onRemovePendingPage).not.toHaveBeenCalled()

    await openFolderMenu(folder)
    await act(async () => {
      button("删除文件夹").click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBeNull()
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(await realFs.fileExists(nested)).toBe(false)
    expect(await readFileRaw(protectedFile)).toBe("time,place")
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("废弃备选"))
    expect(onRemovePendingPage).toHaveBeenCalledExactlyOnceWith(markdown)
    const entries = await listTrashItems(project.path)
    expect(entries).toEqual([expect.objectContaining({
      originalPath: markdown, companions: [expect.objectContaining({ originalPath: html })],
    })])
    expect(await readFileRaw(entries[0].trashPath)).toBe("# 暂停推进")
    expect(await readFileRaw(entries[0].companions![0].trashPath)).toBe("<h1>暂停推进</h1>")
  })
})
