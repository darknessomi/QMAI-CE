import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { streamChat, type StreamCallbacks } from "./llm-client"
import { estimateChatMessagesTokens } from "./chat-request-budget"
import type { ChatMessage } from "./llm-providers"
import { thinkingMinMaxTokens } from "./llm-providers"
import {
  RESPONSE_RESERVE_FRAC,
  planLlmRequestBudget,
} from "./context-budget"
import { normalizeUserLlmMaxOutputTokens } from "./llm-context-size"

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  isFetchNetworkError: vi.fn<(err: unknown) => boolean>(() => false),
  streamClaudeCodeCli: vi.fn(),
  streamCodexCli: vi.fn(),
  streamAntigravityCli: vi.fn(),
}))

vi.mock("./tauri-fetch", () => ({
  getHttpFetch: vi.fn(async () => mocks.fetch),
  isFetchNetworkError: (err: unknown) => mocks.isFetchNetworkError(err),
}))

vi.mock("./local-cli-config", () => ({
  resolveRuntimeLocalCliConfig: vi.fn(async (config: LlmConfig) => config),
}))

vi.mock("./claude-cli-transport", () => ({
  streamClaudeCodeCli: (...args: unknown[]) => mocks.streamClaudeCodeCli(...args),
}))

vi.mock("./codex-cli-transport", () => ({
  streamCodexCli: (...args: unknown[]) => mocks.streamCodexCli(...args),
}))

vi.mock("./antigravity-cli-transport", () => ({
  streamAntigravityCli: (...args: unknown[]) => mocks.streamAntigravityCli(...args),
}))

const config: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-test",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128_000,
}

describe("streamChat usage", () => {
  beforeEach(() => {
    mocks.fetch.mockReset()
    mocks.isFetchNetworkError.mockReset()
    mocks.isFetchNetworkError.mockReturnValue(false)
    mocks.streamClaudeCodeCli.mockReset()
    mocks.streamCodexCli.mockReset()
    mocks.streamAntigravityCli.mockReset()
  })

  it("整批完整输入超出调用方窗口时交回拆批，接口限长时不裁剪原文重发", async () => {
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const messages: ChatMessage[] = [{ role: "user", content: "文".repeat(1500) }]
    await streamChat(config, messages, callbacks, undefined, { max_tokens: 1000 }, { intactInputWindowTokens: 2000 })
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ name: "LlmContextBudgetError" }))
    expect(mocks.fetch).not.toHaveBeenCalled()
    callbacks.onError.mockClear()
    mocks.fetch.mockResolvedValueOnce(new Response("input length 1500 exceeds maximum length 1200", { status: 400 }))
    await streamChat(config, messages, callbacks, undefined, { max_tokens: 1000 }, { intactInputWindowTokens: 50_000 })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ name: "LlmContextBudgetError" }))
  })

  it("requests and emits OpenAI stream usage once", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'data: {"choices":[{"delta":{"content":"完成"}}]}',
          'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":80,"total_tokens":1280,"prompt_tokens_details":{"cached_tokens":1024}}}',
          "data: [DONE]",
          "",
        ].join("\n")))
        controller.close()
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onUsage = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()
    const onRequestTrace = vi.fn()

    await streamChat(config, [
      {
        role: "system",
        content: [
          { type: "text", text: "固定规则" },
          { type: "text", text: "项目稳定核心", cacheControl: true },
          { type: "text", text: "动态任务" },
        ],
      },
      { role: "user", content: "测试" },
    ], {
      onToken: vi.fn(),
      onUsage,
      onRequestTrace,
      onDone,
      onError,
    })

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      prompt_cache_key: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(onUsage).toHaveBeenCalledOnce()
    expect(onUsage).toHaveBeenCalledWith({
      inputTokens: 1200,
      outputTokens: 80,
      totalTokens: 1280,
      cachedInputTokens: 1024,
    })
    expect(onDone).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
    expect(onRequestTrace).toHaveBeenCalledOnce()
    expect(onRequestTrace).toHaveBeenCalledWith(expect.objectContaining({
      provider: "openai",
      model: "gpt-test",
      prefixFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadTokens: 1024,
      status: "success",
    }))
  })

  it("同行 tool_calls 仍触发 onReasoningToken", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'data: {"choices":[{"delta":{"reasoning_content":"需要读章","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_chapter","arguments":"{}"}}]}}]}',
          "data: [DONE]",
          "",
        ].join("\n")))
        controller.close()
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onReasoningToken = vi.fn()
    const onToolCallDelta = vi.fn()

    await streamChat(config, [{ role: "user", content: "写第一章" }], {
      onToken: vi.fn(),
      onReasoningToken,
      onToolCallDelta,
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    expect(onReasoningToken).toHaveBeenCalledWith("需要读章")
    expect(onToolCallDelta).toHaveBeenCalledWith(expect.objectContaining({
      id: "call_1",
      name: "read_chapter",
    }))
  })

  it("preserves content and every parallel tool call from one DeepSeek SSE event", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'data: {"choices":[{"delta":{"content":"准备执行","reasoning_content":"先读纲再进工作流","tool_calls":[{"index":0,"id":"call_read","function":{"name":"read_outline","arguments":"{\\"name\\":\\"卷纲\\"}"}},{"index":1,"id":"call_workflow","function":{"name":"run_chapter_workflow","arguments":"{\\"userRequest\\":\\"写第45章\\"}"}}]},"finish_reason":"tool_calls"}]}',
          "data: [DONE]",
          "",
        ].join("\n")))
        controller.close()
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onToken = vi.fn()
    const onReasoningToken = vi.fn()
    const onToolCallDelta = vi.fn()
    const onFinishReason = vi.fn()

    await streamChat(config, [{ role: "user", content: "写第45章" }], {
      onToken,
      onReasoningToken,
      onToolCallDelta,
      onFinishReason,
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    expect(onToken).toHaveBeenCalledWith("准备执行")
    expect(onReasoningToken).toHaveBeenCalledWith("先读纲再进工作流")
    expect(onToolCallDelta.mock.calls.map(([delta]) => delta)).toEqual([
      expect.objectContaining({ index: 0, id: "call_read", name: "read_outline" }),
      expect.objectContaining({ index: 1, id: "call_workflow", name: "run_chapter_workflow" }),
    ])
    expect(onFinishReason).toHaveBeenCalledWith("tool_calls")
  })

  it("does not treat reasoning plus tool calls as a reasoning-only failure", async () => {
    const thinking = "先列出大纲和章节再决定怎么写。".repeat(20)
    expect(thinking.length).toBeGreaterThan(200)
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          `data: {"choices":[{"delta":{"reasoning_content":${JSON.stringify(thinking)}}}]}`,
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"list_outlines","arguments":"{}"}}]}}]}',
          "data: [DONE]",
          "",
        ].join("\n")))
        controller.close()
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onError = vi.fn()
    const onToolCallDelta = vi.fn()
    const onDone = vi.fn()

    await streamChat(config, [{ role: "user", content: "写第45章" }], {
      onToken: vi.fn(),
      onToolCallDelta,
      onDone,
      onError,
    })

    expect(onToolCallDelta).toHaveBeenCalled()
    expect(onDone).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it("disables thinking and drops empty reasoning before a tool-follow-up request", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"继续"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))
    const deepseekConfig: LlmConfig = {
      ...config,
      provider: "custom",
      model: "deepseek/deepseek-v4-flash",
      customEndpoint: "https://api.deepseek.com/v1",
      reasoning: { mode: "high" },
    }

    await streamChat(deepseekConfig, [
      { role: "user", content: "写第45章" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "list_outlines", arguments: "{}" },
        }],
        reasoning_content: "",
      },
      { role: "tool", content: "大纲列表", tool_call_id: "call_1", name: "list_outlines" },
    ], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(request.body)) as {
      thinking?: { type: string }
      messages: Array<{ reasoning_content?: string }>
    }
    expect(body.thinking).toEqual({ type: "disabled" })
    expect(body.messages[1]).not.toHaveProperty("reasoning_content")
  })

  it("retries a reasoning_content 400 once with thinking disabled", async () => {
    const encoder = new TextEncoder()
    mocks.fetch
      .mockResolvedValueOnce(new Response(
        JSON.stringify({
          error: {
            message: "The reasoning_content in the thinking mode must be passed back to the API.",
            type: "invalid_request_error",
          },
        }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            'data: {"choices":[{"delta":{"content":"已继续"}}]}',
            "data: [DONE]",
            "",
          ].join("\n")))
          controller.close()
        },
      }), { status: 200 }))

    const deepseekConfig: LlmConfig = {
      ...config,
      provider: "custom",
      model: "deepseek/deepseek-v4-flash",
      customEndpoint: "https://api.deepseek.com/v1",
      reasoning: { mode: "high" },
    }
    const onToken = vi.fn()
    const onError = vi.fn()

    await streamChat(deepseekConfig, [
      { role: "user", content: "写第45章" },
      {
        role: "assistant",
        content: "先读大纲",
        reasoning_content: "看起来像思考但接口仍拒收",
      },
    ], {
      onToken,
      onDone: vi.fn(),
      onError,
    })

    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const retryBody = JSON.parse(String((mocks.fetch.mock.calls[1][1] as RequestInit).body)) as {
      thinking?: { type: string }
    }
    expect(retryBody.thinking).toEqual({ type: "disabled" })
    expect(onToken).toHaveBeenCalledWith("已继续")
    expect(onError).not.toHaveBeenCalled()
  })

  it("服务端拒收 temperature 时去掉该参数重发一次", async () => {
    const encoder = new TextEncoder()
    mocks.fetch
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: "invalid temperature: only 1 is allowed for this model" } }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            'data: {"choices":[{"delta":{"content":"正文"}}]}',
            "data: [DONE]",
            "",
          ].join("\n")))
          controller.close()
        },
      }), { status: 200 }))

    const strictConfig: LlmConfig = {
      ...config,
      provider: "custom",
      model: "strict-temp-model",
      customEndpoint: "https://relay.example.com/v1",
    }
    const onToken = vi.fn()
    const onError = vi.fn()

    await streamChat(
      strictConfig,
      [{ role: "user", content: "写一句" }],
      { onToken, onDone: vi.fn(), onError },
      undefined,
      { temperature: 0.1 },
    )

    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const firstBody = JSON.parse(String((mocks.fetch.mock.calls[0][1] as RequestInit).body)) as {
      temperature?: number
    }
    const retryBody = JSON.parse(String((mocks.fetch.mock.calls[1][1] as RequestInit).body)) as {
      temperature?: number
    }
    expect(firstBody.temperature).toBe(0.1)
    expect(retryBody.temperature).toBeUndefined()
    expect(onToken).toHaveBeenCalledWith("正文")
    expect(onError).not.toHaveBeenCalled()
  })

  it("服务端说该型号始终思考时，回退到不发 thinking 重发一次（智谱 code 1210）", async () => {
    const encoder = new TextEncoder()
    mocks.fetch
      .mockResolvedValueOnce(new Response(
        JSON.stringify({
          error: { code: "1210", message: "该模型始终思考，不支持关闭思考；请使用 low、high 或 max。" },
        }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode([
            'data: {"choices":[{"delta":{"content":"已经回答"}}]}',
            "data: [DONE]",
            "",
          ].join("\n")))
          controller.close()
        },
      }), { status: 200 }))

    // glm-5.1 不在"始终思考"静态名单里，用来验证兜底重试本身。
    const zhipuConfig: LlmConfig = {
      ...config,
      provider: "custom",
      model: "glm-5.1",
      customEndpoint: "https://open.bigmodel.cn/api/paas/v4",
      reasoning: { mode: "off" },
    }
    const onToken = vi.fn()
    const onError = vi.fn()

    await streamChat(zhipuConfig, [{ role: "user", content: "写一句" }], {
      onToken,
      onDone: vi.fn(),
      onError,
    })

    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const firstBody = JSON.parse(String((mocks.fetch.mock.calls[0][1] as RequestInit).body)) as {
      thinking?: { type: string }
    }
    const retryBody = JSON.parse(String((mocks.fetch.mock.calls[1][1] as RequestInit).body)) as {
      thinking?: unknown
      reasoning_effort?: unknown
    }
    expect(firstBody.thinking).toEqual({ type: "disabled" })
    expect(retryBody).not.toHaveProperty("thinking")
    expect(retryBody).not.toHaveProperty("reasoning_effort")
    expect(onToken).toHaveBeenCalledWith("已经回答")
    expect(onError).not.toHaveBeenCalled()
  })

  it("无关的 400 不触发兜底重试，错误原样上报", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ error: { message: "model not found" } }),
      { status: 400 },
    ))
    const onError = vi.fn()

    await streamChat(config, [{ role: "user", content: "写一句" }], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError,
    })

    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledOnce()
    expect(String(onError.mock.calls[0]?.[0]?.message)).toContain("model not found")
  })

  it("发送前按 token 预算裁剪并保持系统与当前请求非空", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    // Window clamps to ≥204800; overflow with a large middle user turn so trim
    // must drop history while keeping the system + current-user ends intact.
    const windowTokens = 204_800
    const outputReserve = Math.floor(windowTokens * RESPONSE_RESERVE_FRAC)
    await streamChat({ ...config, maxContextSize: windowTokens }, [
      { role: "system", content: "系统".repeat(20_000) },
      { role: "user", content: "旧请求".repeat(90_000) },
      { role: "assistant", content: "旧回复".repeat(90_000) },
      { role: "user", content: `任务目标：续写。${"正文".repeat(40_000)}结尾限制：保持人物关系。` },
    ], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(request.body)) as {
      messages: ChatMessage[]
      max_tokens?: number
    }
    expect(estimateChatMessagesTokens(body.messages)).toBeLessThanOrEqual(
      windowTokens - outputReserve,
    )
    expect(String(body.messages[0]?.content).trim()).not.toBe("")
    expect(body.messages.at(-1)?.content).toContain("任务目标")
    expect(body.messages.at(-1)?.content).toContain("保持人物关系")
  })

  it("超大受保护消息在归一化窗口下会被压缩后仍发送", async () => {
    // With maxContextSize clamped to ≥204800, the old "tiny window → hard fail"
    // path is unreachable through streamChat; protected ends are compressed
    // instead so the request can still leave.
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    await streamChat({ ...config, maxContextSize: 204_800 }, [
      { role: "system", content: "系统".repeat(120_000) },
      { role: "user", content: "生成".repeat(120_000) },
    ], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String((mocks.fetch.mock.calls[0][1] as RequestInit).body)) as {
      messages: ChatMessage[]
    }
    expect(estimateChatMessagesTokens(body.messages)).toBeLessThan(204_800)
    expect(String(body.messages[0]?.content).trim()).not.toBe("")
    expect(String(body.messages.at(-1)?.content).trim()).not.toBe("")
  })

  it("调用方未传 max_tokens 时仍外发窗口比例预算", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    const planned = planLlmRequestBudget({
      maxContextSize: config.maxContextSize,
      desiredOutputTokens: Math.floor(
        Math.max(204_800, config.maxContextSize) * RESPONSE_RESERVE_FRAC,
      ),
      scaffoldReserveTokens: 0,
      minimumContextTokens: 64,
      maxOutputTokensCap: normalizeUserLlmMaxOutputTokens(config.maxOutputTokens),
    })

    await streamChat(config, [{ role: "user", content: "写第一章" }], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    })

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      max_tokens: planned.outputTokens,
    })
  })

  it("reasoning.mode=auto 且调用方未传 max_tokens 时仍外发窗口比例预算", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    const planned = planLlmRequestBudget({
      maxContextSize: config.maxContextSize,
      desiredOutputTokens: Math.floor(
        Math.max(204_800, config.maxContextSize) * RESPONSE_RESERVE_FRAC,
      ),
      scaffoldReserveTokens: 0,
      minimumContextTokens: 64,
      maxOutputTokensCap: normalizeUserLlmMaxOutputTokens(config.maxOutputTokens),
    })

    await streamChat(
      { ...config, reasoning: { mode: "auto" } },
      [{ role: "user", content: "写第一章" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
    )

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      max_tokens: planned.outputTokens,
    })
  })

  it("reasoning.mode=high 且调用方未传 max_tokens 时发送预算规划的 max_tokens", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    const reasoning = { mode: "high" as const }
    const thinkingFloorTokens = thinkingMinMaxTokens(reasoning)
    expect(thinkingFloorTokens).toBeGreaterThan(0)
    const windowTokens = Math.max(204_800, config.maxContextSize)
    const planned = planLlmRequestBudget({
      maxContextSize: windowTokens,
      desiredOutputTokens: Math.floor(windowTokens * RESPONSE_RESERVE_FRAC),
      scaffoldReserveTokens: 0,
      minimumContextTokens: 64,
      maxOutputTokensCap: normalizeUserLlmMaxOutputTokens(config.maxOutputTokens),
      thinkingFloorTokens,
    })

    await streamChat(
      { ...config, reasoning },
      [{ role: "user", content: "写第一章" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
    )

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({
      max_tokens: planned.outputTokens,
    })
    expect(planned.outputTokens).toBeGreaterThanOrEqual(thinkingFloorTokens)
  })

  it("调用方显式传入的超大 max_tokens 收敛到输出上限", async () => {
    mocks.fetch.mockResolvedValue(new Response([
      'data: {"choices":[{"delta":{"content":"完成"}}]}',
      "data: [DONE]",
      "",
    ].join("\n"), { status: 200 }))

    await streamChat(
      { ...config, maxContextSize: 1_000_000, maxOutputTokens: 65_536 },
      [{ role: "user", content: "写第一章" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
      undefined,
      { max_tokens: 300_000 },
    )

    const request = mocks.fetch.mock.calls[0][1] as RequestInit
    expect(JSON.parse(String(request.body))).toMatchObject({ max_tokens: 65_536 })
  })

  it("本地 CLI 供应商不外发 max_tokens", async () => {
    mocks.streamClaudeCodeCli.mockImplementation(async (
      _config: LlmConfig,
      _messages: ChatMessage[],
      callbacks: { onToken: (token: string) => void; onDone: () => void },
      _signal?: AbortSignal,
      overrides?: { max_tokens?: number },
    ) => {
      expect(overrides).not.toHaveProperty("max_tokens")
      callbacks.onToken("ok")
      callbacks.onDone()
    })

    await streamChat(
      {
        ...config,
        provider: "claude-code",
        model: "claude-sonnet-5",
      },
      [{ role: "user", content: "写第一章" }],
      { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
      undefined,
      { max_tokens: 30_720 },
    )

    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.streamClaudeCodeCli).toHaveBeenCalledTimes(1)
  })

  it("服务商回报 max_tokens 超限时按其上限重试一次", async () => {
    mocks.fetch
      .mockResolvedValueOnce(new Response(
        JSON.stringify({
          error: {
            message: "max_tokens is too large: this model supports at most 8192 output tokens",
          },
        }),
        { status: 400 },
      ))
      .mockResolvedValueOnce(new Response([
        'data: {"choices":[{"delta":{"content":"完成"}}]}',
        "data: [DONE]",
        "",
      ].join("\n"), { status: 200 }))

    const onError = vi.fn()
    const onRequestTrace = vi.fn()
    await streamChat(config, [{ role: "user", content: "写第一章" }], {
      onToken: vi.fn(),
      onDone: vi.fn(),
      onRequestTrace,
      onError,
    })

    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const retryBody = JSON.parse(String((mocks.fetch.mock.calls[1][1] as RequestInit).body))
    expect(retryBody.max_tokens).toBe(8_192)
    expect(onError).not.toHaveBeenCalled()
    expect(onRequestTrace.mock.calls.map(([trace]) => trace.status)).toEqual(["error", "success"])
  })

  it.each([
    ["max_output_tokens cannot exceed 8,192", { max_tokens: 8_192 }],
    ["invalid temperature: only 1 is allowed", { temperature: undefined }],
  ])("兼容重试失败时返回第二次错误且停止重试（%s）", async (message, expected) => {
    mocks.fetch.mockResolvedValueOnce(new Response(message, { status: 400 }))
      .mockResolvedValueOnce(new Response("接口暂不可用", { status: 503 }))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onRequestTrace: vi.fn() }
    const relay = { ...config, provider: "custom", customEndpoint: "https://relay.fixture.invalid/v1" } as const

    await streamChat(relay, [{ role: "user", content: "续写第三章" }], callbacks, undefined, { max_tokens: 16_384, temperature: 0.1 })

    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const first = JSON.parse(String((mocks.fetch.mock.calls[0][1] as RequestInit).body))
    const retry = JSON.parse(String((mocks.fetch.mock.calls[1][1] as RequestInit).body))
    expect(first).toMatchObject({ max_tokens: 16_384, temperature: 0.1 })
    if ("max_tokens" in expected) expect(retry.max_tokens).toBe(expected.max_tokens)
    else expect(retry).not.toHaveProperty("temperature")
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("接口暂不可用") }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
    expect(callbacks.onRequestTrace.mock.calls.map(([trace]) => trace.status)).toEqual(["error", "error"])
  })

  it("服务返回无正文的成功状态时，上层收到一次明确的流错误", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onRequestTrace: vi.fn() }
    await streamChat(config, [{ role: "user", content: "续写第三章" }], callbacks)
    expect(callbacks.onRequestTrace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "error" }))
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Response body is null" }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it("Azure 部署找不到时提示检查部署名，保留原始状态码", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("DeploymentNotFound", { status: 404 }))
    const callbacks = { onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn() }
    const azure = { ...config, provider: "azure", customEndpoint: "https://fixture.openai.azure.com", model: "fixture-deployment" } as const
    await streamChat(azure, [{ role: "user", content: "续写第三章" }], callbacks)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.stringMatching(/HTTP 404.*DeploymentNotFound.*Azure deployment name/),
    }))
    expect(callbacks.onDone).not.toHaveBeenCalled()
  })

  it.each([
    ["codex-cli", mocks.streamCodexCli],
    ["antigravity-cli", mocks.streamAntigravityCli],
  ] as const)("%s 本地模型请求透传通知并记录中断状态", async (provider, transport) => {
    const controller = new AbortController()
    const usage = { inputTokens: 12, outputTokens: 4, totalTokens: 16 }
    const tool = { index: 0, id: "fixture-tool", name: "read_chapter", arguments: "{}" }
    transport.mockImplementationOnce(async (_config, _messages, cb: StreamCallbacks, signal: AbortSignal, overrides) => {
      expect(signal).toBe(controller.signal)
      expect(overrides).not.toHaveProperty("max_tokens")
      cb.onReasoningToken?.("正在核对资料")
      cb.onToolCallDelta?.(tool)
      cb.onUsage?.(usage)
      cb.onToken("未完稿")
      controller.abort()
      cb.onDone()
    })
    const callbacks = {
      onToken: vi.fn(), onDone: vi.fn(), onError: vi.fn(), onRequestTrace: vi.fn(),
      onReasoningToken: vi.fn(), onToolCallDelta: vi.fn(), onUsage: vi.fn(),
    }

    await streamChat({ ...config, provider }, [{ role: "user", content: "续写第三章" }], callbacks, controller.signal, { max_tokens: 1000 })

    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(callbacks.onToken).toHaveBeenCalledExactlyOnceWith("未完稿")
    expect(callbacks.onReasoningToken).toHaveBeenCalledExactlyOnceWith("正在核对资料")
    expect(callbacks.onToolCallDelta).toHaveBeenCalledExactlyOnceWith(tool)
    expect(callbacks.onUsage).toHaveBeenCalledExactlyOnceWith(usage)
    expect(callbacks.onDone).toHaveBeenCalledOnce()
    expect(callbacks.onError).not.toHaveBeenCalled()
    expect(callbacks.onRequestTrace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: "cancelled", provider, inputTokens: 12, outputTokens: 4 }))
  })

  it("脏 SSE 行不会中断整轮流式响应", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode([
          'data: {"choices":[{"delta":{"content":"前半"}}]}',
          "data: {不是合法 JSON",
          'data: {"choices":[{"delta":{"content":"后半"}}]}',
          "data: [DONE]",
          "",
        ].join("\n")))
        controller.close()
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    const onToken = vi.fn()
    const onDone = vi.fn()
    const onError = vi.fn()

    await streamChat(config, [{ role: "user", content: "写第一章" }], {
      onToken,
      onDone,
      onError,
    })

    expect(onToken).toHaveBeenCalledWith("前半")
    expect(onToken).toHaveBeenCalledWith("后半")
    expect(onDone).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it("records a mid-stream network failure as network_error", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("connection dropped"))
      },
    })
    mocks.fetch.mockResolvedValue(new Response(body, { status: 200 }))
    mocks.isFetchNetworkError.mockReturnValue(true)
    const onRequestTrace = vi.fn()
    const onError = vi.fn()

    await streamChat(config, [{ role: "user", content: "测试网络中断" }], {
      onToken: vi.fn(),
      onRequestTrace,
      onDone: vi.fn(),
      onError,
    })

    expect(onRequestTrace).toHaveBeenCalledWith(expect.objectContaining({ status: "network_error" }))
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("流式响应读取中断"),
    }))
  })

  it("records an aborted supplier attempt as cancelled", async () => {
    mocks.fetch.mockRejectedValue(new DOMException("aborted", "AbortError"))
    const controller = new AbortController()
    controller.abort()
    const onRequestTrace = vi.fn()
    const onDone = vi.fn()

    await streamChat(config, [{ role: "user", content: "取消请求" }], {
      onToken: vi.fn(),
      onRequestTrace,
      onDone,
      onError: vi.fn(),
    }, controller.signal)

    expect(onRequestTrace).toHaveBeenCalledWith(expect.objectContaining({ status: "cancelled" }))
    expect(onDone).toHaveBeenCalledOnce()
  })
})


describe("实际外发请求的离线稳定前缀验收（非供应商命中率）", () => {
  it.each(["chat", "outline"] as const)("%s 稳定材料占多数时，任务变化不破坏前面至少95%的可复用输入", async (surface) => {
    const { buildAgentRequestMessages } = await import("./agent/cache-aware-messages")
    const material = "长篇小说的稳定作品资料与章节原文。".repeat(1000)
    const build = (target: string): ChatMessage[] => {
      return buildAgentRequestMessages([
        { role: "system", content: [{ type: "text", text: "固定规则及作品资料\n" + surface + "\n" + material, cacheControl: true }, { type: "text", text: `本轮参考：${target}` }] },
        { role: "user", content: "已确认写作目标" }, { role: "assistant", content: "此前方案" },
        { role: "user", content: `继续处理${target}` },
      ], `目标契约：${target}`)
    }
    mocks.fetch.mockReset()
    mocks.fetch.mockImplementation(async () => new Response('data: {"choices":[{"delta":{"content":"完成"}}]}\ndata: [DONE]\n', { status: 200 }))
    const onError = vi.fn()
    const onUsage = vi.fn()
    for (const target of ["目标甲", "目标乙"]) await streamChat(config, build(target), { onToken: vi.fn(), onDone: vi.fn(), onError, onUsage })
    expect(onError).not.toHaveBeenCalled()
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    const bodies = mocks.fetch.mock.calls.map((call) => JSON.parse(String(call[1].body)))
    const inputs = bodies.map((body) => JSON.stringify(body.messages))
    let common = 0
    while (common < Math.min(inputs[0].length, inputs[1].length) && inputs[0][common] === inputs[1][common]) common += 1
    expect(common / Math.max(inputs[0].length, inputs[1].length)).toBeGreaterThan(0.95)
    expect(bodies[0].prompt_cache_key).toBe(bodies[1].prompt_cache_key)
    // 模拟流没有 usage，不能将公共前缀比例伪装成实际缓存 Token。
    expect(onUsage).not.toHaveBeenCalled()
  })
})
