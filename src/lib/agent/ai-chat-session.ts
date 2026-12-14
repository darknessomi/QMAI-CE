import { AgentRunner } from "./runner"
import type { ToolRegistry } from "./registry"
import type { AgentConfig, AgentMessage, AgentRunCallbacks, AgentRunRecord } from "./types"
import { scopeAgentConfigTools } from "./tool-scope"

interface RunAiChatSessionCallbacks {
  onText: (chunk: string) => void
  onReasoningToken?: (chunk: string) => void
  onToolEvent?: AgentRunCallbacks["onToolEvent"]
  onActivityEvent?: AgentRunCallbacks["onActivityEvent"]
  onFinalContent?: AgentRunCallbacks["onFinalContent"]
  onUsage?: AgentRunCallbacks["onUsage"]
  onUserMemoryDecision?: AgentRunCallbacks["onUserMemoryDecision"]
  onDone: () => void
  onError: (error: Error) => void
}

interface RunAiChatSessionInput {
  userMessage: string
  projectPath?: string
  agentConfig: AgentConfig
  registry: ToolRegistry
  messages: AgentMessage[]
  callbacks: RunAiChatSessionCallbacks
  enabledToolNames?: string[] | null
  signal?: AbortSignal
  agentRunner?: Pick<AgentRunner, "run">
}

// 只用于进度文案，不参与任务路由。自主模式也能答疑，提到章号不代表要求写稿。
function isDraftRequest(message: string): boolean {
  const clauses = message.replace(/\s+/g, "").split(/[，,。！!；;：:]/)
  const command = /^(?:请|帮我|继续|直接|按章纲|根据章纲)*(?:编写|撰写|续写|生成|改写|扩写|重写|创作|润色|写)/
  const chapter = /^(?:第?[一二三四五六七八九十百千万零〇两\d]+章|下[一1]?章|这章|本章)(?:的?正文|草稿|初稿)?$/
  return clauses.some(clause => {
    const verb = clause.match(command)
    if (!verb) return false
    const target = clause.slice(verb[0].length)
    return chapter.test(target) || /^(?:章节)?(?:正文|草稿|初稿)$/.test(target)
  })
}

function sessionToolHandler(input: RunAiChatSessionInput): AgentRunCallbacks["onToolEvent"] {
  const { onToolEvent } = input.callbacks
  if (!onToolEvent || !input.agentConfig.autonomousWriting || !isDraftRequest(input.userMessage)) return onToolEvent

  // 原生工具可能并行执行，等待所有结果后才把进度交还写作模型。
  const pending = new Set<string>()
  return event => {
    if (event.type === "call_started" || event.type === "approval_required") pending.add(event.callId)
    else pending.delete(event.callId)
    const drafting = pending.size === 0 && event.type === "result" && !input.signal?.aborted
    onToolEvent({ ...event, autonomousPhase: drafting ? "draft" : "tools" })
  }
}

export async function runAiChatSession(input: RunAiChatSessionInput): Promise<AgentRunRecord> {
  const runner = input.agentRunner ?? new AgentRunner()
  const scopedAgentConfig = scopeAgentConfigTools(input.agentConfig, input.enabledToolNames)

  return runner.run(
    {
      ...scopedAgentConfig,
      projectPath: input.projectPath ?? scopedAgentConfig.projectPath,
      taskGoal: input.userMessage,
      requestOverrides: scopedAgentConfig.requestOverrides,
    },
    input.registry,
    input.messages,
    {
      onText: input.callbacks.onText,
      onReasoningToken: input.callbacks.onReasoningToken,
      onToolCall: () => {},
      onToolResult: () => {},
      onToolError: () => {},
      onToolEvent: sessionToolHandler(input),
      onActivityEvent: input.callbacks.onActivityEvent,
      onFinalContent: input.callbacks.onFinalContent,
      onUsage: input.callbacks.onUsage,
      onUserMemoryDecision: input.callbacks.onUserMemoryDecision,
      onDone: input.callbacks.onDone,
      onError: input.callbacks.onError,
    },
    input.signal,
  )
}
