import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { AgentRunner } from "@/lib/agent/runner"
import { streamChat } from "@/lib/llm-client"
import { buildContextPack, contextPackToPrompt } from "@/lib/novel/context-engine"
import { readPreviousChapterBodies } from "@/lib/novel/previous-chapters-analysis"
import { classifyTaskIntent } from "@/lib/novel/task-intent-classifier"
import { useWikiStore, DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { runWritingConversation } from "./writing-conversation"
import { writingProgressStore } from "./writing-progress"
import { loadChatHistory } from "@/lib/persist"

vi.mock("@/commands/fs", async original => ({
  ...await original<typeof import("@/commands/fs")>(), ...(await import("@/test-helpers/fs-temp")).realFs,
}))
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(),
}))
vi.mock("@/lib/novel/task-intent-classifier", () => ({
  classifyTaskIntent: vi.fn(async () => ({ intent: "write_chapter", confidence: 1 })),
}))
vi.mock("@/lib/llm-client", async original => ({
  ...await original<typeof import("@/lib/llm-client")>(), streamChat: vi.fn(),
}))
vi.mock("@/lib/novel/review-adapter", async original => ({
  ...await original<typeof import("@/lib/novel/review-adapter")>(), reviewChapter: vi.fn(async () => []),
}))

const initialState = useWikiStore.getState()
let book: Awaited<ReturnType<typeof createTempProject>>
let chapter: string
const userRequest = "续写第 5 章，交代渡船去了哪里"
const sourceText = (quote: string) => ["---", "chapter_number: 1", "chapter_status: final", "---", quote].join("\n")
const quote = "渡船只到青石码头。"
const anchor = "wiki/chapters/第1章.md 第 5–5 行"
const searchCalls = () => vi.mocked(invoke).mock.calls.filter(([name]) => name === "sag_search")

beforeEach(async () => {
  book = await createTempProject("sag-writing")
  chapter = book.path + "/wiki/chapters/第1章.md"
  await writeFileRaw(chapter, sourceText(quote))
  vi.mocked(invoke).mockReset().mockImplementation(async (name, raw) => {
    if (name === "jev_judge_writing") {
      return (raw as { predicates: string[] }).predicates.map(question => question.includes("「续写章节」") ? 0.97 : 0.02)
    }
    const args = raw as { files: string[]; scopeFingerprint?: string; beforeChapter: number }
    if (name !== "sag_search" && name !== "sag_scope_fingerprint") return null
    expect(args.beforeChapter).toBe(5)
    const rows = await Promise.all(args.files.map(async path => [path, await realFs.readFile(path)]))
    const fingerprint = createHash("sha256").update(JSON.stringify(rows)).digest("hex")
    if (name === "sag_scope_fingerprint") return { fingerprint, pages: {}, chapters: [{ path: chapter, chapterNumber: 1 }] }
    expect(args.scopeFingerprint).toBe(fingerprint)
    return rows.map(([path, text]) => ({
      path, title: "渡口", content: text!.split("\n").at(-1), startLine: 5, endLine: 5, score: 1,
    }))
  })
  vi.mocked(streamChat).mockReset().mockImplementation(async (_config, messages, callbacks) => {
    const prompt = JSON.stringify(messages)
    callbacks.onToken(prompt.includes("只输出任务书")
      ? "写作任务书：承接渡口交接的伏笔，主角当面询问渡船去向。".repeat(12)
      : Array.from({ length: 140 }, (_, index) => `第${index}处脚印拐向河边，众人循着第${index + 1}块青砖找到船夫，继续沿岸寻找。`).join(""))
    callbacks.onDone()
  })
})

afterEach(async () => {
  useWikiStore.setState(initialState)
  vi.restoreAllMocks()
  await book.cleanup()
})

function setupModel(tools: boolean) {
  const model = tools ? "writer" : "o1"
  useWikiStore.setState({
    novelMode: true, jevConfig: { endpoint: "https://test.invalid", model: "judge" },
    project: null, aiChatModel: "custom/" + model, aiWorkflowMode: "standard",
    llmConfig: { provider: "custom", model, apiKey: "test", customEndpoint: "https://test.invalid/v1", ollamaUrl: "", maxContextSize: 32000 },
    novelConfig: { ...DEFAULT_NOVEL_CONFIG, defaultLlmModel: "custom/" + model, deepPreviousChaptersAnalysis: false },
    providerConfigs: { custom: { enabled: true, apiKey: "test", savedModels: [{ id: model, name: model, model, createdAt: 1 }] } },
  })
}

async function writeViaMcp() {
  return runWritingConversation({ projectPath: book.path, message: userRequest }, {
    readLive: () => null, loadHistory: async () => ({ conversations: [], messages: [], runStates: {} }),
  })
}

describe("MCP 写作实际组包与模型输入", () => {
  it("自主模式由同一个写作模型按需加载和裁剪资料，直接交稿", async () => {
    setupModel(true)
    const { providerConfigs, novelConfig } = useWikiStore.getState()
    useWikiStore.setState({
      aiWorkflowMode: "autonomous", novelConfig: { ...novelConfig, defaultLlmModel: "custom/planner" },
      providerConfigs: {
        custom: { ...providerConfigs.custom, savedModels: [
          ...providerConfigs.custom.savedModels!, { id: "planner", model: "planner", name: "Planner", createdAt: 2 },
        ] },
      },
    })
    vi.mocked(classifyTaskIntent).mockClear()
    const draft = "# 第5章 码头\n渡船靠岸了。"
    const run = vi.spyOn(AgentRunner.prototype, "run")
    vi.mocked(streamChat)
      .mockImplementationOnce(async (_config, _messages, cb) => {
        cb.onToolCallDelta?.({ index: 0, id: "load", name: "load_context", arguments: "{}" })
        cb.onDone()
      })
      .mockImplementationOnce(async (_config, _messages, cb) => {
        cb.onToolCallDelta?.({ index: 0, id: "trim", name: "trim_context", arguments: '{"tokenBudget":3000}' })
        cb.onDone()
      })
      .mockImplementationOnce(async (_config, _messages, cb) => {
        cb.onToken(draft)
        cb.onDone()
      })
    await writeViaMcp()
    expect(run).toHaveBeenCalledOnce()
    expect(classifyTaskIntent).not.toHaveBeenCalled()
    const [config, registry] = run.mock.calls[0]!
    expect(config.requiredToolsOnce).toBeUndefined()
    expect(config.tools).toEqual(registry.list())
    for (const name of ["run_chapter_workflow", "write_chapter", "write_memory", "write_outline_node", "route_task"]) {
      expect(registry.has(name)).toBe(false)
      expect(config.systemPrompt).not.toContain(name)
    }
    for (const tool of config.tools) expect(config.systemPrompt).toContain(tool.name)
    expect(config.systemPrompt).toContain("任务书")
    const calls = vi.mocked(streamChat).mock.calls
    expect(calls.map(([model]) => model.model)).toEqual(["writer", "writer", "writer"])
    expect(JSON.stringify(calls[0][1])).not.toContain(quote)
    expect(JSON.stringify(calls[1][1])).toContain(quote)
    expect(JSON.stringify(calls[2][1].at(-1))).toContain(quote)
    expect(searchCalls()).toHaveLength(1)
    const history = await loadChatHistory(book.path)
    expect(history.messages.at(-1)?.content).toBe(draft)
    expect(history.messages.at(-1)?.agentStages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "prepare_agent_context", title: "准备写作模型上下文" }),
      expect.objectContaining({ id: "agent_dispatch", title: "等待写作模型响应" }),
    ]))
  })

  it("自主写作在最后一次本地搜索和首个正文片段之间报告正文阶段", async () => {
    setupModel(true)
    const start = vi.spyOn(writingProgressStore, "start")
    vi.mocked(streamChat)
      .mockImplementationOnce(async (_, _messages, cb) => {
        cb.onToolCallDelta?.({ index: 0, id: "local", name: "search_chapters", arguments: '{"keyword":"渡船"}' })
        cb.onDone()
      })
      .mockImplementationOnce(async (_, _messages, cb) => {
        const progress = await writingProgressStore.get(start.mock.calls[0][0])
        expect(progress.currentStage).toMatchObject({ title: "正在写正文", status: "running" })
        expect(progress.stages).not.toContainEqual(expect.objectContaining({ id: "external_search" }))
        expect(progress.tools[0]).toMatchObject({ name: "search_chapters", status: "done" })
        expect(JSON.stringify(progress)).not.toContain("渡船")
        cb.onToken("# 第5章 码头\n渡船靠岸。")
        cb.onDone()
      })
    await runWritingConversation({ projectPath: book.path, message: "编写第 5 章正文", workflowMode: "autonomous" })
    const progress = await writingProgressStore.get(start.mock.calls[0][0])
    expect(progress.status).toBe("completed")
    expect(progress.currentStage).toMatchObject({ id: "autonomous_draft", status: "done" })
    const history = await loadChatHistory(book.path)
    expect(history.messages.at(-1)?.agentStages?.at(-1)).toMatchObject({ id: "autonomous_draft", status: "done" })
  })

  it("自主模式把多处原文、章纲差异和长台账中段送到写作模型，文件记录保持原样", async () => {
    setupModel(true)
    const overlay = "# 第5章 码头\n北港合同第二批货物被扣，船长林青到场。"
    const ledger = "无关条目\n".repeat(2500) + "| 03-01／5 | 北港合同第三批货物被扣 |\n" + "其他条目\n".repeat(2500)
    await writeFileRaw(chapter, sourceText("# 第1章 林青\n林青出门了。\n" + "下着雨。".repeat(2800) + "\n林青是渡船的船长。"))
    await writeFileRaw(book.path + "/wiki/outlines/章纲/第5章.md", overlay)
    await writeFileRaw(book.path + "/wiki/outlines/材料/台账.md", ledger)
    await writeFileRaw(book.path + "/wiki/outlines/材料/禁读.md", "---\nai_exclude: true\n---\n第5章北港合同第四批秘密交割。")
    const calls = [
      ["read_outline", { path: "章纲/第5章.md" }],
      ["read_outline", { path: "材料/台账.md", keyword: "北港" }],
      ["read_outline", { path: "材料/禁读.md", keyword: "北港" }],
      ["search_chapters", { keyword: "林青", evidenceOnly: true, toChapter: 4 }],
      ["read_chapter", { path: chapter, keyword: "船长" }],
    ] as const
    const draft = "# 第5章 码头\n船长林青拿到第三批货物的清单。"
    vi.mocked(streamChat).mockImplementationOnce(async (_, _messages, cb) => {
      calls.forEach(([name, params], index) => cb.onToolCallDelta?.({
        index, id: `read-${index}`, name, arguments: JSON.stringify(params),
      }))
      cb.onDone()
    }).mockImplementationOnce(async (_, _messages, cb) => {
      cb.onToken(draft)
      cb.onDone()
    })
    await runWritingConversation({ projectPath: book.path, message: "编写第 5 章正文", workflowMode: "autonomous" })
    expect(vi.mocked(streamChat)).toHaveBeenCalledTimes(2)
    const messages = vi.mocked(streamChat).mock.calls[1][1]
    const results = messages.filter(m => m.role === "tool").map(m => m.content)
    expect(results[1]).toContain("「第二批」与「第三批」")
    expect(results[1]).toContain("第2501行命中")
    expect(results[1]).not.toContain("无关条目".repeat(200))
    expect(results[2]).toContain("不得读取")
    expect(results[3]).toContain("林青出门了")
    expect(results[3]).toContain("林青是渡船的船长")
    expect(results[4]).toContain("林青是渡船的船长")
    expect(JSON.stringify(messages)).not.toContain("第四批秘密交割")
    expect(JSON.stringify(messages)).toContain("正史和此前定稿正文")
    const reply = (await loadChatHistory(book.path)).messages.at(-1)
    expect(reply?.agentToolCalls?.[1].result).toBe(ledger)
    expect(reply?.content).toBe(draft)
  })

  it("自主模式允许不调用工具直接答疑，不加载章节和检索结果", async () => {
    setupModel(true)
    vi.mocked(classifyTaskIntent).mockClear()
    vi.mocked(streamChat).mockImplementationOnce(async (_, _messages, cb) => {
      cb.onToken("可以让主角先试探对方。")
      cb.onDone()
    })
    await runWritingConversation({ projectPath: book.path, message: "讨论一下主角如何应对？", workflowMode: "autonomous" })
    expect(vi.mocked(streamChat)).toHaveBeenCalledOnce()
    expect(classifyTaskIntent).not.toHaveBeenCalled()
    expect(searchCalls()).toHaveLength(0)
    expect((await loadChatHistory(book.path)).messages.at(-1)?.content).toBe("可以让主角先试探对方。")
  })

  it("自主模式在工具不可用时由写作模型按现有资料直接作答", async () => {
    setupModel(false)
    useWikiStore.setState({ aiWorkflowMode: "autonomous" })
    vi.mocked(classifyTaskIntent).mockClear()
    const run = vi.spyOn(AgentRunner.prototype, "run")
    await writeViaMcp()
    const [config, registry] = run.mock.calls[0]!
    expect(config.systemPrompt).toContain("本轮工具不可用")
    expect(config.systemPrompt).toContain(quote)
    expect(config.systemPrompt).not.toContain("run_chapter_workflow")
    expect(registry.list()).toEqual([])
    expect(classifyTaskIntent).not.toHaveBeenCalled()
    expect(vi.mocked(streamChat).mock.calls.map(([model]) => model.model)).toEqual(["o1"])
  })

  it("自主模式可选工具与本轮权限一致，无法读取禁读章节或更改项目", async () => {
    setupModel(true)
    useWikiStore.setState({ aiWorkflowMode: "autonomous" })
    await writeFileRaw(chapter, sourceText(quote).replace("chapter_number:", "ai_exclude: true\nchapter_number:"))
    await writeFileRaw(book.path + "/.qmai/outline-chats.json", JSON.stringify({
      conversations: [{ id: "directions", title: "剧情走向", messages: [{ role: "user", content: "船长失踪" }] }],
    }))
    const run = vi.spyOn(AgentRunner.prototype, "run")
    await writeViaMcp()
    const [config, registry] = run.mock.calls[0]!
    for (const name of [
      "read_chapter", "read_outline", "read_memory", "read_chat_history", "read_outline_history",
      "list_chapters", "list_outlines", "list_memories", "search_chapters", "apply_skill",
      "load_context", "trim_context", "read_writing_style", "web_search", "read_web_page", "summarize_search_results",
    ]) {
      expect(registry.has(name), name).toBe(true)
      expect(config.systemPrompt).toContain(name)
    }
    expect(registry.listByCategory("write")).toEqual([])
    expect(await registry.get("read_chapter")!.execute({ path: chapter })).not.toContain(quote)
    expect(await registry.get("search_chapters")!.execute({ keyword: "渡船" })).not.toContain(quote)
    expect(await registry.get("trim_context")!.execute({ tokenBudget: 1000 })).toContain("还没有加载")
    expect(await registry.get("read_outline_history")!.execute({})).toContain("剧情走向")
    expect(await registry.get("read_outline_history")!.execute({ conversationId: "directions" })).toContain("船长失踪")
  })

  it("无工具模型直接收到带路径、行号的前章引用", async () => {
    setupModel(false)
    const classifier = await vi.importActual<typeof import("@/lib/novel/task-intent-classifier")>("@/lib/novel/task-intent-classifier")
    vi.mocked(classifyTaskIntent).mockImplementationOnce(classifier.classifyTaskIntent)
    const run = vi.spyOn(AgentRunner.prototype, "run").mockResolvedValue({ finalText: "已写完", toolCalls: [], roundsUsed: 1 })
    await writeViaMcp()
    expect(run).toHaveBeenCalledOnce()
    expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "jev_judge_writing")).toHaveLength(1)
    expect(vi.mocked(streamChat)).not.toHaveBeenCalled()
    const [config, registry, messages] = run.mock.calls[0]!
    expect(registry.list()).toHaveLength(0)
    expect(config.requiredToolsOnce).toBeUndefined()
    expect(JSON.stringify(messages)).toContain(anchor)
    expect(JSON.stringify(messages)).toContain(quote)
    expect(JSON.stringify(messages)).not.toContain("run_chapter_workflow")
    expect(searchCalls()).toHaveLength(1)
    const history = await loadChatHistory(book.path)
    expect(history.messages.at(-1)?.references).toEqual([{ path: "wiki/chapters/第1章.md", title: "渡口" }])
  })

  it("主 Agent 将证据交给真实章节工具，正文提示词复用同一次判定", async () => {
    setupModel(true)
    vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (_config, registry, messages, _callbacks, signal) => {
      expect(JSON.stringify(messages)).toContain(anchor)
      const tool = registry.get("run_chapter_workflow")!
      await tool.execute({ userRequest }, signal, { callId: "write", toolName: tool.name })
      return { finalText: "已写完", toolCalls: [], roundsUsed: 1 }
    })
    await writeViaMcp()
    const modelCalls = vi.mocked(streamChat).mock.calls.map(([, messages]) => JSON.stringify(messages))
    expect(modelCalls.some(text => text.includes(anchor) && text.includes(quote) && text.includes("正文"))).toBe(true)
    expect(searchCalls()).toHaveLength(1)
  })

  it("实体尚在磁盘时，写作只将正文送入 SAG 并引用正文", async () => {
    setupModel(false)
    const entity = book.path + "/wiki/entities/守卫.md"
    const concept = book.path + "/wiki/concepts/凭证.md"
    const outline = book.path + "/wiki/outlines/第5章.md"
    await writeFileRaw(entity, "---\nsource_sequence: 1\n---\n守卫负责渡口交接。")
    await writeFileRaw(concept, "---\nsources: ['001.snapshot.json']\n---\n凭证上盖有蓝色印章。")
    await writeFileRaw(outline, "# 第5章\n下一章计划")
    const run = vi.spyOn(AgentRunner.prototype, "run").mockResolvedValue({ finalText: "已写完", toolCalls: [], roundsUsed: 1 })
    await writeViaMcp()
    expect(searchCalls()).toHaveLength(1)
    const files = (searchCalls()[0]![1] as { files: string[] }).files
    expect(files).toEqual([chapter])
    expect(files).not.toContain(outline)
    const prompt = JSON.stringify(run.mock.calls[0]![2])
    expect(prompt).toContain(quote)
    expect(prompt).not.toContain("守卫负责渡口交接。")
    expect(prompt).not.toContain("凭证上盖有蓝色印章。")
  })

  it.each([true, false])("旧章各资料栏一律跳过实体和概念，即使旧索引带有来源，JEV=%s", async (jev) => {
    setupModel(false)
    if (!jev) useWikiStore.setState({ jevConfig: null })
    const entity = book.path + "/wiki/entities/船夫.md"
    const mixed = book.path + "/wiki/concepts/通行证.md"
    const changed = book.path + "/wiki/entities/改稿.md"
    const keywords = "setting 设定 location 地点 canon 正史 rule 规则 style 风格 writing 写作"
    const original = "---\nsource_sequence: 1\n---\n" + keywords + "\n只有船夫认识旧船票。"
    const mixedText = "---\nsources: ['001.snapshot.json', '009.snapshot.json']\n---\n" + keywords + "\n第九章秘密印章已被销毁。"
    const oldText = "---\nsource_sequence: 1\n---\n" + keywords
    await writeFileRaw(entity, original)
    await writeFileRaw(mixed, mixedText)
    await writeFileRaw(changed, oldText)
    vi.mocked(invoke).mockImplementation(async (name, raw) => {
      if (name === "sag_scope_fingerprint") {
        expect((raw as { files: string[] }).files).toEqual([chapter])
        await writeFileRaw(changed, oldText + "\n校验后才补上的结局。")
        const hash = (text: string) => createHash("sha256").update(text).digest("hex")
        return { fingerprint: "chapter-five", chapters: [{ chapterNumber: 1, path: chapter }], pages: { [entity]: hash(original), [changed]: hash(oldText) } }
      }
      if (name === "sag_search") return [{ path: chapter, title: "渡口", content: quote, startLine: 5, endLine: 5, score: 1 }]
      return null
    })
    const pack = await buildContextPack(book.path, userRequest, 5, { categories: ["settings", "plot_tools"] })
    expect(pack.relatedSettings).not.toContain("只有船夫认识旧船票")
    expect(pack.canonRules).toBe("")
    expect(pack.writingStyle).toBe("")
    const prompt = contextPackToPrompt(pack, 20_000)
    expect(prompt).not.toContain("只有船夫认识旧船票")
    expect(prompt).not.toContain("第九章秘密印章")
    expect(prompt).not.toContain("校验后才补上的结局")
    if (jev) expect(prompt).toContain(quote)
    expect(searchCalls()).toHaveLength(jev ? 1 : 0)
  })

  it("同章交接期间发生等长修改就重新检索，新证据覆盖旧引文", async () => {
    setupModel(true)
    const first = await buildContextPack(book.path, userRequest, 5)
    const updated = "渡船只到白石码头。"
    await writeFileRaw(chapter, sourceText(updated))
    const next = await buildContextPack(book.path, userRequest, 5, { evidence: first.sagEvidence })
    expect(next.searchResults).toContain(anchor)
    expect(next.searchResults).toContain(updated)
    expect(next.searchResults).not.toContain(quote)
    expect(searchCalls()).toHaveLength(2)
  })

  it("无 JEV 时从上一章草稿原文承接，即使更早的定稿有结尾快照", async () => {
    setupModel(true)
    useWikiStore.setState({ jevConfig: null })
    const dir = book.path + "/wiki/chapters/"
    const records = [[2, "draft", false], [5, "draft", false], [6, "final", false]] as const
    for (const [n, status, excluded] of records) {
      await writeFileRaw(dir + `第${n}章.md`, `---\ntype: chapter\nchapter_number: ${n}\nchapter_status: ${status}\nai_exclude: ${excluded}\n---\n渡船的不可见事实${n}。`)
    }
    const third = dir + "第3章.md"
    const previousDraftPath = dir + "第4章.md"
    await writeFileRaw(third, "---\nchapter_number: 3\nchapter_status: final\n---\n众人登船。")
    await writeFileRaw(previousDraftPath, "---\nchapter_number: 4\nchapter_status: draft\n---\n渡船刚刚靠岸。")
    await writeFileRaw(book.path + "/.qmai/novel/snapshots/003.snapshot.json",
      JSON.stringify({ chapterNumber: 3, endingHook: "船刚出港。", summary: "众人登船。" }))
    await writeFileRaw(dir + "第4章-禁读.md", "---\nchapter_number: 4\nchapter_status: draft\nai_exclude: true\n---\n渡船的不可见事实。")
    vi.mocked(invoke).mockImplementation(async name => name === "sag_scope_fingerprint"
      ? { fingerprint: "fifth", chapters: [{ path: chapter, chapterNumber: 1 }, { path: third, chapterNumber: 3 }], previousDraftPath, pages: {} }
      : null)
    const pack = await buildContextPack(book.path, userRequest, 5)
    expect(pack.previousChapterEnding).toBe("渡船刚刚靠岸。")
    expect(pack.recentChapterContents?.join("\n")).toContain("渡船刚刚靠岸。")
    const bodies = await readPreviousChapterBodies(book.path, 5, 3)
    expect(bodies.map(ch => ch.number)).toEqual([3, 4])
    expect(bodies.at(-1)?.content).toBe("渡船刚刚靠岸。")
    const text = JSON.stringify(pack)
    expect(text).toContain(quote)
    expect(text).not.toContain("渡船的不可见事实")
    expect(searchCalls()).toHaveLength(0)
  })
})
