import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"

vi.mock("@/lib/llm-client", () => ({
  streamChat: vi.fn(),
}))
vi.mock("@/lib/settings-model-list", () => ({ fetchLlmModelList: vi.fn() }))

import { streamChat } from "@/lib/llm-client"
import { fetchLlmModelList } from "@/lib/settings-model-list"
import { testSettingsLlmModel } from "@/lib/settings-model-test"

const baseLlmConfig: LlmConfig = {
  provider: "custom",
  apiKey: "test-key",
  model: "main-model",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "https://example.com/v1",
  maxContextSize: 8192,
  apiMode: "chat_completions",
  reasoning: { mode: "auto" },
}

describe("settings model test helpers", () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it("tests llm models with a real chat request", async () => {
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken("模型测试成功")
      callbacks.onDone()
    })

    const result = await testSettingsLlmModel(baseLlmConfig)

    expect(result).toEqual({
      model: "main-model",
      content: "模型测试成功",
    })
    expect(vi.mocked(streamChat).mock.calls[0]?.[0].model).toBe("main-model")
  })

  it.each(["claude-code", "codex-cli"] as const)("使用 %s 的默认目录模型，且保留原配置", async (provider) => {
    const config = { ...baseLlmConfig, provider, model: " " }
    vi.mocked(fetchLlmModelList).mockResolvedValue({ models: ["local-default"] })
    vi.mocked(streamChat).mockImplementation(async (_resolved, _messages, callbacks) => {
      callbacks.onToken(" 连接")
      callbacks.onToken("成功 ")
      callbacks.onDone()
    })
    await expect(testSettingsLlmModel(config)).resolves.toEqual({ model: "local-default", content: "连接成功" })
    expect(fetchLlmModelList).toHaveBeenCalledWith(config)
    expect(streamChat).toHaveBeenCalledWith(
      { ...config, model: "local-default" },
      [{ role: "user", content: expect.stringContaining("模型连通性测试") }],
      expect.any(Object),
      expect.any(AbortSignal),
      { temperature: 0, max_tokens: 80 },
    )
    expect(config.model).toBe(" ")
  })

  it("模型缺失时拦截请求，模型没有返回正文时显示原因", async () => {
    await expect(testSettingsLlmModel({ ...baseLlmConfig, model: "" })).rejects.toThrow("请先填写模型名称")
    vi.mocked(fetchLlmModelList).mockResolvedValue({ models: [] })
    await expect(testSettingsLlmModel({ ...baseLlmConfig, provider: "codex-cli", model: "" }))
      .rejects.toThrow("请先在本地 CLI 中设置默认模型")
    expect(streamChat).not.toHaveBeenCalled()
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken(" \n ")
      callbacks.onDone()
    })
    await expect(testSettingsLlmModel(baseLlmConfig)).rejects.toThrow("没有返回可用内容")
  })

  it.each([
    ["Load failed", "无法连接模型接口"],
    ["insufficient account balance", "账户余额不足"],
    ["client not allowed", "限制了客户端来源"],
    ['unsupported model "test-small"', "不支持所选模型 test-small"],
    ["HTTP 404 模型不可用", "不支持所选模型"],
    ["接口正在维护", "接口正在维护"],
  ])("将模型回调错误 %s 映射为可读提示", async (message, expected) => {
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken("部分响应")
      callbacks.onError(new Error(message))
    })
    await expect(testSettingsLlmModel(baseLlmConfig)).rejects.toThrow(expected)
  })
})
