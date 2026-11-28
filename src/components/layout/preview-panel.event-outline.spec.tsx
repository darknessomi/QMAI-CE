// @vitest-environment jsdom

/**
 * 章节区「生成章节细纲」的新契约：**请求进 AI 对话，结果在 AI 对话框里生成**。
 *
 * ── 这个文件原来是 2099 行的全流程用例 ──
 * 它守的是旧链路：点按钮 → 本地调模型 → 结果渲染成卡片挂在章节正文区顶部 →
 * 确认 → 就地写出正文。用户 2026-10-13 明确推翻了这条形态（缺陷描述：截图里
 * 细纲内容出现在**章节正文区**，而正确形态是「点击该图标后，内容直接在 AI 对话中
 * 发送，随后生成的内容在 AI 对话框中显示」）。于是本地生成、任务 store、卡片区、
 * 「确认细纲 → 就地写正文」整条链一起拆除（拆除清单与理由见 preview-panel.tsx
 * 里 handleSubmitEventOutline 上面那段注释）。
 *
 * 用例随之重写，现在只守两件事：
 * 1. **投递**：投给谁（AI 对话）、投什么（完整提示词 + 给用户看的一句）、
 *    什么时候**不**投（取消、模型不可用）；
 * 2. **正文区不再出现细纲**：既没有卡片节点，源代码里也不再引用那三个模块 ——
 *    第二条是防「改回去」的关键，因为渲染断言只能证明"这一次没渲染出来"。
 *
 * ── 为什么是渲染断言而不是源码文本断言 ──
 * 「点按钮弹向导、提交真的投递了」全是行为，源码里出现 `requestComposerSend`
 * 这个字符串证明不了其中任何一条（preview-panel.chapter-toolbar.spec.tsx 的注释里
 * 记录过同类教训：把入口包成 `{false ? … : null}` 时源码断言依然全绿）。
 * 源码断言只用在**否定**上（"这个文件里不该再有 X"），那里它才是最合适的工具。
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PreviewPanel } from "@/components/layout/preview-panel"
import { useWikiStore } from "@/stores/wiki-store"
import { useChatStore } from "@/stores/chat-store"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useDeAiTaskStore } from "@/stores/de-ai-task-store"
import { useOutlineGenerationStore } from "@/stores/outline-generation-store"
import { streamChat } from "@/lib/llm-client"
import { saveDeAiSkillConfig, type DeAiSkill } from "@/lib/novel/de-ai-skill-library"
import { ingestChapter, ingestOutline } from "@/lib/novel/chapter-ingest"
import { resolveOutlineIngestIdentity } from "@/lib/novel/outline-ingest-utils"
import { normalizeChapterSnapshot } from "@/lib/novel/snapshot-format"
import { getOpenDocumentGuard } from "@/lib/mcp/open-document"
import { buildEventOutlinePrompt } from "@/lib/novel/event-outline"
import { runPreCloseFlushes } from "@/lib/pre-close-flush"
import { createDeferred } from "@/test-helpers/deferred"
import {
  DEFAULT_BODY_FONT_PX, DEFAULT_BODY_LETTER_SPACING, DEFAULT_BODY_LINE_HEIGHT,
  DEFAULT_BODY_MARGIN_X, DEFAULT_BODY_SAFE_BOTTOM,
} from "@/lib/font-settings"

const fixture = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  writeFileIfAbsent: vi.fn(),
  createDirectory: vi.fn(),
  deleteFile: vi.fn(),
  listDirectory: vi.fn(),
  fileExists: vi.fn(),
}))
const typographyStore = vi.hoisted(() => ({
  set: vi.fn(async (_key: string, _value: unknown) => undefined),
  remove: vi.fn(async (_key: string) => true),
}))
const deAiFixture = vi.hoisted(() => ({ skills: [] as DeAiSkill[] }))

vi.mock("@/commands/fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/commands/fs")>(),
  readFile: fixture.readFile,
  writeFile: fixture.writeFile,
  writeFileAtomic: fixture.writeFileAtomic,
  writeFileIfAbsent: fixture.writeFileIfAbsent,
  createDirectory: fixture.createDirectory,
  deleteFile: fixture.deleteFile,
  listDirectory: fixture.listDirectory,
  fileExists: fixture.fileExists,
}))
vi.mock("@/lib/novel/chapter-ingest", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/novel/chapter-ingest")>(),
  ingestChapter: vi.fn(),
  ingestOutline: vi.fn(),
}))
vi.mock("@/components/skill-library/use-de-ai-skill-options", () => ({
  useDeAiSkillOptions: () => ({ loading: false, skills: deAiFixture.skills, effectiveName: "未启用", currentSkillId: null, defaultSkillId: null, loadError: "" }),
}))
vi.mock("@/lib/llm-client", async (original) => ({
  ...await original<typeof import("@/lib/llm-client")>(), streamChat: vi.fn(),
}))
vi.mock("@/lib/novel/de-ai-skill-library", async (original) => {
  const library = await original<typeof import("@/lib/novel/de-ai-skill-library")>()
  return {
    ...library,
    loadDeAiSkillConfig: async () => library.normalizeDeAiSkillConfig({ projectSkills: deAiFixture.skills }),
    saveDeAiSkillConfig: vi.fn(),
  }
})
vi.mock("@/lib/web-store", async (original) => ({
  ...await original<typeof import("@/lib/web-store")>(),
  getStore: async () => ({ get: async () => null, set: typographyStore.set, delete: typographyStore.remove, save: async () => undefined }),
}))

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const project = { id: "event-outline-spec", name: "测试书", path: "C:/test-book" }
/** 编辑器里一开始打开的那一章（第 16 章，章节区的规范命名）。 */
const openChapterPath = `${project.path}/wiki/chapters/第16章.md`
const CHAPTER = "---\ntype: chapter\nchapter_number: 16\nchapter_status: draft\n---\n\n# 第16章 实际章名\n\n　　雨停了。"

/*
 * 「writing」这一档的模型解析要求模型**已注册**（resolveNovelModel → isModelKeyRegistered），
 * 只设 apiKey/model 是不够的：那样 hasUsableLlm 会判为不可用，于是测的就不是投递
 * 而是"未配置模型"的报错分支了。写法照 outline-chat-panel.spec.tsx 的既有做法。
 */
const USABLE_PROVIDER_CONFIGS = {
  openai: {
    apiKey: "test-key",
    enabled: true,
    savedModels: [{ id: "gpt-4o", model: "gpt-4o", name: "GPT-4o", createdAt: 1 }],
  },
}

let container: HTMLDivElement
let root: Root
const rangeRect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect")
const rangeRects = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects")

/**
 * 章节库种两个已存在的章节（第001/第003章），让「默认章号」有唯一正确答案 4。
 *
 * 走的是 flattenMdFiles(fileTree) → pickChapterLibraryFiles → resolveNextChapterNumber，
 * 所以只要往 fileTree 里放章节文件即可，不需要真的去 mock listDirectory 的递归输出。
 */
function seedChapterLibrary() {
  useWikiStore.setState({
    fileTree: [
      { name: "第001章.md", path: `${project.path}/wiki/chapters/第001章.md`, is_dir: false },
      { name: "第003章.md", path: `${project.path}/wiki/chapters/第003章.md`, is_dir: false },
    ],
  })
}

async function mount(content = CHAPTER): Promise<void> {
  useWikiStore.setState({
    project,
    selectedFile: openChapterPath,
    novelMode: true,
    activeView: "wiki",
    aiChatModel: "gpt-4o",
    providerConfigs: USABLE_PROVIDER_CONFIGS,
    llmConfig: { ...useWikiStore.getInitialState().llmConfig, provider: "openai", apiKey: "test-key", model: "gpt-4o" },
    novelConfig: { ...useWikiStore.getInitialState().novelConfig, draftMemoryHintSeen: true, inspirationHintSeen: true },
  })
  fixture.readFile.mockResolvedValue(content)
  await act(async () => { root.render(<PreviewPanel />) })
  await act(async () => { await new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame())) })
}

function button(label: string, scope: ParentNode = container) {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((item) => (
    item.getAttribute("aria-label") === label || item.textContent?.trim() === label
  ))
  expect(found, `应有可操作的「${label}」入口`).toBeDefined()
  return found!
}

describe("章节预览的 AI 不读取开关", () => {
  it("立即将标记写入源文档并停用提取入口，取消后恢复", async () => {
    await mount()
    let disk = CHAPTER
    fixture.readFile.mockImplementation(async (path: string) => path === openChapterPath ? disk : "")
    fixture.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      if (path === openChapterPath) disk = content
    })
    expect(button("选中").getAttribute("aria-pressed")).toBe("false")
    expect(button("提取记忆").disabled).toBe(false)

    await act(async () => {
      button("选中").click()
      await expect.poll(() => disk).toContain("ai_exclude: true")
    })
    expect(button("已选中（AI 不读取）").getAttribute("aria-pressed")).toBe("true")
    expect(button("提取记忆").disabled).toBe(true)
    expect(disk).toContain("chapter_status: draft")
    expect(disk).toContain("雨停了。")

    await act(async () => {
      button("已选中（AI 不读取）").click()
      await expect.poll(() => disk).not.toContain("ai_exclude: true")
    })
    expect(button("选中").getAttribute("aria-pressed")).toBe("false")
    expect(button("提取记忆").disabled).toBe(false)
    expect(disk).toContain("雨停了。")
  })
})

describe("章节工具栏保存和提取", () => {
  it("一键排版写入正文，首次写入失败时可从状态行重试", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    await mount(CHAPTER.replace("　　雨停了。", "雨停了。\n\n石桥被雾包围。"))
    fixture.writeFileAtomic.mockRejectedValueOnce(new Error("目录不可写"))
    await click("一键排版")
    expect(container.textContent).toContain("保存失败，修改尚未保存")
    expect(fixture.writeFileAtomic).toHaveBeenCalledExactlyOnceWith(
      openChapterPath,
      expect.stringContaining("　　雨停了。\n　　石桥被雾包围。"),
    )

    await click("重试保存")
    expect(fixture.writeFileAtomic).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain("保存失败，修改尚未保存")
    expect(useWikiStore.getState().fileContent).toContain("chapter_status: draft")
  })

  it("取消标题编辑后不写入，确认后同步标题和规范文件名", async () => {
    await mount()
    const titleButton = () => container.querySelector<HTMLButtonElement>('button[title^="编辑标题："]')!
    const editTitle = async (value: string, key: "Escape" | "Enter") => {
      await act(async () => titleButton().click())
      const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="章节标题"]')!
      await act(async () => setTextarea(input, value))
      await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })))
    }
    await editTitle("未提交标题", "Escape")
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
    expect(titleButton().textContent).toContain("实际章名")

    const nextPath = `${project.path}/wiki/chapters/第16章-雾过石桥.md`
    fixture.readFile.mockImplementation(async (path: string) => path === nextPath
      ? fixture.writeFileAtomic.mock.calls.find(([written]) => written === nextPath)?.[1] ?? CHAPTER
      : CHAPTER)
    await editTitle("雾过石桥", "Enter")
    expect(fixture.writeFileAtomic).toHaveBeenCalledWith(nextPath, expect.stringContaining("# 第16章-雾过石桥"))
    expect(fixture.deleteFile).toHaveBeenCalledExactlyOnceWith(openChapterPath)
    expect(useWikiStore.getState().selectedFile).toBe(nextPath)
    expect(titleButton().textContent).toContain("雾过石桥")
  })

  it("提取草稿记忆先定稿，并以独立的状态报告提取失败", async () => {
    await mount()
    vi.mocked(ingestChapter).mockResolvedValue({ snapshot: null, failReason: "invalid_chapter_number" })
    await act(async () => {
      button("提取记忆").click()
      await expect.poll(() => useWikiStore.getState().finalChapterSave?.phase).toBe("ingest_no_chapter_number")
    })
    const [savedPath, savedChapter] = fixture.writeFileAtomic.mock.calls[0]
    expect(savedChapter).toContain("chapter_status: final")
    expect(ingestChapter).toHaveBeenCalledExactlyOnceWith(project.path, savedPath, expect.anything(), expect.any(AbortSignal), 16)
    expect(useImportProgressStore.getState().tasks.at(-1)).toMatchObject({ status: "error", completed: 0, total: 1 })
    expect(container.textContent).toContain("快照生成失败")
  })

  it("定稿章节未配置模型时提示原因，提取异常后可以重试成功", async () => {
    const final = CHAPTER.replace("chapter_status: draft", "chapter_status: final")
    await mount(final)
    vi.mocked(ingestChapter).mockRejectedValueOnce(new Error("记忆服务超时")).mockResolvedValueOnce({
      snapshot: normalizeChapterSnapshot({ chapterNumber: 16, summary: "雨停了。" }),
    })
    await act(async () => useWikiStore.setState({ aiChatModel: "", defaultLlmModel: "", providerConfigs: {} }))
    await act(async () => {
      button("提取记忆").click()
      await expect.poll(() => useWikiStore.getState().finalChapterSave?.phase).toBe("ingest_no_llm")
    })
    expect(ingestChapter).not.toHaveBeenCalled()
    await act(async () => useWikiStore.setState({ aiChatModel: "gpt-4o", providerConfigs: USABLE_PROVIDER_CONFIGS }))
    await act(async () => {
      button("提取记忆").click()
      await expect.poll(() => useWikiStore.getState().finalChapterSave?.phase).toBe("ingest_failed")
    })
    expect(useImportProgressStore.getState().tasks.at(-1)).toMatchObject({ status: "error", error: "记忆服务超时" })
    await act(async () => {
      button("提取记忆").click()
      await expect.poll(() => useWikiStore.getState().finalChapterSave?.phase).toBe("ingested")
    })
    expect(useImportProgressStore.getState().tasks).toContainEqual(expect.objectContaining({ status: "done", completed: 1 }))
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
    expect(useWikiStore.getState().fileContent).toBe(final)
  })
})

describe("章节工具栏字体设置", () => {
  const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="字体设置"]')

  async function setTypography(label: string, value: string) {
    const slider = panel()!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await act(async () => {
      slider.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
      setInput(slider, value)
    })
  }

  it("一次调整多个参数后立即关闭浮层，仍保存全部最新值", async () => {
    await mount()
    typographyStore.set.mockClear()
    await click("字体设置")
    expect(panel()).not.toBeNull()
    await setTypography("正文字号", "23")
    await setTypography("行间距", "2.2")
    await setTypography("字间距", "1.5")
    await setTypography("左右边距", "36")
    await setTypography("底部安全距离", "70")
    expect(panel()?.querySelector('[data-ui-typography-value="正文字号"]')?.textContent).toBe("23px")
    expect(panel()?.querySelector('[data-ui-typography-value="行间距"]')?.textContent).toBe("2.20")
    expect(useWikiStore.getState()).toMatchObject({
      uiBodyFontPx: 23, uiBodyLineHeight: 2.2, uiBodyLetterSpacing: 1.5, uiBodyMarginX: 36, uiBodySafeBottom: 70,
    })
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(panel()).toBeNull()
    expect(typographyStore.set.mock.calls).toEqual(expect.arrayContaining([
      ["uiBodyFontPx", 23], ["uiBodyLineHeight", 2.2], ["uiBodyLetterSpacing", 1.5], ["uiBodyMarginX", 36], ["uiBodySafeBottom", 70],
    ]))
  })

  it("恢复默认和跟随窗口的边距后，关窗前主动刷盘", async () => {
    await mount()
    typographyStore.set.mockClear()
    typographyStore.remove.mockClear()
    await act(async () => useWikiStore.setState({
      uiBodyFontPx: 23, uiBodyLineHeight: 2.2, uiBodyLetterSpacing: 1.5, uiBodyMarginX: 36, uiBodySafeBottom: 70,
    }))
    await click("字体设置")
    await act(async () => button("默认设置", panel()!).click())
    expect(useWikiStore.getState()).toMatchObject({
      uiBodyFontPx: DEFAULT_BODY_FONT_PX,
      uiBodyLineHeight: DEFAULT_BODY_LINE_HEIGHT,
      uiBodyLetterSpacing: DEFAULT_BODY_LETTER_SPACING,
      uiBodyMarginX: DEFAULT_BODY_MARGIN_X,
      uiBodySafeBottom: DEFAULT_BODY_SAFE_BOTTOM,
    })
    expect(panel()?.querySelector('[data-ui-typography-value="左右边距"]')?.textContent).toBe("跟随窗口")

    await act(async () => { expect(await runPreCloseFlushes()).toMatchObject({ failed: 0 }) })
    expect(typographyStore.set.mock.calls).toEqual(expect.arrayContaining([
      ["uiBodyFontPx", DEFAULT_BODY_FONT_PX], ["uiBodyLineHeight", DEFAULT_BODY_LINE_HEIGHT],
      ["uiBodyLetterSpacing", DEFAULT_BODY_LETTER_SPACING], ["uiBodySafeBottom", DEFAULT_BODY_SAFE_BOTTOM],
    ]))
    expect(typographyStore.remove).toHaveBeenCalledExactlyOnceWith("uiBodyMarginX")
    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })))
    expect(panel()).toBeNull()
  })
})

describe("章节去AI味", () => {
  const skill: DeAiSkill = {
    id: "project:fixture-style", name: "短句修整", description: "保留事件，只删赘词",
    content: "逐句修整，不改变事件。", source: "project", templateId: "",
  }

  async function startRewrite() {
    deAiFixture.skills = [skill]
    await mount()
    await click("去AI味")
    const choice = container.querySelector<HTMLButtonElement>('[role="option"]')!
    expect(choice.textContent).toContain(skill.name)
    await act(async () => choice.click())
  }

  it("选择技能后生成预览，另存时保留已有稿，确认后才写入原章", async () => {
    const first = "雨停后，石桥从雾里露出来。"
    const second = "雨声停了，石桥还淹在雾里。"
    const chat = vi.mocked(streamChat)
    chat.mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(first)
      callbacks.onDone()
    }).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(second)
      callbacks.onDone()
    })
    fixture.writeFileIfAbsent.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await startRewrite()
    expect(chat.mock.calls[0][1].some(message => typeof message.content === "string" && message.content.includes(skill.content))).toBe(true)
    expect(saveDeAiSkillConfig).toHaveBeenCalledWith(project.path, expect.objectContaining({ lastChapterDeAiSkillId: skill.id }))
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain("去AI味")
    const draft = `${project.path}/wiki/chapters/第16章-去AI味稿`
    await act(async () => button("另存草稿", dialog).click())
    expect(fixture.writeFileIfAbsent.mock.calls).toEqual([[`${draft}.md`, first], [`${draft}-2.md`, first]])
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()

    await act(async () => button("重新生成", dialog).click())
    expect(chat).toHaveBeenCalledTimes(2)
    expect(useDeAiTaskStore.getState().tasks[0]).toMatchObject({ status: "ready", candidateContent: second })
    await act(async () => button("确认当前章", document).click())
    expect(fixture.writeFileAtomic).toHaveBeenCalledWith(openChapterPath, expect.stringContaining(second))
    expect(useDeAiTaskStore.getState().tasks).toEqual([])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it("模型未返回正文时记录失败，原章内容保留", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onDone())
    await startRewrite()
    expect(useDeAiTaskStore.getState().tasks[0]).toMatchObject({ status: "failed", error: "去AI味未返回正文" })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
  })
})

describe("章节正文续写与润色", () => {
  async function openContinuation() {
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[data-ui-test-indent]')!
    await act(async () => {
      editor.focus()
      editor.setSelectionRange(editor.value.length, editor.value.length)
      editor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 70, clientY: 80 }))
    })
    const menu = container.querySelector('[role="menu"]')!
    await act(async () => button("续写", menu).click())
    const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-label="续写"]')
    expect(dialog).not.toBeNull()
    return dialog!
  }

  it("续写接收截断后的文本，确认插入才保存原章", async () => {
    const chat = vi.mocked(streamChat)
    chat.mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken("石桥从雾里露出来。")
      callbacks.onFinishReason?.("length")
      callbacks.onError(new Error("输出被截断"))
    })
    await mount()
    const dialog = await openContinuation()
    const input = dialog.querySelector<HTMLInputElement>("input")!
    await act(async () => setInput(input, "从石桥接下去"))
    await act(async () => button("续写", dialog).click())
    const [, messages, , signal] = chat.mock.calls[0]
    expect(messages.map(message => message.content).join("\n")).toContain("雨停了。")
    expect(messages.map(message => message.content).join("\n")).toContain("从石桥接下去")
    expect(signal?.aborted).toBe(false)
    expect(dialog.textContent).toContain("已截断")
    expect(dialog.textContent).toContain("石桥从雾里露出来。")
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()

    await act(async () => button("插入正文", dialog).click())
    expect(fixture.writeFileAtomic).toHaveBeenCalledWith(openChapterPath, expect.stringContaining("雨停了。"))
    expect(fixture.writeFileAtomic.mock.calls[0][1]).toContain("石桥从雾里露出来。")
    expect(container.querySelector('[role="dialog"][aria-label="续写"]')).toBeNull()
  })

  it("续写失败可重试，主动停止时保留已有候选文本", async () => {
    const chat = vi.mocked(streamChat)
    vi.spyOn(console, "error").mockImplementation(() => {})
    chat.mockRejectedValueOnce(new Error("连接中断")).mockImplementationOnce(async (_config, _messages, callbacks, signal) => {
      callbacks.onToken("夜里还有潮声。")
      await new Promise<void>(resolve => signal?.addEventListener("abort", () => {
        callbacks.onDone()
        resolve()
      }, { once: true }))
    })
    await mount()
    const dialog = await openContinuation()
    await act(async () => button("续写", dialog).click())
    expect(dialog.textContent).toContain("续写失败：连接中断")
    await act(async () => button("续写", dialog).click())
    expect(dialog.textContent).toContain("夜里还有潮声。")
    await act(async () => button("停止", dialog).click())
    expect(chat.mock.calls[1][3]?.aborted).toBe(true)
    expect(dialog.querySelector('[data-continuation-candidate="true"]')?.textContent).toContain("夜里还有潮声。")
    expect(button("插入正文", dialog)).toBeTruthy()
    await act(async () => button("关闭续写", dialog).click())
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("外部更新正文后拒绝在旧锚点插入续写，编辑区保留新文件", async () => {
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken("船长一声令下，众人收起了舷梯。")
      callbacks.onDone()
    })
    await mount()
    const guard = getOpenDocumentGuard(openChapterPath)!
    expect(guard.isDirty()).toBe(false)
    const dialog = await openContinuation()
    await act(async () => button("续写", dialog).click())
    expect(dialog.textContent).toContain("众人收起了舷梯")
    const remote = CHAPTER.replace("雨停了。", "作者已在阅读窗口改写了结尾。")
    await act(async () => {
      fixture.readFile.mockResolvedValue(remote)
      guard.applyMarkdown(remote)
    })
    expect(guard.getMarkdown?.()).toContain("作者已在阅读窗口改写了结尾。")
    expect(guard.isDirty()).toBe(false)
    await act(async () => button("插入正文", dialog).click())
    expect(dialog.textContent).toMatch(/原文.*变|正文.*变|不能插入/)
    expect(useWikiStore.getState().fileContent).toBe(remote)
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("在选区润色后只替换选中的一段正文，保留上下文", async () => {
    const chat = vi.mocked(streamChat)
    chat.mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken("雨声渐息。")
      callbacks.onDone()
    })
    await mount(CHAPTER + "\n\n　　木船等在岸边。")
    const editor = container.querySelector<HTMLTextAreaElement>('textarea[data-ui-test-indent]')!
    await act(async () => {
      editor.focus()
      const at = editor.value.indexOf("雨停了。")
      editor.setSelectionRange(at, at + "雨停了。".length)
      editor.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    })
    const toolbar = container.querySelector('[data-selection-toolbar="true"]')!
    await act(async () => button("AI润色", toolbar).click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain("AI润色预览")
    expect(chat.mock.calls[0][1].map(message => message.content).join("\n")).toContain("雨停了。")
    expect(chat.mock.calls[0][1].map(message => message.content).join("\n")).not.toContain("木船等在岸边。")
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
    await act(async () => button("替换选中文本", dialog).click())
    const [[path, content]] = fixture.writeFileAtomic.mock.calls
    expect(path).toBe(openChapterPath)
    expect(content).toContain("雨声渐息。")
    expect(content).toContain("木船等在岸边。")
    expect(content).not.toContain("雨停了。")
  })
})

async function click(label: string) {
  await act(async () => { button(label).click() })
}

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

function setTextarea(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

/** 向导是 Radix Dialog，内容被 **portal 到 document.body**，不在 container 里。 */
function dialogRoot(): ParentNode {
  return document.body
}

/**
 * 走完「点按钮 → 填向导 → 提交」，返回这次投递出去的请求。
 *
 * 断言的是**投递**（chat-store 的 pendingComposerSend）而不是某次 mock 调用的参数：
 * 新链路里已经没有任何本地生成函数可 mock，真实的产出就是那条队列。
 */
async function submitWizard(options: { requirement?: string; chapterNumber?: string; targetWords?: string } = {}) {
  await click("生成章节细纲")
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog, "点「生成章节细纲」应弹出向导").not.toBeNull()
  if (options.chapterNumber) {
    await act(async () => { setInput(document.querySelector('input[aria-label="目标章节"]')!, options.chapterNumber!) })
  }
  if (options.targetWords) {
    await act(async () => { setInput(document.querySelector('input[aria-label="本章目标字数"]')!, options.targetWords!) })
  }
  if (options.requirement) {
    await act(async () => { setTextarea(document.querySelector('textarea[aria-label="本章想法/硬要求"]')!, options.requirement!) })
  }
  await act(async () => { button("生成细纲", dialogRoot()).click() })
  await act(async () => { await Promise.resolve() })
  return useChatStore.getState().pendingComposerSend
}

beforeEach(() => {
  Object.values(fixture).forEach((command) => command.mockReset())
  fixture.listDirectory.mockResolvedValue([])
  fixture.fileExists.mockResolvedValue(false)
  vi.mocked(ingestChapter).mockReset()
  vi.mocked(ingestOutline).mockReset()
  vi.mocked(streamChat).mockReset()
  vi.mocked(saveDeAiSkillConfig).mockClear()
  deAiFixture.skills = []
  useDeAiTaskStore.setState(useDeAiTaskStore.getInitialState())
  useImportProgressStore.setState(useImportProgressStore.getInitialState())
  useOutlineGenerationStore.setState(useOutlineGenerationStore.getInitialState())
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  // jsdom 不提供 Range 布局接口，大纲编辑器在 selectionchange 时会读取它们。
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() })
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] })
  useWikiStore.setState(useWikiStore.getInitialState())
  /*
   * AI 对话的 store 也要归零：本文件断言的是 pendingComposerSend，
   * 不清的话上一条用例投递的请求会漏到下一条里（`not.toBeNull()` 类断言会假绿）。
   */
  useChatStore.setState({ conversations: [], activeConversationId: null, messages: [], pendingComposerSend: null })
  seedChapterLibrary()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { useWikiStore.setState({ selectedFile: null, fileContent: "" }) })
  await act(async () => { root.unmount() })
  container.remove()
  // 向导 portal 挂在 document.body 上，卸载后可能留下残余节点；
  // 留着会让下一条用例的 `[role="dialog"]` 查到上一轮的对话框。
  document.body.innerHTML = ""
  if (rangeRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", rangeRect)
  else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect")
  if (rangeRects) Object.defineProperty(Range.prototype, "getClientRects", rangeRects)
  else Reflect.deleteProperty(Range.prototype, "getClientRects")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("大纲预览的 HTML 伴生文件", () => {
  const firstPath = `${project.path}/wiki/outlines/卷纲/渡口.md`
  const secondPath = `${project.path}/wiki/outlines/卷纲/山路.md`
  const firstHtml = firstPath.replace(/\.md$/, ".html")
  const secondHtml = secondPath.replace(/\.md$/, ".html")
  const outline = "# 渡口大纲\n\n保留正文原件。"
  const html = (title: string) => `<!DOCTYPE html><html><body><h1>${title}</h1></body></html>`
  const frame = () => container.querySelector<HTMLIFrameElement>("iframe")!

  async function select(path: string) {
    await act(async () => useWikiStore.getState().setSelectedFile(path))
  }

  it("从大纲工具栏提取记忆，模型失败能重试并查看该篇快照", async () => {
    await mount()
    const identity = await resolveOutlineIngestIdentity(project.path, firstPath)
    const snapshot = normalizeChapterSnapshot({ summary: "东岸渡口需要灯标。" }, {
      chapterId: `outline:${identity.chapterNumber}`, chapterNumber: identity.chapterNumber,
    })!
    let hasSnapshot = false
    fixture.fileExists.mockImplementation(async (path: string) => hasSnapshot && path === identity.snapshotJsonPath)
    fixture.readFile.mockImplementation(async (path: string) => {
      if (path === identity.snapshotJsonPath && hasSnapshot) return JSON.stringify(snapshot)
      if (path === firstPath) return outline
      throw new Error("测试文件不存在")
    })
    const extraction = createDeferred<Awaited<ReturnType<typeof ingestOutline>>>()
    const noModel = { snapshot: null, truncated: false, originalLength: 0, bodyLength: 0, bodyBudget: 0, failureReason: "no_llm" as const }
    const ingest = vi.mocked(ingestOutline).mockResolvedValueOnce(noModel).mockReturnValueOnce(extraction.promise)
    await select(firstPath)
    await act(async () => button("查看记忆").click())
    expect(container.textContent).toContain("尚未提取记忆")
    await act(async () => {
      button("提取记忆").click()
      await expect.poll(() => useOutlineGenerationStore.getState().tasks[0]?.status).toBe("error")
    })
    expect(useImportProgressStore.getState().tasks[0]).toMatchObject({ kind: "outline", status: "error", completed: 0 })
    try {
      await act(async () => {
        button("提取记忆").click()
        await expect.poll(() => ingest.mock.calls.length).toBe(2)
      })
      expect(button("正在提取记忆…").disabled).toBe(true)
      expect(ingest.mock.lastCall?.slice(0, 2)).toEqual([project.path, firstPath])
    } finally {
      await act(async () => {
        hasSnapshot = true
        extraction.resolve({ ...noModel, snapshot, failureReason: null })
        await expect.poll(() => useOutlineGenerationStore.getState().tasks.some(task => task.status === "done")).toBe(true)
      })
    }
    expect(button("重新提取记忆").disabled).toBe(false)
    await act(async () => button("查看记忆").click())
    await expect.poll(async () => {
      await act(async () => {})
      return container.textContent
    }).toContain("东岸渡口需要灯标。")
  })

  it("切换大纲后，迟到的旧 HTML 不会替换当前大纲预览", async () => {
    await mount()
    const first = createDeferred<string>()
    fixture.fileExists.mockImplementation(async (path: string) => path === firstHtml || path === secondHtml)
    fixture.readFile.mockImplementation(async (path: string) => {
      if (path === firstHtml) return first.promise
      if (path === secondHtml) return html("山路网页")
      return outline
    })
    await select(firstPath)
    expect(fixture.readFile).toHaveBeenCalledWith(firstHtml)
    await select(secondPath)
    expect(frame().srcdoc).toContain("山路网页")

    await act(async () => first.resolve(html("渡口网页")))
    expect(frame().srcdoc).toContain("山路网页")
    expect(frame().srcdoc).not.toContain("渡口网页")
    expect(useWikiStore.getState().selectedFile).toBe(secondPath)
  })

  it("保存只更新伴生 HTML，首次失败时保留编辑内容供重试", async () => {
    await mount()
    fixture.fileExists.mockImplementation(async (path: string) => path === firstHtml)
    fixture.readFile.mockImplementation(async (path: string) => path === firstHtml ? html("原版网页") : outline)
    await select(firstPath)
    expect(frame().srcdoc).toContain("原版网页")
    await click("编辑")

    const editable = new DOMParser().parseFromString(frame().srcdoc, "text/html")
    editable.querySelector("h1")!.textContent = "更新后的网页"
    Object.defineProperty(frame(), "contentDocument", { value: editable, configurable: true })
    fixture.writeFileAtomic.mockRejectedValueOnce(new Error("目录不可写"))
    await click("保存")
    expect(container.querySelector("[data-outline-html-edit-bar]")).not.toBeNull()
    expect(fixture.writeFileAtomic).toHaveBeenCalledExactlyOnceWith(firstHtml, expect.stringContaining("更新后的网页"))

    await click("保存")
    expect(container.querySelector("[data-outline-html-edit-bar]")).toBeNull()
    expect(frame().srcdoc).toContain("更新后的网页")
    expect(fixture.writeFileAtomic.mock.calls.map(([path]) => path)).toEqual([firstHtml, firstHtml])
    await click("MD")
    expect(container.querySelector("iframe")).toBeNull()
    expect(useWikiStore.getState().fileContent).toBe(outline)
  })

  it("保存旧大纲期间打开另一个大纲，保存完成后保留新预览", async () => {
    await mount()
    const pending = createDeferred<void>()
    fixture.writeFileAtomic.mockReturnValueOnce(pending.promise)
    fixture.fileExists.mockImplementation(async (path: string) => path === firstHtml || path === secondHtml)
    fixture.readFile.mockImplementation(async (path: string) => {
      if (path === firstHtml) return html("渡口网页")
      if (path === secondHtml) return html("山路网页")
      return outline
    })
    await select(firstPath)
    await click("编辑")
    const editable = new DOMParser().parseFromString(frame().srcdoc, "text/html")
    editable.querySelector("h1")!.textContent = "保存渡口的修改"
    Object.defineProperty(frame(), "contentDocument", { value: editable, configurable: true })
    await click("保存")
    expect(fixture.writeFileAtomic).toHaveBeenCalledExactlyOnceWith(firstHtml, expect.stringContaining("保存渡口的修改"))
    await select(secondPath)
    expect(frame().srcdoc).toContain("山路网页")

    await act(async () => pending.resolve())
    expect(frame().srcdoc).toContain("山路网页")
    expect(frame().srcdoc).not.toContain("保存渡口的修改")
  })
})

describe("切换大纲时保存编辑内容", () => {
  it.each([false, true])("切换前比较磁盘副本，存在外部修改为 %s", async (externalEdit) => {
    await mount()
    const firstPath = `${project.path}/wiki/outlines/卷纲/渡口.md`
    const nextPath = `${project.path}/wiki/outlines/卷纲/堤坝.md`
    const initial = "# 渡口\n\n所有渡船自东岸出发。\n"
    const second = "# 堤坝\n\n汛期只开西门。\n"
    let disk = initial
    fixture.fileExists.mockResolvedValue(false)
    fixture.readFile.mockImplementation(async (path: string) => path === firstPath ? disk : second)
    fixture.writeFileAtomic.mockImplementation(async (path: string, content: string) => {
      if (path === firstPath) disk = content
    })
    await act(async () => useWikiStore.getState().setSelectedFile(firstPath))
    await act(async () => expect.poll(() => container.querySelector('[data-outline-milkdown="true"]')?.textContent)
      .toContain("自东岸出发"))
    const editor = container.querySelector('[data-outline-milkdown="true"]')!
    await act(async () => editor.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))
    await act(async () => button("替换", container.querySelector('[role="menu"]')!).click())
    await act(async () => {
      setInput(container.querySelector<HTMLInputElement>('[aria-label="查找正文"]')!, "东岸")
      setInput(container.querySelector<HTMLInputElement>('[aria-label="替换内容"]')!, "北岸")
    })
    await act(async () => button("全部", container.querySelector("[data-find-bar]")!).click())
    expect(editor.textContent).toContain("自北岸出发")
    await act(async () => expect.poll(() => useWikiStore.getState().fileContent).toContain("自北岸出发"))
    expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
    expect(disk).toBe(initial)
    if (externalEdit) disk = "# 渡口\n\n天气恶化，外部编辑已宣布停航。"
    await act(async () => useWikiStore.getState().setSelectedFile(nextPath))
    expect(useWikiStore.getState().fileContent).toBe(second)
    if (externalEdit) {
      expect(fixture.writeFileAtomic).not.toHaveBeenCalled()
      expect(disk).toContain("外部编辑已宣布停航")
    } else {
      expect(fixture.writeFileAtomic).toHaveBeenCalledExactlyOnceWith(firstPath, expect.stringContaining("自北岸出发"))
      expect(disk).toContain("自北岸出发")
    }
  })
})

describe("章节区生成章节细纲 · 投递给 AI 对话", () => {
  it("工具栏入口点击后弹出向导，且默认章号来自章节库而不是写死", async () => {
    await mount()
    await click("生成章节细纲")
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog, "点「生成章节细纲」应弹出向导").not.toBeNull()
    // 章节库里有第001 / 第003 章 ⇒ 下一章是第 4 章
    expect(dialog!.querySelector<HTMLInputElement>('input[aria-label="目标章节"]')!.value).toBe("4")
  })

  it("提交后把**完整提示词**投给 AI 对话，并展开写作助手", async () => {
    await mount()
    const payload = await submitWizard()

    expect(payload, "提交后应把请求投给 AI 对话").not.toBeNull()
    /*
     * 逐字比对 `buildEventOutlinePrompt` 的结果，而不是断言几个子串：
     * 提示词是这条链路的**全部内容**，只查"含第 4 章"会让「事件数没带进去」、
     * 「要求丢了」这类缺陷照样变绿。
     * `hasFileTools: true` 是刻意的：AI 对话有工具循环，能让模型先读前文与章纲。
     */
    expect(payload!.text).toBe(buildEventOutlinePrompt(
      { chapterNumber: 4, eventCount: 6, targetWords: 3000, requirement: "" },
      { hasFileTools: true },
    ))
    /*
     * 气泡上给用户看的**不是**提示词本身：它有几十行，铺进对话会淹掉整屏。
     * 所以这里钉住那句人话 —— 它必须说清给哪一章、拆几个事件、目标多少字。
     */
    expect(payload!.displayText).toBe("请为第 4 章生成事件细纲（6 个事件 · 目标 3000 字）")

    // 写作助手要当场展开：否则草稿落进一个看不见的面板（本文件下面那条不变式同理）
    expect(useWikiStore.getState().chatExpanded, "提交后应展开写作助手栏").toBe(true)
    expect(useWikiStore.getState().activeView).toBe("wiki")
  })

  it("「先打开这一章、再切到『大纲』标签」的次序下也能落到写作助手", async () => {
    /*
     * 这条守的是一个**窄但可达**的次序：`activeView` 决定工作区 mode
     * （`activeView === "sources" ? "outline" : "chapter"`），而切标签**不会**清掉
     * `selectedFile` —— 于是「已打开第 16 章 → 点『大纲』标签」之后，章节工具栏
     * 连本章按钮都还在，右侧助手却换成了**大纲助手**，而它不消费这条队列。
     * 不把视图切回来，请求就静默躺在队列里等用户自己切回去。
     */
    await mount()
    useWikiStore.setState({ activeView: "sources" })
    await act(async () => { await Promise.resolve() })

    const payload = await submitWizard()

    expect(payload, "无论当时在哪个视图，请求都该投出来").not.toBeNull()
    expect(useWikiStore.getState().activeView, "必须切回写作工作区，否则助手栏是另一个面板").toBe("wiki")
  })

  it("向导里填的要求与事件数会进提示词（不是只回显在表单上）", async () => {
    await mount()
    await click("生成章节细纲")
    await act(async () => { setTextarea(document.querySelector('textarea[aria-label="本章想法/硬要求"]')!, "这一章要让主角第一次动用令牌。") })
    await act(async () => { setInput(document.querySelector('input[aria-label="目标章节"]')!, "12") })
    await act(async () => { setInput(document.querySelector('input[aria-label="本章目标字数"]')!, "4200") })
    await act(async () => { button("生成细纲", dialogRoot()).click() })
    await act(async () => { await Promise.resolve() })

    const payload = useChatStore.getState().pendingComposerSend!
    expect(payload.text).toBe(buildEventOutlinePrompt(
      { chapterNumber: 12, eventCount: 6, targetWords: 4200, requirement: "这一章要让主角第一次动用令牌。" },
      { hasFileTools: true },
    ))
    expect(payload.displayText).toContain("第 12 章")
    expect(payload.displayText).toContain("目标 4200 字")
  })

  it("提交后章节正文区**不再**出现细纲卡片或生成中的任务行", async () => {
    await mount()
    await submitWizard()

    /*
     * 这一条就是本次改动的验收点：截图里那块内容（卡片）原先挂在预览面板顶部，
     * 于是用户看到的是「细纲出现在正文里」。新形态下它只能出现在 AI 对话框里，
     * 而这三种节点在正文区一个都不该有。
     */
    expect(container.querySelector("[data-event-outline-card]"), "正文区不该再渲染细纲卡片").toBeNull()
    expect(container.querySelector("[data-event-outline-task]"), "正文区不该再有细纲任务行").toBeNull()
    expect(container.querySelector('[aria-label="待确认的事件细纲"]'), "正文区不该再有待确认细纲分区").toBeNull()
  })

  it("向导里点取消不投递任何请求", async () => {
    await mount()
    await click("生成章节细纲")
    await act(async () => { button("取消", dialogRoot()).click() })
    await act(async () => { await Promise.resolve() })

    expect(useChatStore.getState().pendingComposerSend, "取消不该发起任何生成").toBeNull()
  })

  it("向导本身挡住了非法章号：不投递，且给出可见原因", async () => {
    await mount()
    await click("生成章节细纲")
    await act(async () => { setInput(document.querySelector('input[aria-label="目标章节"]')!, "0") })
    await act(async () => { button("生成细纲", dialogRoot()).click() })
    await act(async () => { await Promise.resolve() })

    expect(useChatStore.getState().pendingComposerSend).toBeNull()
    expect(dialogRoot().textContent).toContain("请填写有效的目标章号")
  })

  it("未配置可用的 AI 模型时**不投递**（不在对话面板里留下一条注定失败的请求）", async () => {
    await mount()
    /*
     * 把模型配置清空。投递是异步的（对话面板可能还没挂载），所以这道闸只能在
     * 章节区这一侧先关：否则请求会先进队列，等面板去报一句更含糊的"未配置模型"，
     * 而用户点完按钮到那一刻之间经历的是一段"什么都没发生"。
     */
    useWikiStore.setState({ providerConfigs: {}, llmConfig: { ...useWikiStore.getState().llmConfig, apiKey: "" } })
    const payload = await submitWizard()

    expect(payload, "没有可用模型时不该投递").toBeNull()
  })
})

/**
 * 源码守卫：正文区那一侧**不得**再引用被拆掉的三个模块。
 *
 * 为什么必须有它（渲染断言不够）：上面那条只能证明"这一次没渲染出来"。
 * 把卡片再挂回预览面板、或者把本地生成接回去，渲染断言在**投递**用例里照样全绿
 * —— 因为那时也可以既投递又渲染。这条按名字把三个模块钉死，恢复旧形态必须
 * 同时改掉这个文件的断言，改的人会当场看到这段理由。
 */
describe("章节区生成章节细纲 · 源码守卫", () => {
  const source = readFileSync(resolve(__dirname, "preview-panel.tsx"), "utf8")

  it("preview-panel 不再引用事件细纲卡片、本地生成与任务 store", () => {
    expect(source).not.toContain("EventOutlineCard")
    expect(source).not.toContain("event-outline-generation")
    expect(source).not.toContain("event-outline-task-store")
  })

  it("投递的写法只有一处，且用的是 chat-store 的待发送队列", () => {
    expect(source.match(/requestComposerSend\(/g)?.length).toBe(1)
    expect(source).toContain("buildEventOutlinePrompt(")
  })
})
