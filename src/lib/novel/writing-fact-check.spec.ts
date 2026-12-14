import { describe, expect, it } from "vitest"
import { createWritingFactCheck } from "./writing-fact-check"

const outline = ["章纲/第5章-交割.md", "# 第5章 交割\n北港合同第二批货物在码头被扣。"] as const
const material = ["材料/转运记录.md", "# 记录\n第5章：北港合同第三批货物被扣，接第2、4章，后续见第7章。"] as const

describe("自主写作本轮资料对照", () => {
  it.each([true, false])("先读章纲 %s 时也能并列两份原句和行号", first => {
    const check = createWritingFactCheck(5)
    const [a, b] = first ? [outline, material] : [material, outline]
    expect(check.read(a[0], a[1])).toBe("")
    const note = check.read(b[0], b[1])
    expect(note).toContain("「第二批」与「第三批」")
    expect(note).toContain("章纲/第5章-交割.md 第2行")
    expect(note).toContain("材料/转运记录.md 第2行")
    expect(note).toContain("再查前文原句")
    expect(note).toContain("引用的前文：第2章、第4章。")
  })

  it("上下文章纲与长台账中指向本章的条目核对，不跨轮复用", () => {
    const check = createWritingFactCheck(5)
    check.context("北港交割安排在4月2日。")
    const ledger = "无关内容\n".repeat(4000) + "| 04-01／5 | 北港交割4月1日 |\n" + "无关内容\n".repeat(4000)
    expect(check.read("材料/台账.md", ledger)).toContain("「4月2日」与「4月1日」")
    expect(createWritingFactCheck(5).read("材料/台账.md", ledger)).toBe("")
  })

  it("相同数值、无关对象或其他章的材料不制造冲突，邻章章纲也不会替换目标", () => {
    const check = createWritingFactCheck(5)
    check.read(...outline)
    expect(check.read("章纲/第6章.md", "第5章北港合同第三批货物被扣。")).toBe("")
    expect(check.read("材料/转运记录.md", "第5章北港合同第2批货物被扣。")).toBe("")
    expect(check.read("材料/转运记录.md", "第50章北港合同第三批货物被扣。")).toBe("")
    expect(check.read("材料/转运记录.md", "第5章南山第三批茶叶交付。")).toBe("")
    expect(check.read(...material)).toContain("「第二批」与「第三批」")
  })

  it("同一段提到多章时，不将不同事件或距离很远的相同词当作日期依据", () => {
    const check = createWritingFactCheck(5)
    check.context("2月25日在江城对稿。条约正式生效还要等。去年北港合同的期限是11月9日。")
    expect(check.read("材料/会议记录.md", "条约正式生效前，3月1日在江城签署协定（第6章），接续第5章谈判。")).toBe("")
    check.context("3月1日签约、约定4月1日正式生效。")
    expect(check.read("材料/协议.md", "第5章：1994年3月1日在江城签署协议，1994年4月1日正式生效。")).toBe("")
  })

  it("按事件比对，能发现月日相同但年份不同，也能排除没有注明年份的同日记录", () => {
    const check = createWritingFactCheck(5)
    check.context("北港结算日为1992年11月9日。")
    expect(check.read("材料/记录.md", "第5章北港结算日为11月09日。")).toBe("")
    expect(check.read("材料/记录.md", "第5章北港结算日为1993年11月9日。")).toContain("「1992年11月9日」与「1993年11月9日」")
  })
})
