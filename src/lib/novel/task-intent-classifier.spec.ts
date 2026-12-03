import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import { routeTask } from "./task-router"
import {
  classifyTaskIntent,
  parseTaskIntentClassification,
  TASK_INTENT_CLASSIFIER_SYSTEM,
  type ClassifyTaskIntentInput,
} from "./task-intent-classifier"

vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: vi.fn(),
}))

const llmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "writer",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 8192,
} as LlmConfig

describe("parseTaskIntentClassification", () => {
  it("reads a JSON object and tolerates a fenced payload", () => {
    expect(parseTaskIntentClassification('{"intent":"write_chapter","confidence":0.81}')).toEqual({
      intent: "write_chapter",
      confidence: 0.81,
    })
    expect(parseTaskIntentClassification("```json\n{\"intent\":\"search_plot\",\"confidence\":\"0.6\"}\n```")).toEqual({
      intent: "search_plot",
      confidence: 0.6,
    })
  })

  it("returns null when the payload is not a usable classification", () => {
    expect(parseTaskIntentClassification("")).toBeNull()
    expect(parseTaskIntentClassification('{"confidence":0.4}')).toBeNull()
    expect(parseTaskIntentClassification('{"intent":"write_chapter"}')).toBeNull()
  })
})

describe("classifyTaskIntent", () => {
  it("makes one structured call and parses the model JSON", async () => {
    const stream = vi.fn<NonNullable<ClassifyTaskIntentInput["streamChat"]>>(async (_config, _messages, callbacks) => {
      callbacks.onToken('{"intent":"foreshadowing_query","confidence":0.77}')
      callbacks.onDone()
    })

    const result = await classifyTaskIntent({
      userInput: "还有哪些伏笔没回收",
      llmConfig,
      streamChat: stream,
    })

    expect(result).toEqual({ intent: "foreshadowing_query", confidence: 0.77 })
    expect(stream).toHaveBeenCalledOnce()
    const messages = stream.mock.calls[0][1]
    expect(messages[0].content).toBe(TASK_INTENT_CLASSIFIER_SYSTEM)
    expect(messages[1].content).toContain("伏笔")
    const overrides = stream.mock.calls[0][4]
    expect(overrides).toMatchObject({
      max_tokens: 80,
      temperature: 0,
      toolChoice: "none",
      skipUserMemory: true,
      reasoning: { mode: "off" },
    })
  })

  it("returns null when the model call fails or the JSON is unusable", async () => {
    const failed = vi.fn(async (_config, _messages, callbacks) => {
      callbacks.onError(new Error("上游超时"))
      callbacks.onDone()
    })
    const garbage = vi.fn(async (_config, _messages, callbacks) => {
      callbacks.onToken("我先帮你搜一下网上的伏笔套路")
      callbacks.onDone()
    })

    await expect(classifyTaskIntent({
      userInput: "查伏笔",
      llmConfig,
      streamChat: failed,
    })).resolves.toBeNull()
    await expect(classifyTaskIntent({
      userInput: "查伏笔",
      llmConfig,
      streamChat: garbage,
    })).resolves.toBeNull()
  })

  it("does not call the model when no usable config exists", async () => {
    const stream = vi.fn()
    const result = await classifyTaskIntent({
      userInput: "写第3章",
      llmConfig: { ...llmConfig, apiKey: "", model: "" },
      streamChat: stream,
    })

    expect(result).toBeNull()
    expect(stream).not.toHaveBeenCalled()
  })
})

describe("写作意图 JEV 判定", () => {
  const jev = { endpoint: "https://example.test", model: "judge" }
  const native = vi.mocked(invoke)
  const initial = useWikiStore.getState()
  beforeEach(() => {
    native.mockReset().mockResolvedValue(null)
    useWikiStore.setState({ jevConfig: jev, jevConfigLoadError: null })
  })
  afterEach(() => {
    useWikiStore.setState({ jevConfig: initial.jevConfig, jevConfigLoadError: initial.jevConfigLoadError })
  })

  it("一批评完全部意图，用上一轮选项解析指代，按现有规则解析章号", async () => {
    native.mockImplementationOnce(async (name, raw) => {
      expect(name).toBe("jev_judge_writing")
      const { predicates, state } = raw as { predicates: string[]; state: string }
      expect(predicates).toHaveLength(14)
      expect(JSON.parse(state)).toEqual({
        currentRequest: "第十章按第二个方案继续",
        previousTurn: [{ role: "assistant", content: "一、润色。二、按章纲续写。" }],
      })
      return predicates.map(question => question.includes("「续写章节」") ? 0.94 : 0.05)
    })
    const result = await routeTask("第十章按第二个方案继续", {
      llmConfig: { ...llmConfig, model: "", apiKey: "" },
      history: [
        { role: "system", content: "内部消息" },
        { role: "assistant", content: "一、润色。二、按章纲续写。" },
      ],
    })
    expect(result).toMatchObject({ intent: "continue_chapter", confidence: 0.94, chapterNumber: 10 })
    expect(native).toHaveBeenCalledOnce()
  })

  it.each(["未配置", "配置读取失败", "服务失败", "评分不完整", "评分偏低", "两个意图接近"])(
    "%s 时只调用一次原分类器",
    async condition => {
      if (condition === "未配置") useWikiStore.setState({ jevConfig: null })
      if (condition === "配置读取失败") useWikiStore.setState({ jevConfigLoadError: "读取失败" })
      const scores = Array<number>(14).fill(0.1)
      scores[0] = condition === "评分偏低" ? 0.6 : 0.93
      if (condition === "两个意图接近") scores[1] = 0.91
      if (condition === "服务失败") native.mockRejectedValueOnce(new Error("连接失败"))
      else native.mockResolvedValueOnce(condition === "评分不完整" ? [] : scores)
      const stream = vi.fn<NonNullable<ClassifyTaskIntentInput["streamChat"]>>(async (_, messages, callbacks) => {
        expect(messages[0].content).toBe(TASK_INTENT_CLASSIFIER_SYSTEM)
        callbacks.onToken('{"intent":"polish_chapter","confidence":0.72}')
      })
      await expect(classifyTaskIntent({ userInput: "改得流畅些", llmConfig, streamChat: stream }))
        .resolves.toEqual({ intent: "polish_chapter", confidence: 0.72 })
      expect(stream).toHaveBeenCalledOnce()
      expect(native).toHaveBeenCalledTimes(["未配置", "配置读取失败"].includes(condition) ? 0 : 1)
    },
  )

  it("取消正在执行的判定，直接停止且不调用原模型", async () => {
    const controller = new AbortController()
    native.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error("已取消")
    })
    const stream = vi.fn()
    await expect(classifyTaskIntent({ userInput: "继续", llmConfig, signal: controller.signal, streamChat: stream }))
      .rejects.toThrow("已停止生成")
    expect(stream).not.toHaveBeenCalled()
    const [, request] = native.mock.calls[0]
    expect(native).toHaveBeenLastCalledWith("sag_cancel", { requestId: (request as { requestId: string }).requestId })
  })
})
