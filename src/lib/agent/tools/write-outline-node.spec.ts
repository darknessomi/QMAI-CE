import { beforeEach, describe, expect, it, vi } from "vitest"
import { fileExists, readFile, writeFile } from "@/commands/fs"
import {
  buildOutlineNodeWriteContent,
  createWriteOutlineNodeTool,
  normalizeOutlineWriteTarget,
  validateOutlineWriteTarget,
} from "./write-outline-node"

vi.mock("@/commands/fs", () => ({ fileExists: vi.fn(), readFile: vi.fn(), writeFile: vi.fn() }))

describe("write-outline-node helpers", () => {
  it("保留已经带标题的完整 Markdown 内容", () => {
    const content = buildOutlineNodeWriteContent("第1章", "# 章纲（第001章）\n\n正文")

    expect(content).toBe("# 章纲（第001章）\n\n正文\n")
  })

  it("为节点内容补充二级标题", () => {
    const content = buildOutlineNodeWriteContent("第1章", "正文")

    expect(content).toBe("## 第1章\n\n正文\n")
  })

  it("将结构化 JSON 节点内容转换为可阅读 Markdown，避免把 JSON 原文写入大纲", () => {
    const content = buildOutlineNodeWriteContent(
      "白莲教圣公",
      JSON.stringify({
        角色名: "白莲教圣公",
        定位: "第二方势力首领",
        核心目标: ["夺取龙脉", "逼主角暴露底牌"],
        关系: {
          主角: "表面合作，暗中试探",
          反派: "互相利用",
        },
      }),
    )

    expect(content).toContain("## 白莲教圣公")
    expect(content).toContain("### 核心目标")
    expect(content).toContain("- 夺取龙脉")
    expect(content).toContain("### 关系")
    expect(content).toContain("- 主角：表面合作，暗中试探")
    expect(content.trim()).not.toMatch(/^\{/)
  })

  it("为缺少扩展名的大纲目标自动补全 .md", () => {
    expect(normalizeOutlineWriteTarget("第一卷-有钱了我也还是程序员")).toBe(
      "第一卷-有钱了我也还是程序员.md",
    )
    expect(normalizeOutlineWriteTarget("卷纲/第一卷完整卷纲")).toBe("卷纲/第一卷完整卷纲.md")
    expect(normalizeOutlineWriteTarget("第一卷完整卷纲.MD")).toBe("第一卷完整卷纲.md")
    expect(normalizeOutlineWriteTarget("第一卷完整卷纲.md")).toBe("第一卷完整卷纲.md")
    expect(normalizeOutlineWriteTarget("章纲.txt")).toBe("章纲.txt")
    expect(validateOutlineWriteTarget(normalizeOutlineWriteTarget("第一卷完整卷纲"))).toBeNull()
  })

  it("拒绝不安全的大纲写入目标", () => {
    expect(validateOutlineWriteTarget("../章纲.md")).toContain("上级目录")
    expect(validateOutlineWriteTarget("C:/Book/章纲.md")).toContain("绝对路径")
    expect(validateOutlineWriteTarget("章纲.txt")).toContain("Markdown")
    expect(validateOutlineWriteTarget("章纲/章纲-第001章.md")).toBeNull()
  })
})

describe("大纲节点写入工具", () => {
  const tool = createWriteOutlineNodeTool("/fixture/QM/outlines")
  const params = () => ({ outlineName: " 第一卷\\渡口 ", nodeTitle: "开场", nodeContent: "渡河队伍赶到码头。" })

  beforeEach(() => {
    vi.mocked(fileExists).mockReset().mockResolvedValue(false)
    vi.mocked(readFile).mockReset()
    vi.mocked(writeFile).mockReset()
  })

  it("预览和执行采用同一规范路径，只有执行才写入并读回验证", async () => {
    const data = params()
    const target = "/fixture/QM/outlines/第一卷/渡口.md"
    const text = "## 开场\n\n渡河队伍赶到码头。\n"
    const preview = await tool.generatePreview!(data)
    expect(preview).toContain("将写入大纲「第一卷/渡口.md」")
    expect(preview).toContain(text)
    expect(writeFile).not.toHaveBeenCalled()
    vi.mocked(readFile).mockResolvedValueOnce(text)
    await expect(tool.execute(data)).resolves.toContain("读回验证通过")
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(target, text)
    expect(readFile).toHaveBeenCalledExactlyOnceWith(target)
  })

  it.each([
    ["## 开场\n既有开场", "不会直接覆盖"],
    ["## 结尾\n既有结尾", "不会直接追加"],
  ])("保留已有大纲，预览说明具体冲突（%s）", async (previous, message) => {
    vi.mocked(fileExists).mockResolvedValue(true)
    vi.mocked(readFile).mockResolvedValue(previous)
    await expect(tool.generatePreview!(params())).resolves.toContain(message)
    await expect(tool.execute(params())).resolves.toContain("已存在")
    expect(writeFile).not.toHaveBeenCalled()
  })

  it("章纲预览显示校验问题，拒绝保存到非 Markdown 目标", async () => {
    const outline = { outlineName: "章纲-第1章", nodeTitle: "第1章", nodeContent: "# 章纲 第1章\n\n仅有标题，没有完整章纲结构。" }
    await expect(tool.generatePreview!(outline)).resolves.toContain("章纲质量检查")
    const invalid = { ...outline, outlineName: "记录.txt" }
    await expect(tool.generatePreview!(invalid)).rejects.toThrow("必须是 Markdown 文件")
    await expect(tool.execute(invalid)).resolves.toContain("错误")
    expect(writeFile).not.toHaveBeenCalled()
  })

  it("写入失败和读回内容不一致返回不同的结果", async () => {
    vi.mocked(writeFile).mockRejectedValueOnce(new Error("目录不可写"))
    await expect(tool.execute(params())).resolves.toContain("写入大纲失败 — 目录不可写")
    expect(readFile).not.toHaveBeenCalled()
    vi.mocked(readFile).mockResolvedValueOnce("读取到预期之外的内容")
    await expect(tool.execute(params())).resolves.toContain("读回验证失败")
  })

  it("列表与嵌套元数据转换为可阅读内容，坏 JSON 保留作者输入", () => {
    const input = [
      { 人物: "船长", 已抵达: true },
      { 场景: "渡口", 人数: 2, 备注: null },
      { 证据: [], 自定义: {} },
    ]
    const preview = buildOutlineNodeWriteContent("冲突", JSON.stringify(input))
    expect(preview).toContain("人物：船长")
    expect(preview).toContain("已抵达：true")
    expect(preview).toContain("人数\n\n2")
    expect(preview).toContain("（空）")
    expect(preview).toContain("（空列表）")
    expect(preview).toContain("（空对象）")
    expect(buildOutlineNodeWriteContent("冲突", "{作者自定义格式}")).toBe("## 冲突\n\n{作者自定义格式}\n")
  })
})
