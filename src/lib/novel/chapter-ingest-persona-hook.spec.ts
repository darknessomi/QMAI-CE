import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const read = (relativePath: string) =>
  readFileSync(new URL(relativePath, import.meta.url), "utf8").replace(/\r\n/g, "\n")

describe("章节摄取里的人物 Skill 挂钩", () => {
  const ingest = read("./chapter-ingest.ts")

  it("摄取签名不变（chapter-ingest.spec.ts 有源码字符串断言）", () => {
    expect(ingest).toContain("export async function ingestChapter(")
    expect(ingest).toContain("options: IngestChapterOptions = {},")
  })

  it("正文提取只同步已建档人物的事实", () => {
    expect(ingest).not.toContain("learnPersonaSkillsFromChapter")
    expect(ingest).toContain("await rebuildPersonaMemoryFacts(pp,")
    expect(ingest).toContain("if (!options?.fields)")
  })
})
