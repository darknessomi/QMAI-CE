import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useActivityStore } from "@/stores/activity-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { cancelAllTasks, cancelTask, getQueue, getQueueSummary, pauseQueue, restoreQueue, retryTask, type IngestTask } from "./ingest-queue"
import { streamChat } from "./llm-client"
import { upsertProjectInfo } from "./project-identity"

const { stored } = vi.hoisted(() => ({ stored: new Map<string, unknown>() }))

vi.mock("@/commands/fs", () => realFs)
vi.mock("./llm-client", () => ({ streamChat: vi.fn() }))
vi.mock("./web-store", () => ({
  getStore: async () => ({
    get: async (key: string) => stored.get(key),
    set: async (key: string, value: unknown) => { stored.set(key, value) },
  }),
}))

const model = vi.mocked(streamChat)
const sourcePath = "raw/sources/river.md"
let project: Awaited<ReturnType<typeof createTempProject>>

function task(id: string, fields: Partial<IngestTask> = {}): IngestTask {
  return {
    id, projectId: "book-a", sourcePath, folderContext: "地理资料", addedAt: 10,
    status: "pending", error: null, retryCount: 0, ...fields,
  }
}

function queuePath(root = project.path): string {
  return `${root}/.qmai/ingest-queue.json`
}

async function persistQueue(tasks: readonly Partial<IngestTask>[]): Promise<void> {
  await writeFileRaw(queuePath(), JSON.stringify(tasks))
}

async function readQueue(root = project.path): Promise<IngestTask[]> {
  return JSON.parse(await readFileRaw(queuePath(root))) as IngestTask[]
}

function configureModel() {
  useWikiStore.setState({
    defaultLlmModel: "openai/fixture-model",
    providerConfigs: {
      openai: { enabled: true, apiKey: "fixture-key", model: "fixture-model" },
    },
  })
}

beforeEach(async () => {
  project = await createTempProject("ingest-queue")
  stored.clear()
  model.mockReset()
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "book-a", name: "测试项目", path: project.path } })
  useReviewStore.setState({ items: [] })
  useActivityStore.setState({ items: [] })
  await writeFileRaw(`${project.path}/${sourcePath}`, "# 河流\n河流在春季泛滥。")
})

afterEach(async () => {
  await pauseQueue()
  await project.cleanup()
})

describe("摄取队列恢复和重试", () => {
  it("重新开始之前中断的任务，并剔除其他项目的任务", async () => {
    await upsertProjectInfo("book-a", project.path, "测试项目")
    configureModel()
    const { projectId: _, ...legacy } = task("legacy", { status: "processing" })
    await persistQueue([legacy, task("foreign", { projectId: "book-b" })])
    model.mockImplementationOnce(async (_config, _messages, callbacks) => {
      callbacks.onToken("河流在春季泛滥。")
      callbacks.onDone()
    }).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onDone()
    })

    await restoreQueue("book-a", project.path)

    await expect.poll(() => readQueue()).toEqual([])
    expect(getQueueSummary()).toEqual({ pending: 0, processing: 0, failed: 0, total: 0 })
    expect(await readFileRaw(`${project.path}/wiki/sources/river.md`)).toContain("河流在春季泛滥。")
    expect(model.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: expect.stringContaining("地理资料") }),
    ]))
  })

  it("失败三次后保留错误，手动重试成功后移除任务", async () => {
    await upsertProjectInfo("book-a", project.path, "测试项目")
    await persistQueue([task("retry")])
    configureModel()
    model.mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onError(new Error("测试模型暂时不可用"))
    })

    await restoreQueue("book-a", project.path)
    await expect.poll(() => readQueue()).toEqual([
      expect.objectContaining({ id: "retry", status: "failed", retryCount: 3, error: "分析失败：测试模型暂时不可用" }),
    ])
    expect(getQueueSummary().failed).toBe(1)
    expect(model).toHaveBeenCalledTimes(3)

    model.mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken("恢复后的资料")
      callbacks.onDone()
    })
    await retryTask("retry")

    await expect.poll(() => readQueue()).toEqual([])
    expect(await readFileRaw(`${project.path}/wiki/sources/river.md`)).toContain("恢复后的资料")
  })

  it.each([
    [false, "Project not found in registry"],
    [true, "LLM not configured"],
  ])("注册状态为 %s 时，未满足前置条件的任务保留明确失败原因", async (registered, error) => {
    if (registered) await upsertProjectInfo("book-a", project.path, "测试项目")
    await persistQueue([task("cannot-start")])
    await restoreQueue("book-a", project.path)

    await expect.poll(() => readQueue()).toEqual([
      expect.objectContaining({ status: "failed", error: expect.stringContaining(error) }),
    ])
    expect(model).not.toHaveBeenCalled()
  })
})

describe("摄取队列取消和项目隔离", () => {
  it("取消进行中的任务会终止模型调用，保留先前失败的任务", async () => {
    await upsertProjectInfo("book-a", project.path, "测试项目")
    await persistQueue([task("active"), task("failed", { status: "failed", error: "旧错误" })])
    configureModel()
    const started = createDeferred<AbortSignal>()
    model.mockImplementation(async (_config, _messages, _callbacks, signal) => {
      if (!signal) throw new Error("队列未传入中止信号")
      started.resolve(signal)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    })

    await restoreQueue("book-a", project.path)
    const signal = await started.promise
    expect(getQueueSummary()).toEqual({ pending: 0, processing: 1, failed: 1, total: 2 })
    await cancelTask("missing")
    expect(signal.aborted).toBe(false)
    await cancelTask("active")

    expect(signal.aborted).toBe(true)
    expect(getQueue().map(({ id }) => id)).toEqual(["failed"])
    expect(await readQueue()).toEqual([expect.objectContaining({ id: "failed", error: "旧错误" })])
  })

  it("切换项目时把旧项目正在进行的任务持久化为待恢复，后到结果不能写入新项目", async () => {
    const otherProject = await createTempProject("ingest-queue-other")
    try {
      await upsertProjectInfo("book-a", project.path, "旧项目")
      await persistQueue([task("active")])
      configureModel()
      const started = createDeferred<AbortSignal>()
      const released = createDeferred()
      model.mockImplementation(async (_config, _messages, callbacks, signal) => {
        if (!signal) throw new Error("队列未传入中止信号")
        started.resolve(signal)
        await released.promise
        callbacks.onToken("不应写入项目的旧响应")
        callbacks.onDone()
      })

      await restoreQueue("book-a", project.path)
      const signal = await started.promise
      await pauseQueue()
      await restoreQueue("book-b", otherProject.path)
      released.resolve()

      expect(signal.aborted).toBe(true)
      await expect.poll(() => useActivityStore.getState().items[0]?.status).toBe("error")
      expect(getQueue()).toEqual([])
      expect(await readQueue()).toEqual([expect.objectContaining({ id: "active", status: "pending" })])
      expect(await realFs.fileExists(`${project.path}/wiki/sources/river.md`)).toBe(false)
      expect(await realFs.fileExists(queuePath(otherProject.path))).toBe(false)
    } finally {
      await pauseQueue()
      await otherProject.cleanup()
    }
  })

  it("取消全部待处理任务时返回移除数量，并保留失败记录", async () => {
    await upsertProjectInfo("book-a", project.path, "测试项目")
    await persistQueue([task("active"), task("waiting"), task("failed", { status: "failed" })])
    configureModel()
    const started = createDeferred<AbortSignal>()
    model.mockImplementation(async (_config, _messages, _callbacks, signal) => {
      if (!signal) throw new Error("队列未传入中止信号")
      started.resolve(signal)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
    })

    await restoreQueue("book-a", project.path)
    const signal = await started.promise
    expect(await cancelAllTasks()).toBe(2)
    expect(signal.aborted).toBe(true)
    expect(await readQueue()).toEqual([expect.objectContaining({ id: "failed", status: "failed" })])
  })
})
