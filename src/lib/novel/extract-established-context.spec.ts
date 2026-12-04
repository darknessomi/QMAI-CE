import { describe, expect, it } from "vitest"
import { normalizeChapterSnapshot } from "./snapshot-format"
import { buildEstablishedContextForExtraction, parseCharacterRoleFileName } from "./extract-established-context"

describe("parseCharacterRoleFileName", () => {
  it("从文件名解析定位与姓名", () => {
    expect(parseCharacterRoleFileName("角色-主角-萧炎.md")).toEqual({ name: "萧炎", role: "主角" })
    expect(parseCharacterRoleFileName("角色-反派-纳兰嫣然.md")).toEqual({ name: "纳兰嫣然", role: "反派" })
    expect(parseCharacterRoleFileName("角色-导师-药老.md")).toEqual({ name: "药老", role: "导师" })
  })

  it("角色名里含短横线时不会被截断（按分隔符硬切会切错）", () => {
    expect(parseCharacterRoleFileName("角色-配角-张三-丰.md")).toEqual({ name: "张三-丰", role: "配角" })
  })

  it("定位必须来自已知枚举，且必须整段前缀匹配", () => {
    // 「主角光环」不是定位，不能被当成 role=主角 匹配掉
    expect(parseCharacterRoleFileName("角色-主角光环-某人.md")).toBeNull()
    expect(parseCharacterRoleFileName("角色-神秘人-某人.md")).toBeNull()
  })

  it("非角色文件一律返回 null", () => {
    expect(parseCharacterRoleFileName("设定-力量体系.md")).toBeNull()
    expect(parseCharacterRoleFileName("角色-主角-.md")).toBeNull()
    expect(parseCharacterRoleFileName("角色-主角-萧炎.txt")).toBeNull()
    expect(parseCharacterRoleFileName("随便什么.md")).toBeNull()
  })
})

describe("按提取章号取前情", () => {
  it("只纳入此前正文的有效事实和当时仍有效的伏笔", async () => {
    const s = (chapterNumber: number, foreshadowingChanges: string[], facts: string[], outline = false) =>
      normalizeChapterSnapshot({ chapterNumber, foreshadowingChanges, newCanonFacts: facts, sourceType: outline ? "outline" : "chapter" })!
    const snapshots = [
      s(10, ["新增：钥匙：藏在阁楼"], ["商店已关门"]), s(12, ["回收：钥匙：已经找到"], []),
      s(8, ["新增：取货回执"], []), s(288, ["新增：未来的暗线"], []), s(3, [], ["卷纲的未来安排"], true),
    ]
    const context = await buildEstablishedContextForExtraction("/书", 35, snapshots)
    expect(context).toContain("取货回执")
    expect(context).toContain("商店已关门")
    expect(context).not.toMatch(/钥匙|未来/)
    expect(await buildEstablishedContextForExtraction("/书", 1, snapshots)).toBe("")
    expect(context.length).toBeLessThanOrEqual(1500)
  })
})
