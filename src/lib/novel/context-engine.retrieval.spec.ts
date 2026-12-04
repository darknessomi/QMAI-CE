import { beforeEach, describe, expect, it, vi } from "vitest"
import { searchWiki } from "@/lib/search"
import { useWikiStore } from "@/stores/wiki-store"
import { novelMixedSearch } from "./search-adapter"
import { buildContextPack, searchRelevantContentUnified } from "./context-engine"
import { prepareSagChapterScope, searchSagProject } from "../sag-search"
import { withMemoryWriteLock } from "./memory-cleanup-policy"

vi.mock("../sag-search", async importOriginal => ({
  ...await importOriginal<typeof import("../sag-search")>(), searchSagProject: vi.fn(), prepareSagChapterScope: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  fileExists: vi.fn(async () => false),
  readFile: vi.fn(),
  listDirectory: vi.fn(async () => []),
}))
vi.mock("@/lib/search", () => ({
  tokenizeQuery: (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean),
  searchWiki: vi.fn(),
}))
vi.mock("./search-adapter", async importOriginal => ({
  ...await importOriginal<typeof import("./search-adapter")>(),
  novelMixedSearch: vi.fn(),
  eligibleLocalSource: vi.fn(() => true),
  isHistoricalProjectionSnippet: vi.fn(() => false),
  isAuthoritativeGenerationPath: vi.fn((path: string) => path.includes("/wiki/memory/")),
}))

const mockSearchWiki = vi.mocked(searchWiki)
const mockNovelMixedSearch = vi.mocked(novelMixedSearch)

describe("searchRelevantContentUnified retrieval noise control", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({ jevConfig: null })
  })

  it("uses local results and emits one result per normalized path", async () => {
    mockNovelMixedSearch.mockResolvedValue([{
      type: "keyword",
      path: "/project/wiki/memory/shared.md",
      title: "Shared Memory",
      snippet: "Matched semantic chunk",
      relevance: 0.9,
    }])
    mockSearchWiki.mockResolvedValue([{
      path: "/project/wiki/memory/shared.md",
      title: "Shared Memory",
      snippet: "Different index excerpt",
      score: 0.5,
    }])

    const output = await searchRelevantContentUnified(
      "/project",
      "continue the northern faction plot",
      12,
      5,
    )

    expect(output.match(/- Shared Memory:/g)).toHaveLength(1)
    expect(mockSearchWiki).toHaveBeenCalledWith(
      "/project",
      expect.stringContaining("continue the northern faction plot"),
      expect.objectContaining({
        localOnly: true,
        topK: 5,
      }),
    )
  })
})

describe("写作证据", () => {
  const project = "/project"
  const config = { endpoint: "http://test", model: "model" }
  beforeEach(() => {
    vi.clearAllMocks()
    useWikiStore.setState({ novelMode: true, jevConfig: config })
    vi.mocked(prepareSagChapterScope).mockResolvedValue({
      files: [], chapters: new Map([[4, "/project/QM/chapters/4.md"]]), pages: new Map(), fingerprint: "before-5", previousDraftPath: undefined,
    })
  })
  const options = {
    // 用最小的章纲与章节目标验证实际组包，其他来源采用已知的本地读取逻辑。
    categories: ["outline", "plot_tools"] as ("outline" | "plot_tools")[],
    loadAdapter: {
      async load<T>(source: { name: string }, _context: unknown, direct: () => Promise<T>): Promise<T> {
        return source.name === "chapterOutline" ? "第5章目标：周羽赶赴渡口" as T : direct()
      },
    },
  }

  it("在记忆锁外执行一次检索并保留可定位引文，复用时不重新判定", async () => {
    vi.mocked(searchSagProject).mockImplementation(async () => {
      await withMemoryWriteLock(project, async () => {})
      return [{ path: "/project/QM/chapters/one.md", title: "第一章", content: "船已靠岸。", startLine: 5, endLine: 5, score: 0.9 }]
    })
    const pack = await buildContextPack(project, "继续写第5章", 5, options)
    expect(searchSagProject).toHaveBeenCalledWith(project, expect.stringContaining("周羽赶赴渡口"), expect.any(Number), expect.objectContaining({ beforeChapter: 5 }))
    expect(pack.searchResults).toContain("QM/chapters/one.md 第 5–5 行")
    expect(pack.searchResults).toContain("船已靠岸。")
    const reused = await buildContextPack(project, "完成同一章正文", 5, { ...options, evidence: pack.sagEvidence })
    expect(reused.searchResults).toBe(pack.searchResults)
    expect(searchSagProject).toHaveBeenCalledTimes(1)
    await buildContextPack(project, "写第6章", 6, { ...options, evidence: pack.sagEvidence })
    expect(searchSagProject).toHaveBeenCalledTimes(2)
  })

  it("SAG 引文命中的伏笔只作为前情，复用证据也不产生推进指令", async () => {
    vi.mocked(searchSagProject).mockResolvedValue([{
      path: "/project/QM/chapters/one.md", title: "白鹤渡口", content: "青铜钥匙还挂在门后。", startLine: 5, endLine: 5, score: 1,
    }])
    const snapshotOptions = {
      categories: ["foreshadowing", "plot_tools"] as ("foreshadowing" | "plot_tools")[],
      loadAdapter: {
        async load<T>(source: { name: string }, _context: unknown, direct: () => Promise<T>): Promise<T> {
          return source.name === "snapshots"
            ? { foreshadowingSignals: ["青铜钥匙：未回收", "白鹤：未回收"] } as T
            : direct()
        },
      },
    }
    const first = await buildContextPack(project, "写第5章", 5, snapshotOptions)
    const reused = await buildContextPack(project, "写第5章", 5, { ...snapshotOptions, evidence: first.sagEvidence })
    for (const pack of [first, reused]) {
      expect(pack.foreshadowingStates).toBe("青铜钥匙：未回收")
      expect(pack.mustDo + pack.nextChapterAdvice).not.toContain("青铜钥匙")
    }
    expect(searchSagProject).toHaveBeenCalledOnce()
  })

  it("按本章细纲选伏笔，只将明确安排的动作列为必做；旧检索索引中的设备不进入人物栏", async () => {
    const sources: Record<string, unknown> = {
      chapterOutline: "# 第5章\n- **一句话目标：** 船长核对签章\n场景：船长拿出旧船票。\n- **本章回收伏笔：** 铜印\n- **本章预埋伏笔：** 无",
      retrieval: { entries: [{
        chapterNumber: 4, chapterTitle: "启程", summary: "船长启程",
        characterStates: "三艘新渡船：已交付；船长：已返岗",
        foreshadowingChanges: "新增：交办单；新增：铜印：印着“东门”二字；回收：旧船票", timelineEvents: "",
      }] },
      fallbackForeshadowingStates: "F003 旧船票：未回收",
    }
    const pack = await buildContextPack(project, "写第5章", 5, {
      categories: ["outline", "foreshadowing", "character_states"],
      loadAdapter: { async load<T>(source: { name: string }) { return (sources[source.name] ?? "") as T } },
    })
    expect(pack.mustDo).toContain("本章回收伏笔：铜印")
    expect(pack.chapterGoal).toBe("船长核对签章")
    expect(pack.mustDo).not.toMatch(/交办单|旧船票|预埋伏笔/)
    expect(pack.nextChapterAdvice).not.toMatch(/交办单|旧船票/)
    expect(pack.foreshadowingStates.split("\n").sort()).toEqual(["回收：旧船票", "新增：铜印：印着“东门”二字"].sort())
    expect(pack.characterStates).toBe("第4章：船长：已返岗")
    expect(pack.mustAvoid).not.toContain("新渡船")
  })

  it("只有章号和上章遗留伏笔时，保留参考状态，必做和续写建议均为空", async () => {
    const sources: Record<string, unknown> = {
      chapterOutline: "# 第5章\n- **未回收伏笔：** 铜印",
      snapshots: { foreshadowingSignals: ["新增：铜印"] },
    }
    const pack = await buildContextPack(project, "写第5章", 5, {
      categories: ["outline", "foreshadowing"],
      loadAdapter: { async load<T>(source: { name: string }) { return (sources[source.name] ?? "") as T } },
    })
    expect(pack.foreshadowingStates).toBe("新增：铜印")
    expect([pack.chapterGoal, pack.mustDo, pack.nextChapterAdvice]).toEqual(["", "", ""])
  })

  it("失败时保留章纲，下一阶段重试并取得原文证据", async () => {
    vi.mocked(searchSagProject)
      .mockRejectedValueOnce(new Error("模型服务不可用"))
      .mockResolvedValue([{ path: "/project/QM/chapters/one.md", title: "第一章", content: "船已靠岸。", startLine: 5, endLine: 5, score: 0.9 }])
    const pack = await buildContextPack(project, "写第5章", 5, options)
    expect(pack.outline).toContain("周羽赶赴渡口")
    expect(pack.sagEvidence?.warning).toContain("模型服务不可用")
    expect(pack.searchResults).toBe("")
    expect(novelMixedSearch).not.toHaveBeenCalled()

    const next = await buildContextPack(project, "写第5章", 5, { ...options, evidence: pack.sagEvidence })
    expect(searchSagProject).toHaveBeenCalledTimes(2)
    expect(next.sagEvidence?.warning).toBeUndefined()
    expect(next.searchResults).toContain("船已靠岸。")
  })

  it("成功但零命中时，下一阶段复用空结果", async () => {
    vi.mocked(searchSagProject).mockResolvedValue([])
    const first = await buildContextPack(project, "写第5章", 5, options)
    const next = await buildContextPack(project, "写第5章", 5, { ...options, evidence: first.sagEvidence })
    expect(searchSagProject).toHaveBeenCalledOnce()
    expect(next.sagEvidence?.warning).toBeUndefined()
    expect(next.searchResults).toBe("")
  })

  it("已保存的配置无法读取时保留本章章纲并告知错误", async () => {
    useWikiStore.setState({ jevConfig: null, jevConfigLoadError: "无法读取决策配置" })
    try {
      const pack = await buildContextPack(project, "写第5章", 5, options)
      expect(pack.outline).toContain("周羽赶赴渡口")
      expect(pack.sagEvidence?.warning).toContain("无法读取决策配置")
      expect(novelMixedSearch).not.toHaveBeenCalled()
      expect(searchSagProject).not.toHaveBeenCalled()
    } finally {
      useWikiStore.setState({ jevConfigLoadError: null })
    }
  })
})
