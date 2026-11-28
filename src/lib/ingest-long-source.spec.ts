import { readdir } from "node:fs/promises"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useActivityStore } from "@/stores/activity-store"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { autoIngest } from "./ingest"
import { streamChat } from "./llm-client"

vi.mock("@/commands/fs", () => realFs)
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))

const stream = vi.mocked(streamChat)
const config: LlmConfig = {
  provider: "openai", apiKey: "fixture-key", model: "fixture-model", ollamaUrl: "", customEndpoint: "", maxContextSize: 16_000,
}
const document = Array.from({ length: 6 }, (_, index) =>
  `## 渡口第${index + 1}节\n\n${"潮汐记录用于制定渡船计划。".repeat(750)}`,
).join("\n\n")

let project: Awaited<ReturnType<typeof createTempProject>>
let source: string
let progressDir: string

beforeEach(async () => {
  stream.mockReset()
  project = await createTempProject("long-ingest")
  source = `${project.path}/raw/sources/harbor.md`
  progressDir = `${project.path}/.qmai/ingest-progress`
  await writeFileRaw(source, document)
  await writeFileRaw(`${project.path}/purpose.md`, "核对渡口变化")
  await writeFileRaw(`${project.path}/schema.md`, "保留独立资料页")
  await writeFileRaw(`${project.path}/wiki/index.md`, "# 渡口知识库")
  useActivityStore.setState({ items: [] })
  useWikiStore.setState(useWikiStore.getInitialState())
})

afterEach(async () => project.cleanup())

it.each([false, true])("长资料分段失败后可重试（检查点损坏：%s）", async (damagedCheckpoint) => {
  stream.mockImplementationOnce(async (_config, messages, callbacks) => {
    expect(messages[0].content).toContain("核对渡口变化")
    expect(messages[0].content).toContain("保留独立资料页")
    expect(messages[0].content).toContain("# 渡口知识库")
    expect(messages[1].content).toContain("Folder context: 渡口旧档")
    expect(messages[1].content).toContain("Chunk: 1/")
    callbacks.onToken("## Chunk Analysis\n首段记录渡船停航\n\n## Updated Global Digest\n首段摘要")
    callbacks.onDone()
  }).mockImplementationOnce(async (_config, messages, callbacks) => {
    expect(messages[1].content).toContain("Chunk: 2/")
    expect(messages[1].content).toContain("首段摘要")
    callbacks.onError(new Error("模型暂时中断"))
  })

  await expect(autoIngest(project.path, source, config, undefined, "渡口旧档")).rejects.toThrow("Chunk analysis stream failed")
  const [file] = await readdir(progressDir)
  const checkpointPath = `${progressDir}/${file}`
  const checkpoint = JSON.parse(await readFileRaw(checkpointPath))
  expect(checkpoint).toMatchObject({ sourceIdentity: "harbor.md", completedThrough: 1, globalDigest: "首段摘要" })
  expect(checkpoint.analyses).toEqual([expect.stringContaining("首段记录渡船停航")])
  expect(await realFs.fileExists(`${project.path}/wiki/sources/harbor.md`)).toBe(false)
  expect(useActivityStore.getState().items[0]).toMatchObject({ status: "error" })

  if (damagedCheckpoint) await writeFileRaw(checkpointPath, JSON.stringify({ ...checkpoint, analyses: [] }))
  stream.mockClear()
  const requestedChunks: number[] = []
  stream.mockImplementation(async (_config, messages, callbacks) => {
    const prompt = messages[1].content
    if (typeof prompt !== "string") throw new Error("摄取的分段请求应为纯文本")
    const chunk = /^Chunk: (\d+)\/\d+/m.exec(prompt)
    if (chunk) {
      const index = Number(chunk[1])
      requestedChunks.push(index)
      callbacks.onToken(`第${index}段证据`)
    } else if (prompt.includes("Source document to process:")) {
      expect(prompt).toContain("Consolidated Long-Document Analysis")
      expect(prompt).toContain(damagedCheckpoint ? "第1段证据" : "首段记录渡船停航")
      expect(prompt).toContain(`第${checkpoint.chunkTotal}段证据`)
      callbacks.onToken("---FILE: wiki/sources/harbor.md---\n# 渡口资料\n渡船已停航。\n---END FILE---")
    }
    callbacks.onDone()
  })

  const paths = await autoIngest(project.path, source, config, undefined, "渡口旧档")
  expect(paths).toEqual(["wiki/sources/harbor.md"])
  const firstRequested = damagedCheckpoint ? 1 : 2
  expect(requestedChunks).toEqual(Array.from({ length: checkpoint.chunkTotal - firstRequested + 1 }, (_, index) => index + firstRequested))
  expect(await readFileRaw(`${project.path}/${paths[0]}`)).toContain("渡船已停航")
  expect(await readdir(progressDir)).toEqual([])
  expect(useActivityStore.getState().items[0]).toMatchObject({ status: "done", filesWritten: paths })

  stream.mockClear()
  await expect(autoIngest(project.path, source, config)).resolves.toEqual(paths)
  expect(stream).not.toHaveBeenCalled()
})
