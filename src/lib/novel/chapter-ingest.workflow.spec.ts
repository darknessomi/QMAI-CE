import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { streamChat } from "@/lib/llm-client"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { buildSourceHash, chapterSnapshotJsonPath, ingestChapter, loadSnapshot } from "./chapter-ingest"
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
  characters: ["陆秋"], locations: ["城门"], items: ["旧钥匙"], events: ["城门守卫换岗"],
  characterStateChanges: ["陆秋进入城内"], timelineEvents: ["陆秋入城"], endingHook: "钥匙能开哪道门？",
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

  it("允许明确提取草稿，写入带正文指纹的快照并触发人物同步", async () => {
    const draft = document("chapter_number: 3\nchapter_status: draft")
    await writeFileRaw(chapterPath, draft)
    const result = await ingestChapter(project.path, chapterPath, undefined, undefined, undefined, { allowDraft: true })
    expect(result.snapshot).toMatchObject({
      chapterNumber: 3, summary: llmResponse.summary, characters: ["陆秋"], endingHook: llmResponse.endingHook,
      memorySyncedAt: expect.any(String),
    })
    expect(vi.mocked(streamChat).mock.calls[0][1][1].content).toContain(chapter)
    expect(await loadSnapshot(project.path, 3)).toMatchObject({ sourceHash: buildSourceHash(draft), chapterTitle: "第3章 城门" })
    expect(await readFileRaw(chapterPath)).toBe(draft)
    expect(learnPersonaSkillsFromChapter).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      projectPath: project.path, chapter: expect.objectContaining({ chapterNumber: 3, characters: ["陆秋"] }),
    }))
    expect((await log()).map(({ event }) => event)).toEqual(["start", "ok"])
  })

  it.each([
    ["", "模型返回空内容"], ["返回的只是说明文字", "没有返回可解析的 JSON"],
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
