import { describe, expect, it } from "vitest"
import { snapshotToGraphEdges } from "./graph-adapter"
import type { ChapterSnapshot } from "./chapter-ingest"
import { normalizeChapterSnapshot } from "./snapshot-format"
import { buildChapterIngestOutput } from "./chapter-ingest-output"

describe("从快照读取关系", () => {
  it("snapshotToGraphEdges 会把纯名称关系边归一到已知实体节点", () => {
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-1",
      chapterNumber: 1,
      summary: "测试章节",
      characters: ["杨妙萍", "庆川"],
      locations: [],
      organizations: ["院里"],
      items: ["竹哨"],
      events: [],
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [
        "杨妙萍->对抗->庆川",
        "杨妙萍->持有->竹哨(交给杨妙萍保管)",
        "庆川->属于->院里(编号092)",
      ],
    }

    expect(snapshotToGraphEdges(snapshot)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "character:杨妙萍",
        target: "character:庆川",
        relation: "对抗",
      }),
      expect.objectContaining({
        source: "character:杨妙萍",
        target: "item:竹哨",
        relation: "HAS_ITEM",
      }),
      expect.objectContaining({
        source: "character:庆川",
        target: "organization:院里",
        relation: "BELONGS_TO",
      }),
    ]))
  })

  it("relationshipChanges 也变成图谱边：模型常把人物关系只写在这一栏", () => {
    // graphEdges 留空、relationshipChanges 有内容 —— 这是真实输出里很常见的形状。
    // 只认 graphEdges 的话，「主角和谁有关系」在图谱上是空的，而记忆中心里明明有。
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-2",
      chapterNumber: 2,
      summary: "测试章节",
      characters: ["林清越", "沈砚"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: ["林清越->SUSPECTS->沈砚", "沈砚->ALLY_OF->林清越"],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: [],
    }

    expect(snapshotToGraphEdges(snapshot)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "character:林清越",
        target: "character:沈砚",
        relation: "SUSPECTS",
      }),
      expect.objectContaining({
        source: "character:沈砚",
        target: "character:林清越",
        relation: "ALLY_OF",
      }),
    ]))
  })

  it("同一关系在两个栏位都写了：只留一条边", () => {
    const snapshot: ChapterSnapshot = {
      chapterId: "chapter-3",
      chapterNumber: 3,
      summary: "测试章节",
      characters: ["林清越", "沈砚"],
      locations: [],
      organizations: [],
      items: [],
      events: [],
      characterStateChanges: [],
      relationshipChanges: ["林清越->SUSPECTS->沈砚"],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: [],
      timelineEvents: [],
      conflicts: [],
      endingHook: "",
      graphNodes: [],
      graphEdges: ["林清越->SUSPECTS->沈砚"],
    }

    const matched = snapshotToGraphEdges(snapshot).filter(
      (edge) => edge.source === "character:林清越" && edge.target === "character:沈砚",
    )
    expect(matched).toHaveLength(1)
  })

  it("新快照只派生有原文的关系，兼容字段不能触发建页", () => {
    const snapshot = normalizeChapterSnapshot({
      formatVersion: 2, chapterNumber: 3, characters: ["沈砚"], characterAliases: { 甲: ["沈砚"] },
      memories: [{ field: "relationshipChanges", subject: "沈砚", relation: "合作", target: "林清越", text: "两人合办此案", quote: "沈砚与林清越合办此案。" }],
    })!
    const output = buildChapterIngestOutput(snapshot)
    expect(snapshot.characters).toEqual([])
    expect(output.wikiUpdatePatch.entries).toEqual([])
    expect(output.graphDerivation.edges).toEqual([expect.objectContaining({
      source: "character:沈砚", target: "character:林清越", relation: "ALLY_OF",
      sourceRef: expect.objectContaining({ chapterNumber: 3, evidence: "沈砚与林清越合办此案。" }),
    })])
  })
})
