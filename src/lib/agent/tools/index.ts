import type { ToolRegistry } from "../registry"
import type { AgentToolEvent } from "../types"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { createReadChapterTool } from "./read-chapter"
import { createReadOutlineTool } from "./read-outline"
import { createReadMemoryTool } from "./read-memory"
import { createReadChatHistoryTool } from "./read-chat-history"
import { createReadOutlineHistoryTool } from "./read-outline-history"
import { createSearchChaptersTool } from "./search-chapters"
import { createListChaptersTool } from "./list-chapters"
import { createListOutlinesTool } from "./list-outlines"
import { createListMemoriesTool } from "./list-memories"
import { createWriteChapterTool } from "./write-chapter"
import { createWriteOutlineNodeTool } from "./write-outline-node"
import { createWriteMemoryTool } from "./write-memory"
import { createApplySkillTool } from "./apply-skill"
  import { createWebSearchTool } from "./web-search"
  import { createReadWebPageTool } from "./read-web-page"
  import { createSummarizeSearchResultsTool } from "./summarize-search-results"
import { createRouteTaskTool } from "./route-task"
import { createLoadContextTool } from "./load-context"
import { createTrimContextTool } from "./trim-context"
import { createRunChapterWorkflowTool, type RunDeepChapterGeneration } from "./run-chapter-workflow"
import type { DeAiSkillConfig } from "@/lib/novel/de-ai-skill-library"
import type { UserSkill } from "@/lib/novel/skill-library"
import type { LlmConfig, SearchApiConfig } from "@/stores/wiki-store"
import type { TaskRouteResult } from "@/lib/novel/task-router"
import type { ContextPack } from "@/lib/novel/context-engine"
import { resolveContextPackTokenBudget } from "@/lib/context-budget"

export interface VirtualToolContext {
  userMessage: string
  projectPath: string
  taskRoute?: TaskRouteResult
  contextPack?: ContextPack
  /** ContextPack token budget; resolved from model window when omitted. */
  tokenBudget?: number
  /** Session model context window in tokens. */
  maxContextSize?: number
}

export interface ToolFactoryOptions {
  wikiPath: string
  getSkillConfig: () => DeAiSkillConfig | null
  getUserSkills?: () => UserSkill[] | null
  getSearchApiConfig?: () => SearchApiConfig | null
  getChatConversations: () => { id: string; title: string; messages: { role: string; content: string }[] }[]
  getOutlineConversations: () => { id: string; title: string; messages: { role: string; content: string }[] }[]
  virtualToolContext?: VirtualToolContext
  draftMode?: boolean
  projectPath?: string
  /** Session model context window in tokens (for trim_context defaults). */
  maxContextSize?: number
  sourceConversationId?: string
  sourceMessageId?: string
  enabledToolNames?: string[]
  disabledTools?: string[]
  llmConfig?: LlmConfig
  /** 章节正文专用模型。Agent 调度可使用默认模型，但正文仍必须使用聊天框模型。自主模式全程使用这个模型。 */
  chapterWritingLlmConfig?: LlmConfig
  aiWorkflowMode?: AiWorkflowMode
  runDeepChapterGeneration?: RunDeepChapterGeneration
  onToolEvent?: (event: AgentToolEvent) => void
  getSelectedSkillsPrompt?: () => string | undefined
  /** 丁-2「文风写作」：本轮临时覆盖的文风预设 id（三态：undefined/null/string）。 */
  getWritingStyleIdOverride?: () => string | null | undefined
  readTextFile?: (path: string) => Promise<string>
}

export function registerAllBuiltInTools(registry: ToolRegistry, options: ToolFactoryOptions): void {
  const autonomous = options.aiWorkflowMode === "autonomous"
  const chaptersDir = `${options.wikiPath}/chapters`
  const memoryDir = `${options.wikiPath}/memory`
  const outlinesDir = `${options.wikiPath}/outlines`
  const disabledTools = new Set(options.disabledTools ?? [])
  if (autonomous) {
    // 对模型隐藏还不够，执行注册表也不得保留接力或写入入口。
    for (const name of ["run_chapter_workflow", "write_chapter", "write_outline_node", "write_memory"]) disabledTools.add(name)
  }
  const enabledToolNames = options.enabledToolNames ? new Set(options.enabledToolNames) : null
  const shouldRegister = (name: string) =>
    !disabledTools.has(name) && (!enabledToolNames || enabledToolNames.has(name))

  if (shouldRegister("read_chapter")) registry.register(createReadChapterTool(chaptersDir, options.readTextFile))
  if (shouldRegister("read_outline")) registry.register(createReadOutlineTool(outlinesDir, options.readTextFile))
  if (shouldRegister("read_memory")) registry.register(createReadMemoryTool(memoryDir, options.readTextFile))
  if (shouldRegister("read_chat_history")) registry.register(createReadChatHistoryTool(options.getChatConversations(), autonomous))
  if (shouldRegister("read_outline_history")) registry.register(createReadOutlineHistoryTool(options.getOutlineConversations(), autonomous ? options.projectPath : undefined))
  if (shouldRegister("search_chapters")) registry.register(createSearchChaptersTool(chaptersDir, options.readTextFile, autonomous))
  if (shouldRegister("list_chapters")) registry.register(createListChaptersTool(chaptersDir))
  if (shouldRegister("list_outlines")) {
    registry.register(
      createListOutlinesTool(outlinesDir, {
        readTextFile: options.readTextFile,
        autonomous,
        getDefaultChapterNumber: () => options.virtualToolContext?.taskRoute?.chapterNumber,
      }),
    )
  }
  if (shouldRegister("list_memories")) registry.register(createListMemoriesTool(memoryDir))
  if (shouldRegister("write_chapter")) {
    registry.register(createWriteChapterTool(chaptersDir, {
      draftMode: options.draftMode,
      projectPath: options.projectPath,
      sourceConversationId: options.sourceConversationId,
      sourceMessageId: options.sourceMessageId,
    }))
  }
  if (shouldRegister("write_outline_node")) registry.register(createWriteOutlineNodeTool(outlinesDir))
  if (shouldRegister("write_memory")) registry.register(createWriteMemoryTool(memoryDir))
  if (shouldRegister("apply_skill")) registry.register(createApplySkillTool(options.getSkillConfig, options.getUserSkills, autonomous))
  if (shouldRegister("web_search")) registry.register(createWebSearchTool(options.getSearchApiConfig))
  if (shouldRegister("read_web_page")) registry.register(createReadWebPageTool())
  if (shouldRegister("summarize_search_results")) registry.register(createSummarizeSearchResultsTool())
  if (
    shouldRegister("run_chapter_workflow") &&
    options.projectPath &&
    (options.chapterWritingLlmConfig || options.llmConfig) &&
    options.aiWorkflowMode &&
    options.runDeepChapterGeneration
  ) {
    registry.register(createRunChapterWorkflowTool({
      projectPath: options.projectPath,
      llmConfig: options.chapterWritingLlmConfig || options.llmConfig!,
      aiWorkflowMode: options.aiWorkflowMode,
      runDeepChapterGeneration: options.runDeepChapterGeneration,
      onToolEvent: options.onToolEvent,
      getSelectedSkillsPrompt: options.getSelectedSkillsPrompt,
      getWritingStyleIdOverride: options.getWritingStyleIdOverride,
    }))
  }

  // 自主模式的意图由写作模型自行判断，上下文工具由 prepareAutonomousWriting 按本轮绑定。
  if (!autonomous && options.virtualToolContext) {
    const vtc = options.virtualToolContext
    if (shouldRegister("route_task")) registry.register(createRouteTaskTool(vtc.userMessage))
    if (vtc.taskRoute && shouldRegister("load_context")) {
      registry.register(createLoadContextTool(vtc.projectPath, vtc.userMessage, vtc.taskRoute))
    }
    if (vtc.contextPack && shouldRegister("trim_context")) {
      const tokenBudget = vtc.tokenBudget
        ?? resolveContextPackTokenBudget({
          maxContextSize: vtc.maxContextSize
            ?? options.maxContextSize
            ?? options.llmConfig?.maxContextSize,
        })
      registry.register(createTrimContextTool(vtc.contextPack, tokenBudget))
    }
  }
}
