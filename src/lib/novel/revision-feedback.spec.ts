import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { LintResult } from "@/lib/lint"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import type { NovelReviewResult } from "./review-adapter"
import {
  buildRevisionDirectives,
  createEmptyRevisionFeedback,
  loadRevisionFeedbackForContext,
  persistRevisionFeedbackForChapter,
  pickRevisionFeedbackFromLintResults,
  pickRevisionFeedbackFromReviewResults,
} from "./revision-feedback"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

type Feedback = ReturnType<typeof createEmptyRevisionFeedback>
let project: Awaited<ReturnType<typeof createTempProject>>

function review(severity: NovelReviewResult["severity"], message: string, suggestion = ""): NovelReviewResult {
  return { severity, message, suggestion, type: "timeline", evidence: "", relatedMemory: "" }
}

function lint(type: LintResult["type"], detail: string): LintResult {
  return { type, detail, severity: "warning", page: "chapter-001.md" }
}

function feedback(fields: Partial<Feedback>): Feedback {
  return { ...createEmptyRevisionFeedback(), ...fields }
}

beforeEach(async () => {
  project = await createTempProject("revision-feedback")
})

afterEach(async () => {
  await project.cleanup()
})

describe("返修反馈提取", () => {
  it("按严重程度归类审稿反馈并去重，带跨章要求的条目进入下一章提示", () => {
    const result = pickRevisionFeedbackFromReviewResults([
      review("error", " 首段时间错误 ", "统一成傍晚"),
      review("error", "首段时间错误", "统一成傍晚"),
      review("warning", "让对白更简洁", "让对白更简洁"),
      review("info", "下一章回收门钥匙"),
      review("error", " ", " "),
    ])
    expect(result).toEqual({
      mustFix: ["首段时间错误；统一成傍晚"],
      shouldImprove: ["让对白更简洁", "下一章回收门钥匙"],
      carryToNextChapter: ["下一章回收门钥匙"],
    })
    expect(buildRevisionDirectives(result)).toContain("  - 首段时间错误；统一成傍晚\n")
    expect(buildRevisionDirectives(result)).toMatch(/下一章继续记住：\n  - 下一章回收门钥匙$/)
    expect(buildRevisionDirectives(createEmptyRevisionFeedback())).toBe("")
  })

  it("只采纳有内容的语义检查反馈，分别识别冲突、过期设定和建议", () => {
    expect(pickRevisionFeedbackFromLintResults([
      lint("broken-link", "[contradiction] 这只是索引断链"),
      lint("semantic", "[contradiction] 商队行程不一致"),
      lint("semantic", "[stale] 指挥官职务已经变更"),
      lint("semantic", "[suggestion] 下一章承接线索"),
      lint("semantic", " "),
    ])).toEqual({
      mustFix: ["[contradiction] 商队行程不一致", "[stale] 指挥官职务已经变更"],
      shouldImprove: ["[suggestion] 下一章承接线索"],
      carryToNextChapter: ["[suggestion] 下一章承接线索"],
    })
  })
})

describe("返修反馈存储和窗口", () => {
  it("同章重跑审稿会替换审稿反馈，保留连贯性检查的反馈", async () => {
    await persistRevisionFeedbackForChapter(project.path, 4, "review", feedback({ mustFix: ["旧审稿"] }))
    await persistRevisionFeedbackForChapter(project.path, 4, "lint", feedback({ shouldImprove: ["检查建议"] }))
    await persistRevisionFeedbackForChapter(project.path, 4, "review", feedback({ mustFix: [" 新审稿 ", "新审稿"] }))

    expect(await loadRevisionFeedbackForContext(project.path, 4)).toEqual({
      mustFix: ["新审稿"], shouldImprove: ["检查建议"], carryToNextChapter: [],
    })
  })

  it("默认合并当章反馈、前一章承接项和以前两章的硬性问题", async () => {
    const fixtures = [
      [1, "范围外硬伤", "范围外建议", "范围外承接"],
      [2, "较早硬伤", "较早建议", "较早承接"],
      [3, "上一章硬伤", "上一章建议", "上一章承接"],
      [4, "当章硬伤", "当章建议", "当章承接"],
      [5, "未来硬伤", "未来建议", "未来承接"],
    ] as const
    for (const [chapter, mustFix, shouldImprove, carry] of fixtures) {
      await persistRevisionFeedbackForChapter(project.path, chapter, "review", {
        mustFix: [mustFix], shouldImprove: [shouldImprove], carryToNextChapter: [carry],
      })
    }
    expect(await loadRevisionFeedbackForContext(project.path, 4)).toEqual({
      mustFix: ["当章硬伤", "上一章硬伤", "较早硬伤"],
      shouldImprove: ["当章建议"],
      carryToNextChapter: ["当章承接", "上一章承接"],
    })
    expect(await loadRevisionFeedbackForContext(project.path, 4, {
      currentChapterIncludeShouldImprove: false,
      previousChapterCarryEnabled: false,
      lookbackChapterCount: 1,
      lookbackIncludeMustFixOnly: false,
    })).toEqual({
      mustFix: ["当章硬伤", "上一章硬伤"],
      shouldImprove: ["上一章建议"],
      carryToNextChapter: ["当章承接"],
    })
    expect((await loadRevisionFeedbackForContext(project.path)).mustFix)
      .toEqual(["范围外硬伤", "较早硬伤", "上一章硬伤", "当章硬伤", "未来硬伤"])
  })

  it("可读取无章节号的旧格式，缺失、损坏或无法归属章节时回退", async () => {
    const path = `${project.path}/.qmai/novel/revision-feedback.json`
    expect(await loadRevisionFeedbackForContext(project.path)).toEqual(createEmptyRevisionFeedback())
    await writeFileRaw(path, JSON.stringify({ mustFix: [" 同步地名 ", "同步地名", ""] }))
    expect(await loadRevisionFeedbackForContext(project.path, 0)).toEqual(feedback({ mustFix: ["同步地名"] }))
    expect(await loadRevisionFeedbackForContext(project.path, 1)).toEqual(createEmptyRevisionFeedback())
    await writeFileRaw(path, "{")
    expect(await loadRevisionFeedbackForContext(project.path)).toEqual(createEmptyRevisionFeedback())
    expect(await loadRevisionFeedbackForContext(project.path, 1)).toEqual(createEmptyRevisionFeedback())
  })
})
