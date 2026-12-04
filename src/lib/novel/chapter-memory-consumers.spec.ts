import { describe, expect, it } from "vitest"
import { emptyCognitionState, mergeCognitionFromSnapshot } from "./character-cognition"
import { runFactCheck } from "./fact-snapshot"
import { buildMemoryProjection } from "./memory-rebuild"
import { collectItemRecords } from "./item-category"
import { normalizeChapterSnapshot } from "./snapshot-format"
import type { ChapterMemory } from "./chapter-memory-records"
import { verifyExtractedChapterMemories } from "./chapter-memory-records"
import { filterRemovedMemories } from "./memory-cleanup-policy"

const snap = (chapterNumber: number, memories: ChapterMemory[]) => normalizeChapterSnapshot({ chapterNumber, formatVersion: 2, memories })!

describe("带原文的章节记忆", () => {
  it("新提取和旧快照都将误分的设备或项目进展归为事件，保留证据、角色职责及清理决定", async () => {
    const rows: ChapterMemory[] = [
      { field: "characterStateChanges", subject: "三艘新渡船", text: "渡船交付", quote: "三艘新渡船已经交付。" },
      { field: "characterStateChanges", subject: "渡口改建项目", text: "完成验收", quote: "渡口改建项目完成验收。" },
      { field: "characterStateChanges", subject: "渡口改建项目负责人", text: "离任", quote: "渡口改建项目负责人今天离任。" },
      { field: "newCanonFacts", subject: "三艘新渡船", text: "准载十人", quote: "每艘渡船准载十人。" },
      { field: "events", subject: "轮渡公司", text: "完成验收", quote: "轮渡公司完成了另一处码头的验收。" },
    ]
    const { memories } = await verifyExtractedChapterMemories(rows, rows.map(m => m.quote).join(""), async () => { throw new Error("引文均来自原稿") })
    const old = snap(4, rows)
    expect(memories).toEqual(old.memories)
    expect(memories.slice(0, 2)).toEqual(rows.slice(0, 2).map(m => ({ ...m, field: "events", reclassifiedFrom: "characterStateChanges" })))
    expect(old.events).toEqual(["渡船交付", "完成验收"])
    expect(old.newCanonFacts).toEqual(["准载十人"])
    expect(buildMemoryProjection([old]).characters.characters.map(c => c.characterName)).toEqual(["渡口改建项目负责人"])
    const kept = filterRemovedMemories(snap(4, memories), { version: 1, kept: [], removed: [
      { chapterNumber: 4, field: "characterStateChanges", text: "渡船交付" },
      { chapterNumber: 4, field: "characterStateChanges", text: "完成验收" },
    ] })
    expect(kept.events).toEqual(["完成验收"])
    expect(kept.memories?.some(m => m.text === "渡船交付")).toBe(false)
    expect(kept.memories?.filter(m => m.text === "完成验收")).toEqual([rows[4]])
  })
  it("人物状态只用有证据的同人别名，旧快照猜出的同姓不能覆盖具名身份", () => {
    const legacy = normalizeChapterSnapshot({ chapterNumber: 1, characterAliases: { "甲主任": ["小于"] } })!
    const sample = snap(3, [
      { field: "newCanonFacts", text: "于宁也叫小于", subject: "于宁", alias: "小于", quote: "小于就是于宁。" },
      { field: "characterStateChanges", text: "已返岗", subject: "小于", quote: "小于昨天返岗了。" },
      { field: "knowledgeChanges", text: "仍不知信是谁寄的", subject: "于宁", quote: "于宁仍不知是谁寄的。" },
    ])
    expect(buildMemoryProjection([legacy, sample]).characters.characters.map(c => c.characterName)).toEqual(["于宁"])
    expect(mergeCognitionFromSnapshot(emptyCognitionState(), sample).characters).toEqual([
      { character: "于宁", knows: [], doesNotKnow: ["仍不知信是谁寄的"] },
    ])
  })

  it("隔章比较物品归属、负责人、关系和规格，并附对应原句", async () => {
    const last = snap(2, [
      { field: "newCanonFacts", subject: "门卡", holder: "小安", limitation: "只能进西楼", text: "门卡交给小安", quote: "小安收下门卡，只能进西楼。" },
      { field: "newCanonFacts", subject: "工厂", leader: "老齐", text: "老齐管工厂", quote: "工厂归老齐管。" },
      { field: "relationshipChanges", subject: "于宁", target: "邱林", relation: "合作", text: "两人合作", quote: "于宁与邱林约定合作。" },
      { field: "events", subject: "联合工程地质观测车", text: "观测车到站", quote: "八十吨级地质观测车刚刚到站。" },
    ])
    const next = snap(75, [
      { field: "events", subject: "联合地质观测车", text: "观测车入库", quote: "二十二吨级联合地质观测车入了库。" },
      { field: "events", subject: "门卡", holder: "小刘", text: "小刘带着门卡", quote: "门卡在小刘手里。" },
      { field: "newCanonFacts", subject: "工厂", leader: "阿春", text: "阿春负责", quote: "工厂由阿春负责。" },
      { field: "relationshipChanges", subject: "于宁", target: "邱林", relation: "敌对", text: "双方立场敌对", quote: "于宁把邱林列为敌人。" },
    ])
    const history = [next, snap(40, []), last]
    const reports = (await runFactCheck(history)).results
    expect(reports.map(r => r.type).sort()).toEqual(["item_holder_change", "org_flip", "relationship_reversal", "setting_conflict"])
    const transfer = snap(76, [{ field: "events", subject: "门卡", holder: "阿春", text: "门卡交接完毕", quote: "小刘将门卡交给了阿春。" }])
    expect((await runFactCheck([...history, transfer])).results.some(r => r.chapters.includes(76))).toBe(false)
    const specification = reports.find(r => r.type === "setting_conflict")!
    expect(specification.evidenceA).toContain(last.memories![3].quote)
    expect(specification.evidenceB).toContain(next.memories![0].quote)
    expect(collectItemRecords(history)).toMatchObject([{ name: "门卡", holder: "小刘", previousHolders: "小安", limitations: "只能进西楼" }])
  })
})
