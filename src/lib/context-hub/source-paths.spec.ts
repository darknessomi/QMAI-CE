import { describe, expect, it } from "vitest"
import {
  classifyContextSourcePath,
  getDataSourceKinds,
  normalizeContextPath,
  sortContextSourcePaths,
} from "./source-paths"

const projectPath = "E:/Novel"

describe("context source paths", () => {
  it.each([
    ["E:/Novel/wiki/chapters/chapter-001.md", "chapter"],
    ["E:/Novel/wiki/outlines/main.md", "outline"],
    ["E:/Novel/wiki/memory/伏笔.md", "memory"],
    ["E:/Novel/wiki/entities/林默.md", "ignored"],
    ["E:/Novel/QM/concepts/旧概念.md", "ignored"],
    ["E:/Novel/wiki/settings/world.md", "setting"],
    ["E:/Novel/.qmai/novel/snapshots/001.snapshot.json", "snapshot"],
    ["E:/Novel/.qmai/novel/community-summaries/5.json", "other"],
    ["E:/Novel/.qmai/persona-skills/index.json", "entity"],
    ["E:/Novel/.qmai/novel/cognition-state.json", "entity"],
    ["E:/Novel/.qmai/novel/character-states.json", "entity"],
    ["E:/Novel/.qmai/novel/foreshadowing-tracker.json", "memory"],
    ["E:/Novel/wiki/memory/character-states.md", "memory"],
    ["E:/Novel/QM/memory/writing-progress.md", "memory"],
    ["E:/Novel/wiki/memory/foreshadowing-tracker.md", "memory"],
    ["E:/Novel/.qmai/novel/revision-feedback.json", "snapshot"],
    ["E:/Novel/.qmai/novel/timeline.json", "memory"],
    ["E:/Novel/.qmai/writing-style.json", "setting"],
    ["E:/Novel/.qmai/book-analysis-context.json", "other"],
    ["E:/Novel/.qmai/simulations/latest.json", "other"],
    ["E:/Novel/.qmai/retrieval/index.md", "retrieval"],
    ["E:/Novel/.qmai/context-cache/v1/manifest.json", "ignored"],
  ] as const)("classifies %s as %s", (path, expected) => {
    expect(classifyContextSourcePath(projectPath, path)).toBe(expected)
  })

  it("normalizes separators before deterministic sorting", () => {
    expect(sortContextSourcePaths([
      "E:\\Novel\\wiki\\outlines\\z.md",
      "E:/Novel/wiki/outlines/a.md",
    ])).toEqual([
      "E:/Novel/wiki/outlines/a.md",
      "E:/Novel/wiki/outlines/z.md",
    ])
  })

  it("keeps network share paths usable when indexing chapter files", () => {
    const root = String.raw`\\server\share\小说`
    const chapter = normalizeContextPath(`${root}\\QM\\chapters\\001.md`)
    expect(chapter).toBe("//server/share/小说/QM/chapters/001.md")
    expect(classifyContextSourcePath(root, chapter)).toBe("chapter")
  })

  it("maps data sources to only their relevant source kinds", () => {
    expect(getDataSourceKinds("outline")).toEqual(["outline"])
    expect(getDataSourceKinds("relatedSettings")).toEqual(["entity", "setting", "reference"])
    expect(getDataSourceKinds("recentChapterContents")).toEqual(["chapter"])
    expect(getDataSourceKinds("retrieval")).toEqual(["retrieval"])
    expect(getDataSourceKinds("searchResults")).toContain("snapshot")
    expect(getDataSourceKinds("graphSearchResults")).toContain("snapshot")
  })
})
