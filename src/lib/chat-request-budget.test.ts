import { describe, expect, it } from "vitest"
import type { ChatMessage } from "./llm-client"
import {
  estimateChatMessagesTokens,
  estimateRequestScaffoldTokens,
  trimChatMessagesToBudget,
  trimChatMessagesToTokenBudget,
} from "./chat-request-budget"
import { LlmContextBudgetError } from "./context-budget"

function text(length: number, char = "x"): string {
  return char.repeat(length)
}

function totalTextLength(messages: ChatMessage[]): number {
  return messages.reduce((sum, message) => {
    if (typeof message.content === "string") return sum + message.content.length
    return sum + message.content.reduce((inner, block) => inner + (block.type === "text" ? block.text.length : 0), 0)
  }, 0)
}

describe("trimChatMessagesToBudget", () => {
  it("keeps the system prompt and latest user request while dropping oldest long history first", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(1_000, "s") },
      { role: "user", content: "write chapter 39" },
      { role: "assistant", content: text(5_000, "a") },
      { role: "user", content: "write chapter 40" },
      { role: "assistant", content: text(5_000, "b") },
      { role: "user", content: "continue next chapter" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 6_200)

    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(6_200)
    expect(trimmed).not.toContain(messages[1])
    expect(trimmed).not.toContain(messages[2])
    expect(trimmed).toContain(messages[4])
  })

  it("truncates oversized assistant history instead of dropping the current request", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(500, "s") },
      { role: "assistant", content: text(10_000, "a") },
      { role: "user", content: "continue next chapter" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 2_000)

    expect(trimmed[0]).toBe(messages[0])
    expect(trimmed[trimmed.length - 1]).toBe(messages[messages.length - 1])
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(2_000)
    expect(String(trimmed[1]?.content)).toContain("[history truncated]")
  })

  it("hard-caps an oversized current user request while preserving its head and tail", () => {
    const current = `任务目标：续写正文。${text(8_000, "中")}结尾限制：不要改变人物关系。`
    const trimmed = trimChatMessagesToBudget([
      { role: "system", content: text(500, "s") },
      { role: "user", content: current },
    ], 2_000)

    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(2_000)
    expect(String(trimmed.at(-1)?.content)).toContain("任务目标")
    expect(String(trimmed.at(-1)?.content)).toContain("不要改变人物关系")
    expect(String(trimmed.at(-1)?.content)).toContain("内容已压缩")
  })

  it("drops assistant tool call and its tool results as one group", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(200, "s") },
      { role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", content: text(4_000, "t"), tool_call_id: "call-1", name: "read" },
      { role: "user", content: "继续完成任务" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 800)

    expect(trimmed.some((message) => message.tool_call_id === "call-1")).toBe(false)
    expect(trimmed.some((message) => message.tool_calls?.some((call) => call.id === "call-1"))).toBe(false)
    expect(trimmed.at(-1)?.content).toBe("继续完成任务")
  })

  it("keeps the latest assistant tool call paired with a trailing tool result", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(200, "s") },
      { role: "user", content: "分析当前章节" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-latest", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", content: text(4_000, "t"), tool_call_id: "call-latest", name: "read" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 800)

    expect(trimmed.some((message) => message.tool_calls?.some((call) => call.id === "call-latest"))).toBe(true)
    expect(trimmed.some((message) => message.tool_call_id === "call-latest")).toBe(true)
    expect(trimmed.some((message) => message.role === "user" && message.content === "分析当前章节")).toBe(true)
    expect(totalTextLength(trimmed)).toBeLessThanOrEqual(800)
  })

  it("counts large tool-call arguments when removing old tool protocol groups", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: text(100, "s") },
      { role: "user", content: "旧任务" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call-old",
          type: "function",
          function: { name: "write", arguments: JSON.stringify({ content: text(3_000, "a") }) },
        }],
      },
      { role: "tool", content: "写入完成", tool_call_id: "call-old", name: "write" },
      { role: "user", content: "现在只回答新的问题" },
    ]

    const trimmed = trimChatMessagesToBudget(messages, 500)

    expect(trimmed.some((message) => message.tool_calls?.some((call) => call.id === "call-old"))).toBe(false)
    expect(trimmed.some((message) => message.tool_call_id === "call-old")).toBe(false)
    expect(trimmed.at(-1)?.content).toBe("现在只回答新的问题")
  })
})

describe("trimChatMessagesToTokenBudget", () => {
  it("按字符或 token 压缩图文请求时保留可容纳的整张图与任务说明", () => {
    const largeImage = { type: "image" as const, mediaType: "image/png", dataBase64: text(1_600, "A") }
    const thumbnail = { type: "image" as const, mediaType: "image/png", dataBase64: "AAECAw==" }
    const instruction = { type: "text" as const, text: "按照封面缩略图整理描述。" }
    const messages: ChatMessage[] = [{ role: "user", content: [instruction, largeImage, thumbnail] }]
    const trimmedByChars = trimChatMessagesToBudget(messages, 90)
    const trimmedByTokens = trimChatMessagesToTokenBudget(messages, 90)
    expect(trimmedByChars[0].content).toEqual([instruction, thumbnail])
    expect(trimmedByTokens[0].content).toEqual([instruction, thumbnail])
    expect(estimateChatMessagesTokens(trimmedByTokens)).toBeLessThanOrEqual(90)
    expect(messages[0].content).toHaveLength(3)
  })

  it("保留最后一组工具调用 ID 与结果，缩减超出预算的参数", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "核对渡口资料" },
      {
        role: "assistant", content: "",
        tool_calls: [{
          id: "read-latest", type: "function",
          function: { name: "read_outline", arguments: JSON.stringify({ title: "资料".repeat(1_000) }) },
        }],
      },
      { role: "tool", content: "夜间停止渡运。", tool_call_id: "read-latest", name: "read_outline" },
    ]
    const trimmed = trimChatMessagesToTokenBudget(messages, 120)
    expect(trimmed).toEqual([
      messages[0],
      expect.objectContaining({ tool_calls: [
        { id: "read-latest", type: "function", function: { name: "read_outline", arguments: "{}" } },
      ] }),
      messages[2],
    ])
    expect(estimateChatMessagesTokens(trimmed)).toBeLessThanOrEqual(120)
  })

  it("保留 Responses 原始推理载荷，预算低于不可拆载荷时报告错误", () => {
    const replay: ChatMessage = {
      role: "assistant", content: "后续答复",
      responsesOutput: [{ type: "reasoning", id: "fixture-reasoning", encrypted_content: "AaBb".repeat(100), summary: [] }],
    }
    const messages: ChatMessage[] = [
      { role: "system", content: "请沿用项目要求。".repeat(200) },
      { role: "user", content: "继续整理人物设定" },
      replay,
    ]
    const immutableBudget = estimateChatMessagesTokens([replay])
    const trimmed = trimChatMessagesToTokenBudget(messages, immutableBudget + 40)
    expect(trimmed.at(-1)).toBe(replay)
    expect(trimmed[0].content).toContain("项目要求")
    expect(trimmed[1].content).toBe("继续整理人物设定")
    expect(() => trimChatMessagesToTokenBudget(messages, immutableBudget - 1)).toThrow(LlmContextBudgetError)
  })

  it("uses CJK-aware estimation for Chinese, English, and mixed content", () => {
    const chinese = [{ role: "user" as const, content: "中".repeat(100) }]
    const english = [{ role: "user" as const, content: "a".repeat(100) }]
    const mixed = [{ role: "user" as const, content: `${"中".repeat(50)}${"a".repeat(100)}` }]
    expect(estimateChatMessagesTokens(chinese)).toBeGreaterThan(estimateChatMessagesTokens(english))
    expect(estimateChatMessagesTokens(mixed)).toBeGreaterThan(estimateChatMessagesTokens(english))
    expect(estimateChatMessagesTokens(mixed)).toBeLessThan(estimateChatMessagesTokens(chinese))
  })

  it("counts tool schema as request scaffold", () => {
    const small = estimateRequestScaffoldTokens([{ type: "function", function: { name: "read" } }])
    const large = estimateRequestScaffoldTokens([{
      type: "function",
      function: {
        name: "read",
        description: "读取资料".repeat(100),
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    }])
    expect(small).toBeGreaterThan(0)
    expect(large).toBeGreaterThan(small)
  })

  it("drops old tool protocol groups and preserves non-empty system/current user content", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: `系统约束：${"规则".repeat(500)}` },
      { role: "assistant", content: "", tool_calls: [{ id: "old", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", content: "旧结果".repeat(1_000), tool_call_id: "old", name: "read" },
      { role: "user", content: `任务目标：${"正文".repeat(1_000)}结尾限制：保持人物关系。` },
    ]
    const trimmed = trimChatMessagesToTokenBudget(messages, 500)
    expect(estimateChatMessagesTokens(trimmed)).toBeLessThanOrEqual(500)
    expect(trimmed.some((message) => message.tool_call_id === "old")).toBe(false)
    expect(String(trimmed[0]?.content).trim()).not.toBe("")
    expect(String(trimmed.at(-1)?.content)).toContain("任务目标")
    expect(String(trimmed.at(-1)?.content)).toContain("保持人物关系")
  })

  it("fails explicitly instead of emptying protected messages", () => {
    expect(() => trimChatMessagesToTokenBudget([
      { role: "system", content: "必须遵守约束" },
      { role: "user", content: "生成第一卷完整大纲" },
    ], 5)).toThrow(LlmContextBudgetError)
  })

  it("compresses the same input whether or not a mid-conversation system exists", () => {
    // AgentRunner pushes a required-tool system message into the middle of the
    // history. It is droppable history, so validating the survivors against the
    // original system list by position misaligned and rejected a trim that had
    // actually succeeded.
    const leading: ChatMessage = { role: "system", content: `系统约束：${"规则".repeat(500)}` }
    const history: ChatMessage[] = [
      { role: "user", content: "早前请求".repeat(200) },
      { role: "assistant", content: "早前回复".repeat(200) },
    ]
    const current: ChatMessage = {
      role: "user",
      content: `任务目标：${"正文".repeat(1_000)}结尾限制：保持人物关系。`,
    }
    const withoutMidSystem = trimChatMessagesToTokenBudget([leading, ...history, current], 500)
    const withMidSystem = trimChatMessagesToTokenBudget([
      leading,
      ...history,
      { role: "system", content: "本轮必须调用 read_chapter。" },
      current,
    ], 500)

    expect(estimateChatMessagesTokens(withMidSystem)).toBeLessThanOrEqual(500)
    expect(String(withMidSystem[0]?.content).trim()).not.toBe("")
    expect(String(withMidSystem.at(-1)?.content)).toContain("任务目标")
    expect(withMidSystem.map((message) => message.role))
      .toEqual(withoutMidSystem.map((message) => message.role))
  })
})
