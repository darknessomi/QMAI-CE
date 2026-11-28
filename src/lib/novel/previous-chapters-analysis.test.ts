import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { streamChat } from "@/lib/llm-client"
import { searchWiki } from "@/lib/search"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import { analyzePreviousChapters, readPreviousChapterBodies } from "./previous-chapters-analysis"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)
vi.mock("@/lib/llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("@/lib/search", () => ({ searchWiki: vi.fn() }))

const model = vi.mocked(streamChat)
const search = vi.mocked(searchWiki)
let project: Awaited<ReturnType<typeof createTempProject>>

beforeEach(async () => {
  project = await createTempProject("previous-chapters")
  search.mockReset()
  model.mockReset()
})

afterEach(async () => {
  await project.cleanup()
})

async function writeChapter(number: number, title: string, body: string) {
  const path = `${project.path}/wiki/chapters/第${number}章.md`
  await writeFileRaw(path, `---\ntype: chapter\nchapter_number: ${number}\nchapter_status: final\ntitle: "${title}"\n---\n\n${body}`)
  return { path, title, snippet: "", score: 1 }
}

it("按章号读取前情，剥去元数据并跳过搜索失败和章号不符的文档", async () => {
  const first = await writeChapter(1, "港口---东岸", "守卫抵达东岸。\n\n---\n\n渡船尚未离岸。")
  const fourth = await writeChapter(4, "末班船", "末班船离开西岸。")
  const other = await writeChapter(8, "更远的一章", "后续正文。")
  search.mockResolvedValueOnce([first])
    .mockRejectedValueOnce(new Error("测试检索失败"))
    .mockResolvedValueOnce([other])
    .mockResolvedValueOnce([fourth])
  const bodies = await readPreviousChapterBodies(project.path, 5, 4)
  expect(bodies).toEqual([
    { number: 1, content: "守卫抵达东岸。\n\n---\n\n渡船尚未离岸。" },
    { number: 4, content: "末班船离开西岸。" },
  ])
  expect(search.mock.calls.map(([, query]) => query)).toEqual([
    "chapter_number:1", "chapter_number:2", "chapter_number:3", "chapter_number:4",
  ])
})

it("分析模型收到长章首尾和短章全文，并使用单独的输出预算", async () => {
  const long = await writeChapter(2, "起航", `起航地点。\n${"往海岸行驶。".repeat(30_000)}\n归来时间。`)
  const short = await writeChapter(3, "返回", "全部乘客已经返回。")
  search.mockResolvedValueOnce([long]).mockResolvedValueOnce([short])
  model.mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken("  乘客返回")
    callbacks.onToken("后核对名单。 ")
    callbacks.onDone()
  })
  const config = { ...useWikiStore.getInitialState().llmConfig, maxContextSize: 200_000, maxOutputTokens: 1024 }
  const signal = new AbortController().signal
  await expect(analyzePreviousChapters(project.path, 4, config, 2, signal)).resolves.toBe("乘客返回后核对名单。")
  const [receivedConfig, messages, , receivedSignal, overrides] = model.mock.calls[0]
  expect(receivedConfig).toBe(config)
  expect(receivedSignal).toBe(signal)
  expect(overrides?.max_tokens).toBeGreaterThan(0)
  expect(overrides?.max_tokens).toBeLessThanOrEqual(1024)
  const prompt = messages[0].content
  expect(prompt).toContain("第4章的写作")
  expect(prompt).toContain("起航地点。")
  expect(prompt).toContain("[中间内容已省略，保留首尾]")
  expect(prompt).toContain("归来时间。")
  expect(prompt).toContain("全部乘客已经返回。")
  expect(prompt.length).toBeLessThan(100_000)
})

it("无前情不调用模型，且推理过程中取消会结束本次分析", async () => {
  const config = useWikiStore.getInitialState().llmConfig
  await expect(analyzePreviousChapters(project.path, 1, config)).resolves.toBe("")
  expect(search).not.toHaveBeenCalled()
  expect(model).not.toHaveBeenCalled()

  await expect(readPreviousChapterBodies(project.path, 2, 1, AbortSignal.abort())).rejects.toThrow("已停止生成")
  expect(search).not.toHaveBeenCalled()

  search.mockResolvedValueOnce([await writeChapter(1, "渡口", "旅客返回。")])
  const duringAnalysis = new AbortController()
  model.mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken("未完成的分析")
    duringAnalysis.abort()
  })
  await expect(analyzePreviousChapters(project.path, 2, config, 1, duringAnalysis.signal)).rejects.toThrow("已停止生成")
})
