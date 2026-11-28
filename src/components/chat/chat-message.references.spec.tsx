// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DisplayMessage, MessageReference } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import * as fsCommands from "@/commands/fs"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { createDeferred } from "@/test-helpers/deferred"
import { ChatMessage, StreamingMessage } from "./chat-message"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

const message: DisplayMessage = {
  id: "assistant-1", role: "assistant", content: "已核对城门守卫的身份。", timestamp: 1, conversationId: "chat-1",
}

function render(node: ReactNode) {
  return act(async () => root.render(node))
}

function findButton(name: string, by: "text" | "title" = "text", scope: ParentNode = host) {
  return [...scope.querySelectorAll("button")].find((button) =>
    (by === "title" ? button.title : button.textContent?.trim()) === name,
  )
}

async function click(name: string, by: "text" | "title" = "text") {
  const button = findButton(name, by)
  if (!button) throw new Error(`找不到消息操作：${name}`)
  await act(async () => button.click())
}

async function expectSelected(path: string) {
  await expect.poll(() => useWikiStore.getState().selectedFile).toBe(`${project.path}/${path}`)
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("chat-references")
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "chat", name: "引用测试", path: project.path } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await project.cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("对话回复的引用资料", () => {
  it("展开保存的引用，打开别名引用对应的嵌套章节，跳过只指向目录的引用", async () => {
    const nested = "QM/chapters/卷一/第7章-守卫.md"
    await writeFileRaw(`${project.path}/${nested}`, "守卫更换了口令。")
    const references: MessageReference[] = [
      { title: "人物", path: "wiki/entities/人物.md" },
      { title: "概念", path: "wiki/concepts/概念.md" },
      { title: "章纲目录", path: "wiki/outlines/章纲" },
      { title: "第7章 守卫", path: "wiki/chapters/第7章.md" },
    ]
    await render(<ChatMessage message={{ ...message, references }} />)
    expect(host.textContent).toContain("引用资料（4）")
    expect(findButton("第7章 守卫")).toBeUndefined()
    await click("+1 条更多引用...")
    expect(findButton("第7章 守卫")).toBeDefined()
    await act(async () => {
      findButton("第7章 守卫")?.click()
      await expectSelected(nested)
    })
    await click("章纲目录")
    expect(useWikiStore.getState().selectedFile).toBe(`${project.path}/${nested}`)
    await click("引用资料（4）")
    expect(findButton("第7章 守卫")).toBeUndefined()
  })

  it("图片入口优先跳转原始文档，找不到原件时在引用页定位图片", async () => {
    const summary = "wiki/sources/城门.md"
    const image = "media/gates/img-1.png"
    const raw = "raw/sources/资料/gates.txt"
    const orphan = "wiki/sources/古道.md"
    await Promise.all([
      writeFileRaw(`${project.path}/${summary}`, `![城门](${image})\n![城墙](media/gates/img-2.png)`),
      writeFileRaw(`${project.path}/${raw}`, "这是城门的原始资料。"),
      writeFileRaw(`${project.path}/${orphan}`, "![古道](media/old-road/img-1.png)"),
    ])
    const references = [{ title: "城门", path: summary }, { title: "古道", path: orphan }]
    const badgeTitle = (count: number) => `打开第一张图片所在原始文档（本页共 ${count} 张图片）`
    await render(<ChatMessage message={{ ...message, references }} />)
    await expect.poll(async () => {
      await act(async () => {})
      return Boolean(findButton(badgeTitle(2), "title") && findButton(badgeTitle(1), "title"))
    }).toBe(true)

    await act(async () => {
      findButton(badgeTitle(2), "title")?.click()
      await expectSelected(raw)
    })
    expect(useWikiStore.getState()).toMatchObject({ fileContent: "这是城门的原始资料。", pendingScrollImageSrc: `${project.path}/wiki/${image}` })
    await act(async () => {
      findButton(badgeTitle(1), "title")?.click()
      await expectSelected(orphan)
    })
    expect(useWikiStore.getState().pendingScrollImageSrc).toBe("media/old-road/img-1.png")
  })

  it("旧消息从正文恢复去重引用，并从引用列表打开已有资料", async () => {
    const page = "wiki/concepts/城门.md"
    await writeFileRaw(`${project.path}/${page}`, "城门使用新口令。")
    useWikiStore.setState({ activeView: "sources" })
    const content = "见 [[城门|城门条目]]。重复引用 [[城门]]。另见 [[queries/遗失资料]]。"
    await render(<ChatMessage message={{ ...message, content }} />)
    expect(host.textContent).toContain("引用资料（2）")
    const references = findButton("引用资料（2）")!.parentElement!
    expect(findButton("城门条目", "text", references)).toBeDefined()
    expect(findButton("城门", "text", references)).toBeUndefined()
    await act(async () => {
      findButton("城门条目", "text", references)?.click()
      await expectSelected(page)
    })
    await act(async () => findButton("queries/遗失资料", "text", references)?.click())
    expect(useWikiStore.getState().selectedFile).toBe(`${project.path}/${page}`)
  })
})

it("确认批量修改后只写入匹配的章节，展开结果可核对未应用的建议", async () => {
  const chapter = "wiki/chapters/01.md"
  const protectedPage = "wiki/entities/城门.md"
  await writeFileRaw(`${project.path}/${chapter}`, "守卫打开城门。\n守卫打开城门。")
  await writeFileRaw(`${project.path}/${protectedPage}`, "城门在日落后关闭。")
  const edits = [
    [chapter, "打开城门", "关上城门"],
    ["wiki/chapters/未创建.md", "打开城门", "关上城门"],
    [protectedPage, "日落后关闭", "清晨关闭"],
    [chapter, "不存在的句子", "替换不匹配的原文"],
  ]
  const content = [
    "建议调整守卫的动作。",
    ...edits.map(([path, search, replacement]) =>
      `<file_edit path="${path}"><search>${search}</search><replace>${replacement}</replace></file_edit>`,
    ),
  ].join("\n\n")
  await render(<ChatMessage message={{ ...message, content }} projectPath={project.path} />)
  const apply = () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("全部应用"))
  await expect.poll(async () => {
    await act(async () => {})
    return Boolean(apply())
  }).toBe(true)
  expect(await readFileRaw(`${project.path}/${chapter}`)).toBe("守卫打开城门。\n守卫打开城门。")
  await act(async () => {
    apply()!.click()
    await expect.poll(() => readFileRaw(`${project.path}/${chapter}`)).toBe("守卫关上城门。\n守卫关上城门。")
  })
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain("已处理 4 条修改")
  expect(await readFileRaw(`${project.path}/${protectedPage}`)).toBe("城门在日落后关闭。")
  expect(await realFs.fileExists(`${project.path}/wiki/chapters/未创建.md`)).toBe(false)
  const inspected = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(protectedPage))!
  await act(async () => inspected.click())
  expect(host.textContent).toContain("只能修改 wiki/chapters/ 或 wiki/outlines/ 下的文件")
})

describe("流式输出的思考滚动", () => {
  it("用户上滚时保持位置，滚回底部后继续跟随新片段", async () => {
    let scrollHeight = 480
    const frame = async () => act(async () => new Promise<void>((done) => requestAnimationFrame(() => done())))
    await render(<StreamingMessage content="<think>正在比对角色记忆。" />)
    const scroll = host.querySelector<HTMLDivElement>(".overflow-y-auto")!
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => scrollHeight },
      clientHeight: { value: 120 },
    })
    await frame()
    expect(host.textContent).toContain("思考中")
    expect(scroll.scrollTop).toBe(480)

    await act(async () => {
      scroll.scrollTop = 80
      scroll.dispatchEvent(new Event("scroll"))
    })
    scrollHeight = 620
    await render(<StreamingMessage content="<think>正在比对角色记忆。继续核对城门守卫。" />)
    await frame()
    expect(scroll.scrollTop).toBe(80)

    await act(async () => {
      scroll.scrollTop = scrollHeight - scroll.clientHeight
      scroll.dispatchEvent(new Event("scroll"))
    })
    scrollHeight = 700
    await render(<StreamingMessage content="<think>正在比对角色记忆。继续核对城门守卫。已找到对应描写。" />)
    await frame()
    expect(scroll.scrollTop).toBe(700)
  })
})

describe("流式回复中的资料链接", () => {
  it("按资料类型定位已有链接，缺失资料只显示文字", async () => {
    const first = "wiki/entities/渡船.md"
    const fallback = "wiki/queries/停航.md"
    await Promise.all([
      writeFileRaw(`${project.path}/${first}`, "渡船每晚检修一次。"),
      writeFileRaw(`${project.path}/wiki/concepts/渡船.md`, "同名概念。"),
      writeFileRaw(`${project.path}/${fallback}`, "停航时间在日落后。"),
    ])
    await render(<StreamingMessage isStreaming={false} content="见 [[渡船|现有渡船]]、[[停航|航运时间]]，另见 [[缺失资料]]、[[../异常目录|异常链接]]。" />)
    await expect.poll(async () => {
      await act(async () => {})
      return host.querySelector<HTMLElement>('[title="未找到资料：缺失资料"]')?.textContent
    }).toBe("缺失资料")
    expect(findButton("缺失资料")).toBeUndefined()
    expect(findButton("异常链接")).toBeUndefined()
    expect(findButton("现有渡船")).toBeDefined()

    await act(async () => {
      findButton("现有渡船")!.click()
      await expectSelected(first)
    })
    expect(useWikiStore.getState()).toMatchObject({ activeView: "wiki", fileContent: "渡船每晚检修一次。" })
    await act(async () => {
      findButton("航运时间")!.click()
      await expectSelected(fallback)
    })
    expect(useWikiStore.getState().fileContent).toBe("停航时间在日落后。")
  })

  it("引用更新后，查找新链接期间不会打开上一条资料", async () => {
    const original = "wiki/entities/西码头.md"
    const updated = "wiki/entities/东码头.md"
    await writeFileRaw(`${project.path}/${original}`, "西岸停航。")
    const pending = createDeferred<string>()
    const readFromDisk = realFs.readFile
    const read = vi.spyOn(fsCommands, "readFile").mockImplementation(async path => {
      if (path === `${project.path}/${updated}`) return pending.promise
      if (path === `${project.path}/${original}`) return "西岸停航。"
      return readFromDisk(path)
    })
    const content = (target: string) => <StreamingMessage isStreaming={false} content={`见 [[${target}|码头资料]]。`} />
    await render(content("西码头"))
    await act(async () => {
      await expect.poll(() => findButton("码头资料")?.disabled).toBe(false)
      findButton("码头资料")!.click()
      await expectSelected(original)
    })
    await act(async () => useWikiStore.getState().setSelectedFile(null))

    await render(content("东码头"))
    expect(read).toHaveBeenCalledWith(`${project.path}/${updated}`)
    await click("码头资料")
    expect(useWikiStore.getState().selectedFile).toBeNull()

    await act(async () => pending.resolve("东岸仍可出发。"))
    await act(async () => {
      findButton("码头资料")!.click()
      await expectSelected(updated)
    })
    expect(useWikiStore.getState().fileContent).toBe("东岸仍可出发。")
  })
})
