import { describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "./registry"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, AgentStageTrace, AgentToolEvent, Tool } from "./types"
import { applyAgentToolActivityEvent } from "./tool-events"
import { runAiChatSession } from "./ai-chat-session"

const agentConfig: AgentConfig = {
  maxRounds: 3,
  tools: [],
  systemPrompt: "system",
  llmConfig: {
    provider: "custom",
    apiKey: "test-key",
    model: "test-model",
    ollamaUrl: "",
    customEndpoint: "https://example.test/v1",
    maxContextSize: 120000,
  },
}

describe("runAiChatSession", () => {
  it("runs the ReAct AgentRunner for chapter writing instead of bypassing to workflow", async () => {
    const registry = new ToolRegistry()
    const messages: AgentMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "生成第3章" },
    ]
    const agentRunner = {
      run: vi.fn(async () => ({ toolCalls: [], roundsUsed: 1, finalText: "正文" })),
    }
    const callbacks = {
      onText: vi.fn(),
      onToolEvent: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    }

    const result = await runAiChatSession({
      userMessage: "生成第3章",
      projectPath: "/project",
      agentConfig,
      registry,
      messages,
      callbacks,
      agentRunner,
    })

    expect(agentRunner.run).toHaveBeenCalledTimes(1)
    expect(agentRunner.run).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "/project",
        taskGoal: "生成第3章",
      }),
      registry,
      messages,
      expect.objectContaining({
        onText: callbacks.onText,
        onToolEvent: callbacks.onToolEvent,
        onDone: callbacks.onDone,
        onError: callbacks.onError,
      }),
      undefined,
    )
    expect(result.finalText).toBe("正文")
  })

  it("scopes visible tools to selected capability names before invoking AgentRunner", async () => {
    const registry = new ToolRegistry()
    const readTool: Tool = {
      name: "read_chapter",
      description: "read",
      category: "read",
      parameters: {},
      execute: vi.fn(async () => "chapter"),
    }
    const writeTool: Tool = {
      name: "write_chapter",
      description: "write",
      category: "write",
      parameters: {},
      execute: vi.fn(async () => "draft"),
    }
    const messages: AgentMessage[] = [{ role: "user", content: "生成第3章" }]
    const agentRunner = {
      run: vi.fn(async (_config: AgentConfig) => ({ toolCalls: [], roundsUsed: 1, finalText: "正文" })),
    }
    const callbacks = {
      onText: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    }

    await runAiChatSession({
      userMessage: "生成第3章",
      agentConfig: {
        ...agentConfig,
        tools: [readTool, writeTool],
      },
      registry,
      messages,
      callbacks,
      enabledToolNames: ["read_chapter"],
      agentRunner,
    })

    const passedConfig = agentRunner.run.mock.calls[0][0] as AgentConfig
    expect(passedConfig.tools.map((tool) => tool.name)).toEqual(["read_chapter"])
    expect(agentConfig.tools).toEqual([])
  })

  it.each([
    [true, "编写第 581 章正文", true],
    [true, "继续生成下一章", true],
    [true, "第 581 章正文讲了什么？", false],
    [true, "帮我写第 4 章的章纲", false],
    [false, "编写第 581 章正文", false],
  ] as const)("自主模式 %s，%s，工具结束后写正文 %s", async (autonomousWriting, userMessage, writing) => {
    let stages: AgentStageTrace[] = []
    const onToolEvent = (event: AgentToolEvent) => {
      stages = applyAgentToolActivityEvent(stages, event)
    }
    const isWriting = () => stages.some(stage => stage.id === "autonomous_draft" && stage.status === "running")
    const run = async (_config: AgentConfig, _registry: ToolRegistry, _messages: AgentMessage[], callbacks: AgentRunCallbacks) => {
      function emit(callId: string, name: string, type: AgentToolEvent["type"]) {
        callbacks.onToolEvent?.({ callId, name, type, params: {}, timestamp: Date.now() })
      }
      emit("a", "list_chapters", "call_started")
      emit("b", "search_chapters", "call_started")
      emit("a", "list_chapters", "result")
      expect(isWriting()).toBe(false)
      emit("b", "search_chapters", "result")
      expect(isWriting()).toBe(writing)
      emit("c", "read_chapter", "call_started")
      expect(isWriting()).toBe(false)
      expect(stages.find(stage => stage.id === "read_context")?.status).toBe("running")
      emit("c", "read_chapter", "result")
      expect(isWriting()).toBe(writing)
      if (writing) expect(stages.filter(stage => stage.status === "running")).toHaveLength(1)
      return { toolCalls: [], roundsUsed: 3, finalText: "回复" }
    }
    await runAiChatSession({
      userMessage, agentConfig: { ...agentConfig, autonomousWriting }, registry: new ToolRegistry(),
      messages: [], callbacks: { onToolEvent, onText: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
      agentRunner: { run },
    })
  })

  it("forwards activity callbacks to AgentRunner", async () => {
    const registry = new ToolRegistry()
    const messages: AgentMessage[] = [{ role: "user", content: "生成第3章" }]
    const agentRunner = {
      run: vi.fn(async () => ({ toolCalls: [], roundsUsed: 1, finalText: "正文" })),
    }
    const callbacks = {
      onText: vi.fn(),
      onToolEvent: vi.fn(),
      onActivityEvent: vi.fn(),
      onDone: vi.fn(),
      onError: vi.fn(),
    }

    await runAiChatSession({
      userMessage: "生成第3章",
      agentConfig,
      registry,
      messages,
      callbacks,
      agentRunner,
    })

    const passedCallbacks = (agentRunner.run.mock.calls[0] as unknown[])[3]
    expect(passedCallbacks).toMatchObject({
      onActivityEvent: callbacks.onActivityEvent,
    })
  })
})
