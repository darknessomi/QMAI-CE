import { expect, it, vi } from "vitest"
import { searchChapterEvidence } from "./chapter-evidence"
import { createSearchChaptersTool } from "@/lib/agent/tools/search-chapters"
import { listDirectory } from "@/commands/fs"
vi.mock("@/commands/fs", () => ({
  listDirectory: vi.fn(async () => [
    { name: "卷一", path: "/book/卷一", is_dir: true, children:
      Array.from({ length: 4 }, (_, i) => ({ name: `章节${i+1}.md`, path: String(i+1), is_dir: false })) },
  ]),
  readFile: async () => "",
}))
const read = async (p: string) => `---\ntype: chapter\nchapter_number: ${p}\nchapter_status: ${p === "1" ? "draft" : "final"}\nai_exclude: ${p === "3"}\ntitle: 原文未用的词\n---\n第一句。林青  拆开了信。最后一句。`
it("限定定稿章号、排除禁读资料与元数据，引用原句空白", async () => {
  const result = await searchChapterEvidence("/book", "拆开", { read, to: 3 })
  expect(result.hits.map(hit => [hit.number, hit.quote])).toEqual([[2, "林青  拆开了信。"]])
  expect(result.coverage).toContain("已核对 1 份")
  expect((await searchChapterEvidence("/book", "原文未用", { read })).hits).toEqual([])
  expect(await createSearchChaptersTool("/book", read).execute({ keyword: "拆开", toChapter: 2 })).toContain("章 · 2")
  await expect(searchChapterEvidence("/book", "信", { from: 8, to: 2 })).rejects.toThrow("结束章号")
})

it("核对原文跳过章标题和小标题，正文没有原词时不把标题当证据", async () => {
  const source = async (p: string) => (await read(p)).split("第一句")[0] +
    "# 第" + p + "章-林青的去向\n## 林青\n" + (p === "2" ? "林青  已经离开。" : "她走了。")
  const result = await searchChapterEvidence("/book", "林青", { read: source })
  expect(result.hits.map(hit => [hit.number, hit.quote])).toEqual([[2, "林青  已经离开。"]])
  const clue = await createSearchChaptersTool("/book", source, true).execute({ keyword: "林青", fromChapter: 4 })
  expect(clue).toContain("0 章含原词")
  expect(clue).toContain("仅标题或文件名命中")
  expect(clue).not.toContain("原文：")
})

it("自主查证在同次搜索补读不同位置的前后文，附文件行号且保留原文", async () => {
  const source = vi.fn(async (p: string) => (await read(p)).split("第一句")[0] +
    "# 第" + p + "章-林青的去向\n林青走进车间。\n" + "等了很久。".repeat(400) +
    "\n“林青主任，送单员找您。”\n厂长和总工程师另有其人。")
  const tool = createSearchChaptersTool("/book", source, true)
  const result = await tool.execute({ keyword: "林青", evidenceOnly: true, toChapter: 3 })
  expect(result).toContain("林青走进车间")
  expect(result).toContain("第11行")
  expect(result).toContain("林青主任")
  expect(result).toContain("厂长和总工程师另有其人")
  expect(result).not.toContain("# 第")
  expect(result).not.toContain("第1章 ·")
  expect(result).not.toContain("第3章 ·")
  expect(source).toHaveBeenCalledTimes(4)
})

it("自主查证保留最早和最近的定稿，常见角色也能查到最近变动", async () => {
  vi.mocked(listDirectory).mockResolvedValueOnce(Array.from({ length: 32 }, (_, i) => ({
    name: `第${i + 1}章.md`, path: String(i + 1), is_dir: false,
  })))
  const source = async (p: string) => (await read(p)) + "等候。".repeat(200) + `林青接任第${p}任馆长。`
  const result = await createSearchChaptersTool("/book", source, true).execute({ keyword: "林青", evidenceOnly: true, toChapter: 31 })
  expect(result).toContain("显示最早和最近")
  expect(result).toContain("林青接任第2任馆长")
  expect(result).toContain("林青接任第31任馆长")
  expect(result).not.toContain("第32任")
  expect(result.length).toBeLessThan(10000)
})
