import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import type { CharacterState } from "./character-state"
import type { Foreshadowing } from "./foreshadowing-tracker"
import { buildSectionBriefing } from "./section-briefing"
import { progressPath, serializeContextMd } from "./tracking-files"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

let project: Awaited<ReturnType<typeof createTempProject>>
const stamp = "2026-11-28T00:00:00.000Z"

function character(change: Partial<CharacterState> & Pick<CharacterState, "characterName">): CharacterState {
  return {
    status: "正常", currentLocation: "未知", equipment: [], abilities: [], relationships: {},
    lastUpdatedChapter: 1, lastUpdatedAt: stamp, ...change,
  }
}

function foreshadowing(change: Partial<Foreshadowing> & Pick<Foreshadowing, "id" | "description">): Foreshadowing {
  return {
    name: change.description, status: "planted", plantedChapter: 1, advancedChapters: [],
    relatedEvents: [], relatedCharacters: [], notes: "", ...change,
  }
}

async function seedRecords() {
  await Promise.all([
    writeFileRaw(`${project.path}/.qmai/novel/character-states.json`, JSON.stringify({
      lastUpdated: stamp,
      characters: [
        character({ characterName: "陆秋", currentLocation: "古城门", status: "脚伤未愈", publicImage: "过路旅客" }),
        character({ characterName: "赵禾", lastUpdatedChapter: 2, status: "不可读取的行踪" }),
        character({ characterName: "韩宁", lastUpdatedChapter: 4, status: "尚未发生的行踪" }),
        character({ characterName: "许岚", status: "没有出场的角色" }),
      ],
    })),
    writeFileRaw(`${project.path}/.qmai/novel/foreshadowing-tracker.json`, JSON.stringify({
      lastUpdated: stamp,
      items: [
        foreshadowing({ id: "letter", description: "未署名信件", importance: "high", expectedResolveChapter: 3 }),
        foreshadowing({ id: "horse", description: "少了一匹马", status: "advanced", relatedCharacters: ["陆秋"], advancedChapters: [1] }),
        foreshadowing({ id: "keys", description: "两把旧钥匙", status: "resolved", resolvedChapter: 1, importance: "low" }),
        foreshadowing({ id: "outside", description: "不可读取的名单", advancedChapters: [2], relatedCharacters: ["陆秋"] }),
        foreshadowing({ id: "cancelled", description: "放弃的暗号", status: "abandoned", relatedCharacters: ["陆秋"] }),
        foreshadowing({ id: "future", description: "以后才出现的来信", plantedChapter: 3, relatedCharacters: ["陆秋"] }),
        foreshadowing({ id: "other", description: "无关的酒馆传闻" }),
      ],
    })),
    writeFileRaw(progressPath(project.path), serializeContextMd({
      lastCompletedChapter: 2, lastCompletedChapterTitle: "城门关闭", lastUpdated: stamp,
      currentArc: "守城篇", activeForeshadowingCount: 6, keyPendingForeshadowing: ["未署名信件"],
      relationshipStatus: "陆秋与城门守卫暂时合作", nextChapterGuidance: "城门东侧查找马匹", notes: [],
    })),
  ])
}

beforeEach(async () => { project = await createTempProject("section-briefing") })
afterEach(async () => project.cleanup())

describe("本节速记的章节和角色边界", () => {
  const outline = "出场角色：陆秋、赵禾\n- 韩宁（卫队）\n伏笔：未署名信件\n铺垫：两把旧钥匙"

  it("筛选出场角色和相关伏笔，略过不可读取及尚未发生的记录", async () => {
    await seedRecords()
    const readable = new Map([[1, `${project.path}/wiki/chapters/第1章.md`]])
    const { text } = await buildSectionBriefing(project.path, 3, outline, "陆秋穿过城门", readable)
    expect(text).toContain("**陆秋** 脚伤未愈 （古城门） ——公众形象：过路旅客")
    expect(text).toContain("未署名信件 — 状态：已埋设（预计本章回收），重要度：高")
    expect(text).toContain("少了一匹马 — 状态：推进中")
    expect(text).toContain("两把旧钥匙 — 状态：已回收，重要度：低")
    for (const excluded of ["赵禾", "韩宁", "许岚", "不可读取的名单", "放弃的暗号", "以后才出现的来信", "无关的酒馆传闻", "守城篇"]) {
      expect(text).not.toContain(excluded)
    }
  })

  it("历史章节可完整读取时加入世界观约束，未指定章号时只返回角色等不依赖章号的信息", async () => {
    await seedRecords()
    const readable = new Map([1, 2].map((n) => [n, `${project.path}/wiki/chapters/第${n}章.md`]))
    const { text } = await buildSectionBriefing(project.path, 3, outline, "", readable)
    expect(text).toContain("**赵禾** 不可读取的行踪")
    expect(text).toContain("### 世界观约束\n- 当前剧情阶段：守城篇\n- 当前关系状态：陆秋与城门守卫暂时合作")
    const undated = await buildSectionBriefing(project.path, undefined, outline)
    expect(undated.text).toContain("**陆秋**")
    expect(undated.text).not.toContain("相关伏笔")
    expect(undated.text).not.toContain("当前剧情阶段")
  })

  it("新项目无历史配置时返回空速记", async () => {
    expect(await buildSectionBriefing(project.path, 1, " ")).toEqual({ text: "", characterBriefs: [] })
  })
})
