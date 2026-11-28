// @vitest-environment jsdom

// 回归：大纲正文在**阅读态**被吃掉一整节。
//
// 现场：导入后的 D:\QM-BOOK\楚白\QM\outlines\00-设定集.md 与源文件
// E:\高人一等\修改方案\00-设定集.md 逐字节相同（427 行 / 31578 B），
// 也就是说**导入没有丢内容**；丢的是显示——`WikiEditor` 用容错的
// `parseFrontmatter` 切 body（wiki-editor.tsx:764），阅读态再把切过的
// body 交给 `WikiReader`（:829）。正文里的 `---` 是分隔线，却被当成
// frontmatter 围栏，于是标题、用途说明、`## 1. 定位` 表格和三条全书
// 纪律全都不见了，正文直接从 `## 1. 金手指` 开始。
//
// 这一条守的是"用户看得见的那一层"：即使 frontmatter 解析被改坏，
// 只要阅读态渲染不出文档自带的标题与首节，这里就会红。

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { WikiEditor } from "./wiki-editor"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * 真实文件的结构（行号与盘上一致，这一点是关键）：
 * 第 6 行的 `---` 正好落在 parseFrontmatter 容错分支的门槛
 * `lineNumberAt() > 6` 上，6 > 6 为假 → 旧实现放行并切掉它。
 */
const SETTING_DOC = [
  "# 《高人一等》设定集（修订版 v1）", // 1
  "", // 2
  "> 用途：这是往下写每一章都要对照的“宪法”。", // 3
  "> 适用范围：番茄/七猫签约向男频爽文。", // 4
  "", // 5
  "---", // 6 ← 分隔线，不是 frontmatter 围栏
  "", // 7
  "## 0. 定位", // 8
  "",
  "| 项 | 内容 |",
  "| --- | --- |",
  "| 类型 | 男频穿越玄幻 · 宠妻萌娃 + 打脸复仇 |",
  "",
  "**全书纪律（三条，写崩了先回来读这三条）**",
  "",
  "1. 打脸要打在欠打的人身上，力度跟恶行对等。",
  "2. 金手指的规则一次都不许破。",
  "3. 每一个“爽”都要有代价。",
  "",
  "---", // 24 ← 分隔线
  "",
  "## 1. 金手指：高人一等令牌（重订）",
  "",
  "### 1.1 规则表（全书必须遵守）",
  "",
  "| 项 | 设定 |",
  "| --- | --- |",
  "| 触发 | 濒死时 |",
  "",
].join("\n")

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useWikiStore.setState(useWikiStore.getInitialState())
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  document.body.removeChild(container)
})

describe("大纲阅读态不丢正文", () => {
  it("文档自带的标题、0.定位 表格和全书纪律都要渲染出来", async () => {
    await act(async () => {
      root.render(
        <WikiEditor content={SETTING_DOC} onSave={() => {}} defaultMode="read" />,
      )
    })

    const text = container.textContent ?? ""

    // 标题：旧实现把这一行当 frontmatter 吃掉了。
    expect(text).toContain("《高人一等》设定集（修订版 v1）")
    // 用途说明。
    expect(text).toContain("这是往下写每一章都要对照的“宪法”")
    // 整节 0. 定位（表格）+ 三条全书纪律。
    expect(text).toContain("0. 定位")
    expect(text).toContain("男频穿越玄幻 · 宠妻萌娃 + 打脸复仇")
    expect(text).toContain("全书纪律（三条，写崩了先回来读这三条）")
    expect(text).toContain("打脸要打在欠打的人身上，力度跟恶行对等。")
    expect(text).toContain("金手指的规则一次都不许破。")
    expect(text).toContain("每一个“爽”都要有代价。")
    // 后面的章节也要在（确认不是整篇都没渲染）。
    expect(text).toContain("1. 金手指：高人一等令牌（重订）")
    expect(text).toContain("1.1 规则表（全书必须遵守）")
    expect(text).toContain("濒死时")
  })
})

it("富文本大纲右键替换字面匹配，可撤销并从选区应用格式", async () => {
  const originalRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect")
  const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects")
  const rect = new DOMRect(40, 80, 50, 16)
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect })
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] })
  try {
    const save = vi.fn()
    await act(async () => {
      root.render(<WikiEditor content="渡口+东岸与渡口+东岸。" defaultMode="edit" formatToolbar onSave={save} />)
    })
    const editor = () => container.querySelector<HTMLElement>('[data-outline-milkdown="true"]')!
    await act(async () => expect.poll(() => editor()?.textContent).toBe("渡口+东岸与渡口+东岸。"))
    expect(save).not.toHaveBeenCalled()

    const contextAction = async (label: string) => {
      await act(async () => editor().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 80 })))
      const action = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        .find(item => item.textContent === label)
      expect(action).toBeDefined()
      await act(async () => action!.click())
    }
    const fill = (label: string, value: string) => {
      const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }
    await contextAction("替换")
    await act(async () => {
      fill("查找正文", "渡口+东岸")
      fill("替换内容", "西渡口")
    })
    expect(container.querySelector("[data-find-bar]")?.textContent).toContain("1/2")
    const replaceAll = [...container.querySelectorAll<HTMLButtonElement>("[data-find-bar] button")]
      .find(item => item.textContent === "全部")!
    await act(async () => replaceAll.click())
    expect(editor().textContent).toBe("西渡口与西渡口。")
    await contextAction("撤销")
    expect(editor().textContent).toBe("渡口+东岸与渡口+东岸。")
    await contextAction("重做")
    expect(editor().textContent).toBe("西渡口与西渡口。")
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="关闭查找"]')!.click())
    await contextAction("全选")
    await act(async () => document.dispatchEvent(new Event("selectionchange")))
    const bold = container.querySelector<HTMLButtonElement>('[aria-label="加粗"]')!
    expect(bold).not.toBeNull()
    await act(async () => bold.click())
    expect(editor().querySelector("strong")?.textContent).toBe("西渡口与西渡口。")
  } finally {
    if (originalRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", originalRect)
    else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect")
    if (originalRects) Object.defineProperty(Range.prototype, "getClientRects", originalRects)
    else Reflect.deleteProperty(Range.prototype, "getClientRects")
  }
})

it("阅读视图解析文档导航、资料元数据和 Markdown 扩展", async () => {
  const project = await createTempProject("wiki-reader-navigation")
  try {
    const chapter = `${project.path}/wiki/chapters/夜渡.md`
    const raw = `${project.path}/raw/sources/港口/潮位.csv`
    await writeFileRaw(chapter, "# 夜渡\n\n舷梯已经升起。")
    await writeFileRaw(raw, "time,height")
    useWikiStore.setState({ project: { id: "reader", name: "夜渡", path: project.path } })
    useWikiStore.getState().setFileTree(await realFs.listDirectory(project.path))
    const markdown = [
      "---", "title: 渡口核对", "type: outline", "tags: [渡船, 航道]", "created: 2026-11-01", "description: 校对两份记录",
      "origin: 港口登记", 'sources: ["[[潮位.csv|潮位.csv]]", "地图.json", "命令.py", "港口.png", "记录.mp4", "广播.mp3", "旧说明.txt", "附件.bin"]',
      'related: ["[[chapters/夜渡|夜渡的章节]]", "[[缺失条目]]"]', "港口编号: [东, 西]", "---", "",
      "# 夜间渡口", "", "见 [[chapters/夜渡|开始夜渡]]。", "", "[跳转遗失标记](#%AF)", "",
      '强调：<u>停航</u>、==先归档==、<span style="color:#112233">西岸</span>、<sup>一</sup><sub>二</sub>。',
      "", '<p style="text-align:right">值班负责人</p>', "", "> 渡口仅供人员通过。", "",
      "1. 清点乘客", "2. 检查泊位", "", "| 泊位 | 状态 |", "| --- | --- |", "| 东岸 | 禁停 |", "",
      "~~~text", "本表是夜班交接记录", "~~~", "",
      "![渡口图](https://fixture.invalid/dock.png)",
    ].join("\n")
    const save = vi.fn()
    await act(async () => root.render(<WikiEditor content={markdown} onSave={save} defaultMode="read" />))
    expect(container.textContent).toContain("校对两份记录")
    expect(container.textContent).toContain("港口登记")
    expect(container.textContent).toContain("东, 西")
    expect(container.querySelector("u")?.textContent).toBe("停航")
    expect(container.querySelector("mark")?.textContent).toBe("先归档")
    expect(container.querySelector("span[style*='color']")?.textContent).toBe("西岸")
    expect(container.querySelector("sup")?.textContent).toBe("一")
    expect(container.querySelector("sub")?.textContent).toBe("二")
    expect(container.querySelector("span[style*='text-align: right']")?.textContent).toBe("值班负责人")
    expect(container.querySelector("table td")?.textContent).toBe("东岸")
    expect(container.querySelector("pre code")?.textContent).toContain("夜班交接记录")
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("渡口图")
    const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label)!
    await act(async () => button("潮位.csv").click())
    expect(useWikiStore.getState().selectedFile).toBe(raw)
    await act(async () => button("地图.json").click())
    expect(useWikiStore.getState().selectedFile).toBe(raw)
    await act(async () => button("夜渡的章节").click())
    expect(useWikiStore.getState().selectedFile).toBe(chapter)
    await act(async () => useWikiStore.getState().setSelectedFile(null))
    const textLink = [...container.querySelectorAll("a")].find(item => item.textContent === "开始夜渡")!
    await act(async () => textLink.click())
    expect(useWikiStore.getState().selectedFile).toBe(chapter)
    await act(async () => container.querySelector<HTMLAnchorElement>('a[href="#%AF"]')!.click())
    expect(useWikiStore.getState().selectedFile).toBe(chapter)
    expect(save).not.toHaveBeenCalled()
  } finally {
    await project.cleanup()
  }
})
