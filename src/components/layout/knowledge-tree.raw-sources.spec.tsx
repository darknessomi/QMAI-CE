// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDeAiTaskStore } from "@/stores/de-ai-task-store"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { useWikiStore } from "@/stores/wiki-store"
import { RawSourcesSection } from "./knowledge-tree"

const project = { id: "qmai-activity", name: "渡口记", path: "/fixtures/river" }
let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project })
  useImportProgressStore.setState(useImportProgressStore.getInitialState())
  useDeAiTaskStore.setState(useDeAiTaskStore.getInitialState())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it("后台活动按项目显示提取进度、去 AI 味结果，并支持停止提取", async () => {
  const progress = useImportProgressStore.getState()
  const abort = new AbortController()
  const task = progress.startTask({
    projectPath: project.path, kind: "chapter", total: 2,
    activeTitles: ["第一章"], concurrency: 2, abortController: abort,
  })
  progress.updateTask(task, { completed: 1, currentTitle: "第一章" })
  const success = progress.startTask({ projectPath: project.path, kind: "chapter", total: 1 })
  progress.finishTask(success, "done")
  const error = progress.startTask({ projectPath: project.path, kind: "chapter", total: 1 })
  progress.finishTask(error, "error")
  progress.startTask({ projectPath: "/fixtures/other", kind: "chapter", total: 1, currentTitle: "异书章节" })

  const jobs = useDeAiTaskStore.getState()
  const job = (title: string, path = project.path) => jobs.startTask({
    projectPath: path, chapterPath: `${path}/${title}.md`, chapterTitle: title,
    skillId: null, skillName: "对白精简", skillContent: "保留原意", modelName: "测试模型", sourceContent: "渡口开船。",
  })
  job("处理中章节")
  jobs.finishTask(job("待确认章"), "渡船已经出发。")
  jobs.failTask(job("失败章"), "模型没有输出")
  jobs.confirmTask(job("已确认章"))
  job("异书去AI味", "/fixtures/other")
  const cancel = vi.fn()
  await act(async () => root.render(<RawSourcesSection uiTestActivityView onCancelExtraction={cancel} />))

  expect(host.textContent).toContain("2 个任务运行中")
  expect(host.textContent).toContain("50%")
  expect(host.textContent).toContain("章节提取完成")
  expect(host.textContent).toContain("章节提取失败")
  expect(host.textContent).toContain("去AI味：处理中章节")
  expect(host.textContent).toContain("Skill：对白精简 · 模型：测试模型")
  expect(host.textContent).toContain("去AI味：待确认章 · 待确认")
  expect(host.textContent).toContain("去AI味：失败章 · 失败：模型没有输出")
  expect(host.textContent).not.toMatch(/异书|已确认章/)
  const stop = [...host.querySelectorAll("button")].find(button => button.textContent === "停止")!
  await act(async () => stop.click())
  expect(cancel).toHaveBeenCalledOnce()
  expect(abort.signal.aborted).toBe(true)
  expect(useImportProgressStore.getState().tasks.find(item => item.id === task)?.status).toBe("cancelled")
  expect(host.textContent).toContain("章节提取已取消")
  expect(host.textContent).toContain("1 个任务运行中")
})

it("无本项目任务时活动弹窗隐藏列表，展开侧栏时可查看空状态", async () => {
  await act(async () => root.render(<RawSourcesSection key="activity" uiTestActivityView />))
  expect(host.firstChild).toBeNull()
  await act(async () => root.render(<RawSourcesSection key="sidebar" />))
  expect(host.textContent).not.toContain("暂无提取任务")
  await act(async () => host.querySelector("button")!.click())
  expect(host.textContent).toContain("暂无提取任务")
})
