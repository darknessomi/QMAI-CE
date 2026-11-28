import { describe, expect, it } from "vitest"
import {
  extractChapterOutlineStatus,
  isLikelyChapterOutline,
  runChapterOutlineQualityCheck,
  runVolumeOutlineQualityCheck,
  summarizeChapterOutlineQuality,
} from "./outline-quality-check"
import { getChapterOutlineTemplate, getVolumeOutlineTemplate } from "./outline-templates"

describe("章纲质量检查", () => {
  it("完整章纲模板应通过关键质量检查", () => {
    const content = getChapterOutlineTemplate(1, "账号交接")
    const summary = summarizeChapterOutlineQuality(content)

    expect(summary.valid).toBe(true)
    expect(summary.errors).toEqual([])
    expect(summary.items.some((item) => item.category === "核心事件" && item.status === "pass")).toBe(true)
    expect(summary.items.some((item) => item.category === "场景顺序" && item.status === "pass")).toBe(true)
  })

  it("核心事件不足应返回错误", () => {
    const content = getChapterOutlineTemplate(1, "账号交接").replace(
      /- 事件3：[\s\S]*?- 事件6：[\s\S]*?(?=\n\n## 场景顺序)/,
      "",
    )
    const result = runChapterOutlineQualityCheck(content)

    expect(result.find((item) => item.category === "核心事件")?.status).toBe("error")
    expect(result.find((item) => item.category === "核心事件")?.details?.join("\n")).toContain("至少需要 6 条")
  })

  it("缺少 CBN、CPNs、CEN 结构节点应返回错误", () => {
    const content = getChapterOutlineTemplate(1, "账号交接")
      .replace(/## 结构节点[\s\S]*?(?=\n\n## 章首钩子)/, "")
    const result = runChapterOutlineQualityCheck(content)

    expect(result.find((item) => item.category === "结构节点")?.status).toBe("error")
    expect(result.find((item) => item.category === "结构节点")?.details?.join("\n")).toContain("CBN")
    expect(result.find((item) => item.category === "结构节点")?.details?.join("\n")).toContain("CPNs")
    expect(result.find((item) => item.category === "结构节点")?.details?.join("\n")).toContain("CEN")
  })

  it("缺少时间锚点、章内时间跨度和与上章时间差应返回错误", () => {
    const content = getChapterOutlineTemplate(1, "账号交接")
      .replace("- 时间锚点：", "")
      .replace("- 章内时间跨度：", "")
      .replace("- 与上章时间差：", "")
    const result = runChapterOutlineQualityCheck(content)

    expect(result.find((item) => item.category === "时间承接")?.status).toBe("error")
    expect(result.find((item) => item.category === "时间承接")?.details?.join("\n")).toContain("时间锚点")
    expect(result.find((item) => item.category === "时间承接")?.details?.join("\n")).toContain("章内时间跨度")
    expect(result.find((item) => item.category === "时间承接")?.details?.join("\n")).toContain("与上章时间差")
  })

  it("缺少必须覆盖节点和本章禁区应返回错误", () => {
    const content = getChapterOutlineTemplate(1, "账号交接")
      .replace(/## 执行约束[\s\S]*?(?=\n\n## 人物状态)/, "")
    const result = runChapterOutlineQualityCheck(content)

    expect(result.find((item) => item.category === "执行约束")?.status).toBe("error")
    expect(result.find((item) => item.category === "执行约束")?.details?.join("\n")).toContain("必须覆盖节点")
    expect(result.find((item) => item.category === "执行约束")?.details?.join("\n")).toContain("本章禁区")
  })

  it("能识别章纲和当前状态", () => {
    const content = getChapterOutlineTemplate(12, "反转")

    expect(isLikelyChapterOutline(content, "章纲-第012章.md")).toBe(true)
    expect(extractChapterOutlineStatus(content)).toBe("草稿")
    expect(extractChapterOutlineStatus(content.replace("当前状态：草稿", "当前状态：已确认"))).toBe("已确认")
  })

})

describe("卷纲质量检查", () => {
  it("空卷同时报告必填项、结构和情绪弧线缺失，跳过没有数据的章节检查", () => {
    const findings = runVolumeOutlineQualityCheck("# 第一卷")
    expect(findings).toEqual([
      expect.objectContaining({ category: "卷纲必填项", status: "error" }),
      expect.objectContaining({ category: "八节点结构", status: "warn" }),
      expect.objectContaining({ category: "情绪弧线", status: "warn", details: ["缺少情绪弧线描述，无法检查情绪起伏"] }),
      expect.objectContaining({ category: "章节定位分布", status: "warn", message: expect.stringContaining("未解析到") }),
      expect.objectContaining({ category: expect.stringContaining("伏笔") }),
    ])
  })

  it("对缺乏高潮的单一定位分布给出节奏警告和具体章号", () => {
    const table = [
      "| 章 | 定位 | 压力级 | 情绪强度 | 说明 |",
      "|---|---|---|---|---|",
      "| 1 | 发展 | 2 | 3 | 建立矛盾 |",
      "| 2 | 发展 | 2 | 3 | 提及角色 |",
      "| 3 | 发展 | 2 | 3 | 接续事件 |",
    ].join("\n")
    const findings = runVolumeOutlineQualityCheck(table)
    expect(findings.find(({ category }) => category === "章节定位分布")).toMatchObject({ status: "warn" })
    expect(findings.find(({ category }) => category === "爽点节律")).toMatchObject({
      status: "warn",
      details: expect.arrayContaining([
        expect.stringContaining("第1章为development类型且情绪强度仅3"),
        expect.stringContaining("第1-3章区间内无高潮"),
      ]),
    })
  })

  it("补齐伏笔、反转、开篇钩子和卷尾收束后通过必填项和结构检查", () => {
    const outline = [
      getVolumeOutlineTemplate(1, "渡口", "第1–9章"),
      "## 伏笔布局",
      "商队在第一章发现缺损的印章，第八章查明缺口的来历。",
      "## 关键反转",
      "看似熟悉渡口的艄公其实是商队的雇主。",
      "开篇钩子：印章与城门守卫的徽记相同。",
      "结尾收束：商队找回货物，留下下一卷的账册伏笔。",
    ].join("\n\n")
    const sections = runVolumeOutlineQualityCheck(outline)
    expect(sections).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "卷纲必填项", status: "pass" }),
      expect.objectContaining({ category: "八节点结构", status: "pass" }),
    ]))
  })
})
