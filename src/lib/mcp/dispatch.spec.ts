import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createTempProject, fileExists, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { useWikiStore } from "@/stores/wiki-store"
import { dispatchMcpTool, handleMcpToolCall } from "./dispatch"
import { registerOpenDocument } from "./open-document"
import { writingRunRegistry } from "./stop-writing"
import { runWritingConversation } from "./writing-conversation"
import { writingProgressStore } from "./writing-progress"

vi.mock("@/commands/fs", () => realFs)
vi.mock("./writing-conversation", () => ({ runWritingConversation: vi.fn() }))

let project: Awaited<ReturnType<typeof createTempProject>>
const chapterText = (number: number, title: string) => `---\nchapter_number: ${number}\nchapter_status: draft\ntitle: "${title}"\n---\n\n# ${title}\n\n渡船停航。\n`

beforeEach(async () => {
  vi.mocked(runWritingConversation).mockReset()
  project = await createTempProject("mcp-dispatch")
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "harbor", name: "渡口", path: project.path } })
})

afterEach(async () => {
  registerOpenDocument(null)
  await project.cleanup()
})

it("以协议返回保存和排版结果，并在同目录中核对章号冲突再重命名", async () => {
  const path = `${project.path}/QM/chapters/第1章.md`
  const sibling = `${project.path}/QM/chapters/第2章.md`
  const content = chapterText(1, "第1章 渡口")
  const save = await handleMcpToolCall({
    name: "save_document", arguments: { path: ` ${path} `, content },
  })
  expect(save).toEqual({ content: [{ type: "text", text: expect.stringContaining("已保存") }] })
  expect(await readFileRaw(path)).toBe(content)
  await writeFileRaw(sibling, chapterText(2, "第2章 商队"))

  await expect(dispatchMcpTool("format_chapter", { projectPath: ` ${project.path} `, path })).resolves.toBe("章节已排版")
  const formatted = await readFileRaw(path)
  expect(formatted).toContain("　　渡船停航。")
  await expect(dispatchMcpTool("update_document_title", { path, title: "第2章 标题冲突" })).rejects.toThrow("章节号与已有章节冲突")
  expect(await readFileRaw(path)).toBe(formatted)

  const renamed = await dispatchMcpTool("update_document_title", { path, title: " 第1章 停航 " })
  expect(renamed).toContain("停航")
  const destination = renamed.split("\n路径：")[1]
  expect(destination).toContain(`${project.path}/QM/chapters/`)
  expect(await fileExists(path)).toBe(false)
  expect(await readFileRaw(destination)).toContain("　　渡船停航。")
  expect(await readFileRaw(sibling)).toBe(chapterText(2, "第2章 商队"))
})

it("保存入口保留未保存正文的护栏，只有布尔确认允许覆盖", async () => {
  const path = `${project.path}/QM/chapters/第1章.md`
  const original = chapterText(1, "原稿")
  const next = chapterText(1, "新版")
  await writeFileRaw(path, original)
  const updateEditor = vi.fn()
  registerOpenDocument({ path, isDirty: () => true, applyMarkdown: updateEditor })
  await expect(dispatchMcpTool("save_document", { path, content: next, overwrite: "true" })).rejects.toThrow("未保存的修改")
  expect(await readFileRaw(path)).toBe(original)
  expect(updateEditor).not.toHaveBeenCalled()

  await dispatchMcpTool("save_document", { path, content: next, overwrite: true })
  expect(await readFileRaw(path)).toBe(next)
  expect(updateEditor).toHaveBeenCalledExactlyOnceWith(next)
})

it("写作指令清理传输参数，并通过进度和停止入口定位项目任务", async () => {
  vi.mocked(runWritingConversation).mockResolvedValueOnce("fixture-run-handle")
  await expect(dispatchMcpTool("writing_conversation", {
    message: "  续写第一章  ", conversationId: "  ", workflowMode: "plan", model: "fixture/model", reasoningDepth: "deep", background: true,
  })).resolves.toBe("fixture-run-handle")
  expect(runWritingConversation).toHaveBeenCalledExactlyOnceWith({
    projectPath: project.path, message: "续写第一章", conversationId: undefined,
    workflowMode: "plan", model: "fixture/model", reasoningDepth: "deep", background: true,
  })

  const runId = crypto.randomUUID()
  const pending = await writingProgressStore.start({ projectPath: project.path, conversationId: "fixture-conversation", runId })
  const response = JSON.parse(await dispatchMcpTool("get_writing_progress", { runId: ` ${runId} `, waitMs: 0 }))
  expect(response).toMatchObject({ runId, conversationId: "fixture-conversation", status: "running" })
  const running = new AbortController()
  writingRunRegistry.register(project.path, running)
  try {
    await expect(dispatchMcpTool("stop_writing", {})).resolves.toBe("已停止生成。")
    expect(running.signal.aborted).toBe(true)
    await expect(dispatchMcpTool("stop_writing", {})).resolves.toContain("没有正在进行")
  } finally {
    writingRunRegistry.remove(project.path, running)
    await pending.finish("cancelled")
  }
})

it("缺少任务号、文件、标题或工具名时在写入前报告明确错误", async () => {
  const path = `${project.path}/QM/chapters/第1章.md`
  await expect(dispatchMcpTool("get_writing_progress", {})).rejects.toThrow("请提供写作任务 runId")
  await expect(handleMcpToolCall({ name: "save_document", arguments: "invalid" })).rejects.toThrow("请提供文件 path")
  await expect(dispatchMcpTool("update_document_title", { path, title: "  " })).rejects.toThrow("标题不能为空")
  await expect(dispatchMcpTool("fixture_unknown", { path })).rejects.toThrow("未知的 MCP 工具")
  expect(await fileExists(path)).toBe(false)
  useWikiStore.setState({ project: null })
  await expect(dispatchMcpTool("get_current", {})).resolves.toBe("当前没有打开的书")
  await expect(dispatchMcpTool("save_document", { path })).rejects.toThrow("没有打开的项目")
})
