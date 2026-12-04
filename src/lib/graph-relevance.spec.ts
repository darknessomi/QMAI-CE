import { beforeEach, expect, test, vi } from "vitest"
import type { FileNode } from "@/types/wiki"

vi.mock("@/commands/fs", () => ({
  listDirectory: vi.fn(),
  readMarkdownBatch: vi.fn(),
}))

import { listDirectory, readMarkdownBatch } from "@/commands/fs"
import { buildRetrievalGraph, clearGraphCache, getRelatedNodes } from "./graph-relevance"

const mockedListDirectory = vi.mocked(listDirectory)
const mockedReadBatch = vi.mocked(readMarkdownBatch)

function wikiTree(projectPath: string): FileNode[] {
  return [
    {
      name: "entities",
      path: `${projectPath}/wiki/entities`,
      is_dir: true,
      children: [
        { name: "A.md", path: `${projectPath}/wiki/entities/A.md`, is_dir: false },
        { name: "B.md", path: `${projectPath}/wiki/entities/B.md`, is_dir: false },
      ],
    },
  ]
}

beforeEach(() => {
  clearGraphCache()
  vi.clearAllMocks()
})

test("shares in-flight graph builds for the same project and data version", async () => {
  mockedListDirectory.mockResolvedValue(wikiTree("/Project"))
  mockedReadBatch.mockImplementation(async paths => paths.map(path => {
    if (path.endsWith("A.md")) {
      return "---\ntype: entity\ntitle: Alpha\n---\n\n# Alpha\n[[B]]"
    }
    return "---\ntype: entity\ntitle: Beta\n---\n\n# Beta\n"
  }))

  const [first, second] = await Promise.all([
    buildRetrievalGraph("/Project", 12),
    buildRetrievalGraph("/Project", 12),
  ])

  expect(first).toBe(second)
  expect(mockedListDirectory).toHaveBeenCalledTimes(1)
  expect(mockedReadBatch).toHaveBeenCalledTimes(1)
})

test("does not reuse graph cache across projects with the same data version", async () => {
  mockedListDirectory.mockImplementation(async (wikiRoot) => {
    const projectPath = String(wikiRoot).replace(/\/wiki$/, "")
    return wikiTree(projectPath)
  })
  mockedReadBatch.mockImplementation(async paths => paths.map(path => {
    if (String(path).startsWith("/ProjectA/")) {
      return "---\ntype: entity\ntitle: Project A Node\n---\n\n# Project A Node\n"
    }
    return "---\ntype: entity\ntitle: Project B Node\n---\n\n# Project B Node\n"
  }))

  const first = await buildRetrievalGraph("/ProjectA", 12)
  const second = await buildRetrievalGraph("/ProjectB", 12)

  expect([...first.nodes.values()][0]?.title).toBe("Project A Node")
  expect([...second.nodes.values()][0]?.title).toBe("Project B Node")
  expect(mockedListDirectory).toHaveBeenCalledTimes(2)
})

test("别名冲突保留目录中第一个候选，精确匹配及直接关系排序仍独立", async () => {
  const ids = ["Crown Gate", "Crown-Gate", "远航", "独立页"]
  mockedListDirectory.mockResolvedValue(ids.map((id) => ({
    name: `${id}.md`, path: `/Project/wiki/entities/${id}.md`, is_dir: false,
  })))
  mockedReadBatch.mockImplementation(async paths => paths.map(path => {
    const text = path.endsWith("/远航.md")
      ? "- [[CROWN  GATE|城门]] — 合作\n- [[Crown-Gate]] — 位于"
      : ""
    return `---\ntype: entity\n---\n${text}`
  }))

  const graph = await buildRetrievalGraph("/Project")
  const source = graph.nodes.get("远航")!
  expect([...source.outLinks]).toEqual(["Crown Gate", "Crown-Gate"])
  expect(source.relationEdges).toEqual([
    { target: "Crown Gate", relation: "ALLY_OF" },
    { target: "Crown-Gate", relation: "LOCATED_AT" },
  ])
  expect(graph.nodes.get("Crown Gate")!.inLinks.has("远航")).toBe(true)
  expect(graph.nodes.get("Crown-Gate")!.inLinks.has("远航")).toBe(true)
  expect(getRelatedNodes("远航", graph).map(({ node }) => node.id)).toEqual([
    "Crown Gate", "Crown-Gate", "独立页",
  ])
})

test("有据关系回到该章可读正文，原文变更后旧关系失效", async () => {
  const chapter = "/Project/wiki/chapters/协定.md"
  const memory = "/Project/wiki/memory/chapter-snapshots.md"
  mockedListDirectory.mockResolvedValue([chapter, memory].map(path => ({ name: path.split("/").pop()!, path, is_dir: false })))
  const document = "## 第6章\n\n### 有据关系\n- 甲 → 合作 → 乙\n  > 甲与乙一同签字。\n\n### 结尾钩子\n无"
  let body = "甲与乙一同签字。"
  mockedReadBatch.mockImplementation(async paths => paths.map(path => path === memory ? document :
    `---\ntype: chapter\nchapter_number: 6\nchapter_status: final\n---\n${body}`))
  const graph = await buildRetrievalGraph("/Project")
  const actor = [...graph.nodes.values()].find(n => n.title === "甲")!
  const [related] = getRelatedNodes(actor.id, graph)
  expect(related.node).toMatchObject({ title: "乙", path: chapter, evidence: expect.stringContaining(body) })
  body = "协议仍在草拟中。"
  clearGraphCache()
  expect([...(await buildRetrievalGraph("/Project")).nodes.values()].some(n => n.title === "甲")).toBe(false)
})
