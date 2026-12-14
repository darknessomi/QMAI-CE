// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ChatPanel } from "./chat-panel"
import { useChatStore } from "@/stores/chat-store"
import { useWikiStore, DEFAULT_NOVEL_CONFIG } from "@/stores/wiki-store"
import { streamChat } from "@/lib/llm-client"
import { classifyTaskIntent } from "@/lib/novel/task-intent-classifier"
import { runPostWriteCheckAI } from "@/lib/agent/plugins/post-write-check-ai"
import { runDraftReviewSkill } from "@/lib/agent/skills/draft-review-skill"
import { readFile, writeFile } from "@/commands/fs"

vi.mock("@/commands/fs", async original => ({
  ...await original<typeof import("@/commands/fs")>(),
  readFile: vi.fn(async () => ""), writeFile: vi.fn(), writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(), fileExists: vi.fn(async () => false), listDirectory: vi.fn(async () => []),
  readMarkdownBatch: vi.fn(async () => []), getFileSize: vi.fn(async () => 0),
}))
vi.mock("@/lib/llm-client", async original => ({
  ...await original<typeof import("@/lib/llm-client")>(), streamChat: vi.fn(),
}))
vi.mock("@/lib/novel/task-intent-classifier", () => ({ classifyTaskIntent: vi.fn() }))
vi.mock("@/lib/agent/plugins/post-write-check-ai", () => ({ runPostWriteCheckAI: vi.fn() }))
vi.mock("@/lib/agent/skills/draft-review-skill", () => ({ runDraftReviewSkill: vi.fn() }))
vi.mock("./chat-shared", () => ({ useSourceFiles: () => [], getLastQueryPages: () => [] }))

const initialWiki = useWikiStore.getState()
const initialChat = useChatStore.getState()
const id = "autonomous-test"
const draft = "# 第2章 渡船改道\n\n" + "船夫向岸上的人挥了挥手，转身把船靠向了东岸。".repeat(5)
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() })
  vi.clearAllMocks()
  useWikiStore.setState({
    novelMode: true, project: { id, name: "渡口", path: "/book" }, aiWorkflowMode: "autonomous",
    aiChatModel: "openai/writer", defaultLlmModel: "openai/planner",
    novelConfig: { ...DEFAULT_NOVEL_CONFIG, defaultLlmModel: "openai/planner", writingWebSearchEnabled: false },
    llmConfig: { ...initialWiki.llmConfig, model: "planner", provider: "openai", apiKey: "test" },
    providerConfigs: { openai: { enabled: true, apiKey: "test", savedModels: ["planner", "writer"].map(
      model => ({ id: model, name: model, model, createdAt: 1 }),
    ) } },
  })
  useChatStore.setState({
    activeConversationId: id, messages: [], runStates: {}, streamingContents: {},
    conversations: [{ id, title: "渡口", createdAt: 1, updatedAt: 1, deAiMode: false }],
  })
  vi.mocked(streamChat).mockImplementation(async (_config, _messages, cb) => {
    cb.onToken(draft)
    cb.onDone()
  })
})

afterEach(() => {
  useWikiStore.setState(initialWiki)
  useChatStore.setState(initialChat)
  vi.unstubAllGlobals()
})

it.each(["autonomous", "discuss"] as const)("从 %s 进入自主写作，正文只由写作模型生成一次", async mode => {
  if (mode === "discuss") {
    useWikiStore.setState({ aiWorkflowMode: "discuss", aiWorkflowModeBeforeDiscuss: "autonomous" })
    useChatStore.setState({ messages: [{
      id: "directions", role: "assistant", content: "可行的走向", timestamp: 1, conversationId: id,
      chapterDiscussProtocol: {
        status: "needs_choice", module: "第2章", judgment: "只剩一艘渡船。",
        directions: ["改道", "靠岸", "迷路"].map((title, index) =>
          ({ id: String(index), storyType: title, title, summary: "船夫决定" + title })),
        preferenceId: "0", preferenceReason: "承接前文",
      },
    }] })
  }
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<ChatPanel />))
    if (mode === "discuss") {
      const card = container.querySelector<HTMLElement>("[data-chapter-discuss-card]")!
      await act(async () => card.querySelector<HTMLButtonElement>('[role="option"]')!.click())
      await act(async () => card.querySelector<HTMLButtonElement>('[aria-label="选定该方向开始写"]')!.click())
    } else {
      const input = container.querySelector<HTMLTextAreaElement>('[aria-label="引用输入框"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "续写第2章")
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="发送消息"]')!.click())
    }
    await act(async () => expect.poll(() => useChatStore.getState().runStates[id]?.status).toBe("idle"))
    expect(streamChat).toHaveBeenCalledOnce()
    const [model, messages, , , options] = vi.mocked(streamChat).mock.calls[0]
    expect(model.model).toBe("writer")
    const prompt = JSON.stringify(messages)
    expect(prompt).toContain("自主写作")
    if (mode === "discuss") expect(prompt).toContain("船夫决定改道")
    expect(prompt).not.toContain("run_chapter_workflow")
    expect(prompt).not.toContain("大纲定位协议")
    expect(JSON.stringify(options?.tools)).toContain("read_chapter")
    expect(JSON.stringify(options?.tools)).not.toContain("web_search")
    expect(classifyTaskIntent).not.toHaveBeenCalled()
    expect(runPostWriteCheckAI).not.toHaveBeenCalled()
    expect(runDraftReviewSkill).not.toHaveBeenCalled()
    expect(useChatStore.getState().messages.at(-1)?.content).toBe(draft)
    expect(writeFile).not.toHaveBeenCalled()
    expect(vi.mocked(readFile).mock.calls.some(([path]) => path.includes("/chapters/"))).toBe(false)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
