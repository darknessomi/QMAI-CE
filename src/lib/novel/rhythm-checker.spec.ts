import { describe, expect, it } from "vitest"
import type { ChapterPosition } from "./chapter-positioning"
import { checkEightNodeStructure, checkEmotionArc, checkEnjoymentRhythm } from "./rhythm-checker"

function chapter(
  chapterNumber: number,
  type: ChapterPosition["type"],
  emotionIntensity: ChapterPosition["emotionIntensity"],
): ChapterPosition {
  return { chapterNumber, type, emotionIntensity, pressureLevel: 2, note: "" }
}

describe("卷纲节奏检查", () => {
  it("区分单章、三章和七章的节奏缺口，并提示低强度收尾", () => {
    const warnings = checkEnjoymentRhythm([
      chapter(1, "opening", 3), chapter(2, "development", 4), chapter(3, "turn", 5),
      chapter(4, "buildup", 6), chapter(5, "development", 4), chapter(6, "resolution", 4),
      chapter(7, "resolution", 3),
    ], 7)
    expect(warnings).toEqual([
      "第1章为opening类型且情绪强度仅3，可能存在微爽点/微好奇/期待点不足",
      "第4-6章区间内无高潮或转折章，建议每3章至少解决1个冲突",
      "第7-7章区间内无高潮或转折章，建议每3章至少解决1个冲突",
      "第1-7章区间内无高潮章，建议每7章至少安排1个大爽点",
      "结尾连续3章均为收束或发展类型，缺乏期待钩子，建议在最后章节安排钩子或高潮",
    ])
  })

  it("不对空卷或有转折和高潮的短卷发出节奏警告", () => {
    expect(checkEnjoymentRhythm([], 0)).toEqual([])
    expect(checkEnjoymentRhythm([
      chapter(1, "opening", 4), chapter(2, "turn", 6), chapter(3, "climax", 8),
    ], 3)).toEqual([])
  })

  it("分别报告缺失的结构、收束、伏笔和节奏信息", () => {
    expect(checkEightNodeStructure("第一卷")).toEqual([
      expect.stringContaining("缺少对标结构坐标表"),
      expect.stringContaining("开篇（5-10%）缺少钩子"),
      expect.stringContaining("1/4位置缺少激励"),
      expect.stringContaining("中点位置缺少情节逆转"),
      expect.stringContaining("3/4位置缺少情节转折"),
      expect.stringContaining("结尾缺少收束"),
      expect.stringContaining("结尾缺少下一卷钩子"),
      expect.stringContaining("缺少情绪弧线"),
      expect.stringContaining("缺少爽点节奏表"),
    ])
    expect(checkEightNodeStructure("结构节点、开局悬念、激励事件、情节逆转、最终高潮、卷尾收束、下一卷伏笔、情绪基调、爽点节奏")).toEqual([])
  })

  it("情绪弧线缺失时停止细节判断，已有概要时指出缺少的轨迹", () => {
    expect(checkEmotionArc("第一卷")).toEqual(["缺少情绪弧线描述，无法检查情绪起伏"])
    expect(checkEmotionArc("情绪基调：紧张")).toEqual([
      expect.stringContaining("未明确描述W形"),
      expect.stringContaining("未检测到明确的阶梯上升"),
      expect.stringContaining("缺少具体数值"),
      expect.stringContaining("缺少章节定位分布表"),
    ])
    expect(checkEmotionArc("情绪弧线 W形 螺旋上升，情绪强度按章节记录\n| 章 | 定位 | 情绪强度 |")).toEqual([])
  })
})
