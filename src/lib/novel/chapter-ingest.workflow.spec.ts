import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { streamChat } from "@/lib/llm-client"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { buildSourceHash, chapterSnapshotJsonPath, ingestChapter, loadSnapshot } from "./chapter-ingest"
import { runBulkChapterIngest } from "./chapter-bulk-ingest"
import { loadMemoryCenterData } from "./memory-center"
import { chapterIngestLogPath } from "./chapter-ingest-log"
import { learnPersonaSkillsFromChapter } from "./persona-skill-learning"

vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(), ...(await import("@/test-helpers/fs-temp")).realFs,
}))
vi.mock("@/lib/llm-client", async (original) => ({
  ...await original<typeof import("@/lib/llm-client")>(), streamChat: vi.fn(),
}))
vi.mock("./persona-skill-learning", async (original) => ({
  ...await original<typeof import("./persona-skill-learning")>(), learnPersonaSkillsFromChapter: vi.fn(async () => undefined),
}))

const chapter = "陆秋拿着旧钥匙进城。城门守卫正在换岗。"
const llmResponse = {
  summary: "陆秋带着钥匙进城，见到守卫换岗。",
  memories: [{ field: "characterStateChanges", subject: "陆秋", text: "陆秋进入城内", quote: "陆秋拿着旧钥匙进城。" }],
  characters: ["陆秋"], characterAliases: { 陆秋: ["小陆"] }, items: ["旧钥匙"],
  endingHook: "钥匙能开哪道门？",
}
const testProviders = {
  openai: {
    enabled: true, apiKey: "fixture-key", model: "fixture-model",
    savedModels: [{ id: "fixture-model", model: "fixture-model", name: "提取测试模型", createdAt: 1 }],
  },
}

let project: Awaited<ReturnType<typeof createTempProject>>
let chapterPath: string

const document = (metadata = "chapter_number: 3\nchapter_status: final") =>
  `---\ntype: chapter\ntitle: 第3章 城门\n${metadata}\n---\n\n# 第3章 城门\n\n${chapter}\n`

async function log() {
  return (await readFileRaw(chapterIngestLogPath(project.path))).trim().split("\n").map((line) => JSON.parse(line))
}

beforeEach(async () => {
  project = await createTempProject("chapter-ingest-workflow")
  chapterPath = `${project.path}/wiki/chapters/第3章-城门.md`
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({
    project: { id: "chapter-ingest", name: "提取测试", path: project.path }, novelMode: true,
    llmConfig: { ...useWikiStore.getInitialState().llmConfig, provider: "openai", model: "fixture-model", apiKey: "fixture-key" },
    providerConfigs: testProviders, defaultLlmModel: "openai/fixture-model",
  })
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
  vi.spyOn(console, "log").mockImplementation(() => undefined)
  vi.mocked(streamChat).mockReset().mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken(JSON.stringify(llmResponse))
    callbacks.onDone()
  })
  vi.mocked(learnPersonaSkillsFromChapter).mockClear()
})

afterEach(async () => {
  await project.cleanup()
  vi.restoreAllMocks()
})

describe("章节记忆提取入口", () => {
  it.each([
    { name: "非章节页", body: "# 普通资料", status: "not_chapter", allowDraft: false },
    { name: "草稿", body: document("chapter_number: 3\nchapter_status: draft"), status: "not_final", allowDraft: false },
    { name: "排除读取的章节", body: document("chapter_number: 3\nchapter_status: draft\nai_exclude: true"), status: "ai_excluded", allowDraft: true },
    { name: "章号无效", body: document("chapter_number: 0\nchapter_status: final"), status: "invalid_chapter_number", allowDraft: false },
  ])("$name 在模型调用前结束并记录原因", async ({ body, status, allowDraft }) => {
    await writeFileRaw(chapterPath, body)
    const result = await ingestChapter(project.path, chapterPath, undefined, undefined, undefined, { allowDraft })
    expect(result).toMatchObject({ snapshot: null, failReason: status })
    expect(streamChat).not.toHaveBeenCalled()
    expect(await log()).toEqual([expect.objectContaining({ event: "fail", failReason: status, chapterPath })])
    expect(await realFs.fileExists(chapterSnapshotJsonPath(project.path, 3))).toBe(false)
  })

  it("小说模式关闭时不读文档，无模型和预先取消时生成对应日志", async () => {
    useWikiStore.setState({ novelMode: false })
    expect(await ingestChapter(project.path, chapterPath)).toEqual({ snapshot: null })
    useWikiStore.setState({ novelMode: true, providerConfigs: {}, llmConfig: { ...useWikiStore.getState().llmConfig, apiKey: "" } })
    expect(await ingestChapter(project.path, chapterPath)).toMatchObject({ failReason: "no_llm" })
    useWikiStore.setState({ providerConfigs: testProviders })
    await writeFileRaw(chapterPath, document())
    const controller = new AbortController()
    controller.abort()
    expect(await ingestChapter(project.path, chapterPath, undefined, controller.signal)).toMatchObject({ failReason: "cancelled" })
    expect(streamChat).not.toHaveBeenCalled()
    expect((await log()).map(({ failReason }) => failReason)).toEqual(["no_llm", "cancelled"])
  })

  it("允许明确提取草稿，写入带正文指纹和证据的快照，忽略多余实体并隔离人物状态", async () => {
    const draft = document("chapter_number: 3\nchapter_status: draft")
    await writeFileRaw(chapterPath, draft)
    const result = await ingestChapter(project.path, chapterPath, undefined, undefined, undefined, { allowDraft: true })
    expect(result.snapshot).toMatchObject({
      chapterNumber: 3, formatVersion: 2, memories: llmResponse.memories, summary: llmResponse.summary, characters: [], endingHook: llmResponse.endingHook,
      memorySyncedAt: expect.any(String),
    })
    expect(vi.mocked(streamChat).mock.calls[0][1][1].content).toContain(chapter)
    expect(await loadSnapshot(project.path, 3)).toMatchObject({ sourceHash: buildSourceHash(draft), chapterTitle: "第3章 城门" })
    expect(await readFileRaw(chapterPath)).toBe(draft)
    expect(learnPersonaSkillsFromChapter).not.toHaveBeenCalled()
    expect(await realFs.fileExists(`${project.path}/wiki/entities/陆秋.md`)).toBe(false)
    expect((await log()).map(({ event }) => event)).toEqual(["start", "ok"])
  })

  it("长章后段依据不符时保留前段，重试仅请求后段并保留两段摘要", async () => {
    const content = ["林默提出询价。" + "甲".repeat(7000), "次日收到报价。" + "乙".repeat(7000)].join("\n\n")
    await writeFileRaw(chapterPath, document().replace(chapter, content))
    let badQuote = true
    const calls: string[] = []
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      if (String(messages[1].content).startsWith("核对当前正文")) {
        calls.push("核对后段")
        callbacks.onToken(JSON.stringify({ spans: { 1: null } }))
        return
      }
      const first = String(messages[1].content).includes("林默提出询价。")
      calls.push(first ? "前段" : "后段")
      const summary = first ? "提出询价。" : "收到报价。"
      const quote = first ? "林默提出询价。" : badQuote ? "已成交。" : "次日收到报价。"
      callbacks.onToken(JSON.stringify({ summary, memories: [{ field: "events", text: summary, quote }], endingHook: first ? "" : "待确认" }))
    })
    expect((await ingestChapter(project.path, chapterPath)).error).toContain("与正文不符")
    expect(await loadSnapshot(project.path, 3)).toBeNull()
    badQuote = false
    const retry = await ingestChapter(project.path, chapterPath)
    expect(calls).toEqual(["前段", "后段", "核对后段", "后段"])
    expect(retry.snapshot).toMatchObject({ summary: "提出询价。\n收到报价。", events: ["提出询价。", "收到报价。"], endingHook: "待确认" })
  })

  it("只复核失配条目并从原稿还原跨句引文，保留原顺序", async () => {
    await writeFileRaw(chapterPath, document())
    vi.mocked(streamChat).mockImplementationOnce(async (_cfg, _messages, cb) => {
      cb.onToken(JSON.stringify({ ...llmResponse, memories: [
        { field: "events", text: "陆秋进城时正换岗", quote: "陆秋带着钥匙进城，守卫恰在换岗。" }, ...llmResponse.memories,
      ] }))
    }).mockImplementationOnce(async (_cfg, messages, cb) => {
      const prompt = String(messages[1].content)
      expect(prompt).toContain("[2] 陆秋拿着旧钥匙进城。")
      expect(prompt).not.toContain('"text":"陆秋进入城内"')
      cb.onToken(JSON.stringify({ spans: { "1": [2, 3] } }))
    })
    const result = await ingestChapter(project.path, chapterPath)
    expect(result.snapshot?.memories?.map(m => m.quote)).toEqual([chapter, llmResponse.memories[0].quote])
    expect(streamChat).toHaveBeenCalledTimes(2)
  })

  it.each([null, [2, 999], [2, 1], ["2", "3"]].map(range => ({ range })))("无法补证时保留已验证记忆并标记数量（%j）", async ({ range }) => {
    await writeFileRaw(chapterPath, document())
    vi.mocked(streamChat).mockImplementationOnce(async (_cfg, _messages, cb) => {
      cb.onToken(JSON.stringify({ summary: "失实结论", endingHook: "失实结论", memories: [
        ...llmResponse.memories, { field: "events", text: "失实结论", quote: "没有这句话。" },
      ] }))
    }).mockImplementationOnce(async (_cfg, _messages, cb) => cb.onToken(JSON.stringify({ spans: { 1: range } })))
    await ingestChapter(project.path, chapterPath)
    const saved = await loadSnapshot(project.path, 3)
    expect(saved?.memories).toEqual(llmResponse.memories)
    expect(saved?.validationWarnings).toEqual([{ type: "unverified_quote", message: "1 条记忆复核后仍缺少原文依据，已略过。" }])
    expect(JSON.stringify(saved)).not.toContain("失实结论")
  })

  it("校引中取消不覆盖上一次成功的快照", async () => {
    await writeFileRaw(chapterPath, document())
    await ingestChapter(project.path, chapterPath)
    const original = await readFileRaw(chapterSnapshotJsonPath(project.path, 3))
    const controller = new AbortController()
    vi.mocked(streamChat).mockImplementationOnce(async (_cfg, _messages, cb) => {
      cb.onToken(JSON.stringify({ ...llmResponse, memories: [...llmResponse.memories, { field: "events", text: "未证实", quote: "不匹配" }] }))
    }).mockImplementationOnce(async () => { controller.abort() })
    expect((await ingestChapter(project.path, chapterPath, undefined, controller.signal)).snapshot).toBeNull()
    expect(await readFileRaw(chapterSnapshotJsonPath(project.path, 3))).toBe(original)
  })

  it("旧快照缺字段、状态改动和作者已清空的条目均不触发重建", async () => {
    const path = chapterSnapshotJsonPath(project.path, 3)
    const old = JSON.stringify({ chapterNumber: 3, summary: "作者保留的摘要", events: [] })
    await writeFileRaw(path, old)
    const policy = JSON.stringify({ version: 1, removed: [{ chapterNumber: 3, field: "knowledgeChanges", text: "旧认知" }], kept: [] })
    await writeFileRaw(`${project.path}/.qmai/novel/memory-cleanup.json`, policy)
    for (const status of ["draft", "final"]) {
      await writeFileRaw(chapterPath, document(`chapter_number: 3\nchapter_status: ${status}`))
      expect((await loadMemoryCenterData(project.path)).refreshPending).toBe(false)
      expect((await runBulkChapterIngest(project.path, { chapters: [{ path: chapterPath, chapterNumber: 3 }] })).emptyReason).toBe("already_extracted")
    }
    expect(streamChat).not.toHaveBeenCalled()
    expect(await readFileRaw(path)).toBe(old)
    expect(await realFs.fileExists(`${project.path}/wiki/memory/chapter-snapshots.md`)).toBe(false)
  })

  it.each([
    ["", "模型返回空内容"], ["返回的只是说明文字", "没有返回可解析的 JSON"],
    [JSON.stringify({ summary: "摘要", characters: ["陆秋"] }), "缺少 memories"],
    [JSON.stringify({ memories: [{ field: "events", text: "无凭说法", quote: "不是本章的原文" }] }), "与正文不符"],
  ])("模型返回 %j 时记录失败，重试可以正常生成快照", async (reply, reason) => {
    await writeFileRaw(chapterPath, document())
    vi.mocked(streamChat).mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken(reply)
      callbacks.onDone()
    })
    const failed = await ingestChapter(project.path, chapterPath)
    expect(failed).toMatchObject({ snapshot: null, failReason: "extract_failed", error: expect.stringContaining(reason) })
    expect(await loadSnapshot(project.path, 3)).toBeNull()
    expect(learnPersonaSkillsFromChapter).not.toHaveBeenCalled()
    const retried = await ingestChapter(project.path, chapterPath)
    expect(retried.snapshot?.summary).toBe(llmResponse.summary)
    expect((await log()).map(({ event }) => event)).toEqual(["start", "fail", "start", "ok"])
  })
})
