import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { useActivityStore } from "@/stores/activity-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { autoIngest, executeIngestWrites } from "./ingest"
import { streamChat } from "./llm-client"

vi.mock("@/commands/fs", () => realFs)
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))

const config = { ...useWikiStore.getInitialState().llmConfig, provider: "openai" as const, model: "fixture" }
const chat = vi.mocked(streamChat)
let project: Awaited<ReturnType<typeof createTempProject>>

beforeEach(async () => {
  project = await createTempProject("ingest-writes")
  useChatStore.setState(useChatStore.getInitialState())
  useWikiStore.setState(useWikiStore.getInitialState())
  useActivityStore.setState(useActivityStore.getInitialState())
  chat.mockReset()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await project.cleanup()
})

it("知识库写入使用当前会话内容，切换会话后旧会话继续接收写入状态和结果", async () => {
  const store = useChatStore.getState()
  const other = store.createConversation()
  store.addMessage("user", "其他会话的私有笔记")
  const writer = store.createConversation()
  store.renameConversation(writer, "渡口资料")
  store.addMessage("user", "整理旧港手稿")
  store.finalizeStream("码头的记录需要保留")
  store.addMessage("system", "内部状态提示")
  await Promise.all([
    writeFileRaw(`${project.path}/wiki/schema.md`, "# 知识库字段"),
    writeFileRaw(`${project.path}/wiki/index.md`, "# 渡口索引"),
    writeFileRaw(`${project.path}/wiki/log.md`, "# 现有日志"),
  ])
  const result = "---FILE: wiki/sources/harbor.md---\n# 渡口资料\n旧港仍在使用。\n---END FILE---\n"
  const log = "---FILE: wiki/log.md---\n2026-01-01 更新渡口资料\n---END FILE---"
  const controller = new AbortController()
  chat.mockImplementationOnce(async (_config, messages, callbacks, signal) => {
    expect(signal).toBe(controller.signal)
    expect(messages.map(message => message.content)).toEqual([
      expect.stringContaining("知识库字段"),
      "整理旧港手稿",
      "码头的记录需要保留",
      expect.stringContaining("Additional guidance: 确保保留日期"),
    ])
    expect(messages.at(-1)?.content).toContain("# 渡口索引")
    store.setActiveConversation(other)
    callbacks.onToken(result)
    expect(store.getStreamingContent(writer)).toBe(result)
    expect(store.isConversationStreaming(other)).toBe(false)
    callbacks.onToken(log)
    callbacks.onDone()
  })

  const page = `${project.path}/wiki/sources/harbor.md`
  const logPath = `${project.path}/wiki/log.md`
  await expect(executeIngestWrites(project.path, config, "确保保留日期", controller.signal)).resolves.toEqual([page, logPath])
  expect(await readFileRaw(page)).toContain("旧港仍在使用。")
  expect(await readFileRaw(logPath)).toBe("# 现有日志\n\n2026-01-01 更新渡口资料")
  expect(store.getActiveMessages().map(message => message.content)).toEqual(["其他会话的私有笔记"])
  store.setActiveConversation(writer)
  expect(store.getActiveMessages().at(-2)).toMatchObject({ role: "assistant", content: result + log })
  expect(store.getActiveMessages().at(-1)).toMatchObject({ role: "system", content: expect.stringContaining(page) })
  expect(store.isAnyStreaming()).toBe(false)
})

it("记录单个页面写入失败，仍保存可写的日志", async () => {
  const store = useChatStore.getState()
  store.createConversation()
  const blocked = `${project.path}/wiki/sources/blocked.md`
  await realFs.createDirectory(blocked)
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  chat.mockImplementationOnce(async (_config, _messages, callbacks) => {
    callbacks.onToken([
      "---FILE: wiki/sources/blocked.md---\n写入失败\n---END FILE---",
      "---FILE: wiki/log.md---\n初次记录\n---END FILE---",
    ].join("\n"))
    callbacks.onDone()
  })
  await expect(executeIngestWrites(project.path, config)).resolves.toEqual([`${project.path}/wiki/log.md`])
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(blocked), expect.any(Error))
  expect(await readFileRaw(`${project.path}/wiki/log.md`)).toBe("初次记录")
  expect(store.getActiveMessages().at(-1)?.content).not.toContain("blocked")
})

it("模型失败时解释原因，清空流式状态并保留已有页面", async () => {
  const store = useChatStore.getState()
  store.createConversation()
  const log = `${project.path}/wiki/log.md`
  await writeFileRaw(log, "旧日志")
  chat.mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onError(new Error("fixture unavailable")))
  await expect(executeIngestWrites(project.path, config)).resolves.toEqual([])
  expect(await readFileRaw(log)).toBe("旧日志")
  expect(store.isAnyStreaming()).toBe(false)
  expect(store.getActiveMessages().slice(-2).map(message => message.content)).toEqual([
    "生成知识库文件失败：fixture unavailable",
    "未写入任何文件。LLM 响应中未包含有效的文件块。",
  ])
})

it.each([
  {
    language: "Chinese",
    expected: "渡口在两次潮汐之间轮流停航，管理人员会在北岸码头张贴时刻表。",
    mismatched: "The harbor is closed at high tide, so the stewards record each departure on the shipping timetable.",
  },
  {
    language: "English",
    expected: "The harbor is closed at high tide, so the stewards record each departure on the shipping timetable.",
    mismatched: "渡口在两次潮汐之间轮流停航，管理人员会在北岸码头张贴时刻表。",
  },
  {
    language: "Arabic",
    expected: "أُغلق المرفأ مساءً، وسجلت إدارة المدينة حركة السفن القادمة والمغادرة.",
    mismatched: "گزارش پژوهشگر از چگونگی جابه‌جایی مسافران در گذرگاه جنوبی خبر می‌دهد.",
  },
] as const)("资料提取按 $language 校验概念正文，保留源材料和短条目", async ({ language, expected, mismatched }) => {
  useWikiStore.getState().setOutputLanguage(language)
  const source = `${project.path}/raw/sources/harbor.md`
  await writeFileRaw(source, "港口记录")
  const writeBlock = (name: string, content: string) => `---FILE: wiki/${name}.md---\n${content}\n---END FILE---`
  const ignored = "concepts/invalid"
  const kept = "concepts/valid"
  const summary = "sources/harbor"
  const short = "concepts/short"
  const sourceContent = `---\ntype: source\n---\n\n${mismatched}`
  const withExtensions = `---\ntitle: "Test fixture"\n---\n\n${expected}\n\n\`\`\`\n${mismatched.repeat(8)}\n\`\`\`\n\n$$${mismatched}$$`
  chat.mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onToken("分析已完成"))
    .mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onToken([
      writeBlock(ignored, mismatched), writeBlock(kept, withExtensions), writeBlock(summary, sourceContent),
      writeBlock(short, "UTC"),
    ].join("\n")))
    .mockImplementation(async (_config, _messages, callbacks) => callbacks.onDone())
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
  const paths = await autoIngest(project.path, source, config)
  expect(paths.sort()).toEqual([kept, summary, short].map(name => `wiki/${name}.md`).sort())
  expect(warning).toHaveBeenCalledWith(expect.stringContaining(`正文语言与目标语言 ${language} 不匹配`))
  expect(await realFs.fileExists(`${project.path}/wiki/${ignored}.md`)).toBe(false)
  expect(await readFileRaw(`${project.path}/wiki/${kept}.md`)).toContain(expected)
  expect(await readFileRaw(`${project.path}/wiki/${summary}.md`)).toContain(mismatched)
  expect(await readFileRaw(`${project.path}/wiki/${short}.md`)).toContain("UTC")
  expect(useActivityStore.getState().items[0]?.status).toBe("done")
})
