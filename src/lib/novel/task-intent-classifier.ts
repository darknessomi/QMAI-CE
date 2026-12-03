import { hasUsableLlm } from "@/lib/has-usable-llm"
import { streamChat, type ChatMessage, type StreamCallbacks } from "@/lib/llm-client"
import type { RequestOverrides } from "@/lib/llm-providers"
import { parseLlmJsonObject } from "@/lib/novel/book-analysis/llm-json"
import { resolveModelConfig } from "@/lib/novel/model-resolver"
import { withReasoningDisabled } from "@/lib/reasoning-retry"
import { throwIfAborted } from "@/lib/user-abort"
import type { DisplayMessage } from "@/stores/chat-store"
import { useWikiStore, type LlmConfig } from "@/stores/wiki-store"
import type { NovelTaskIntent } from "./task-router"
import { getWritingDecisionConfig, scoreWritingPredicates } from "./writing-decisions"

const CLASSIFIER_INPUT_CAP = 4000
const CLASSIFIER_MAX_TOKENS = 80
const MIN_INTENT_SCORE = 0.8
const MIN_INTENT_LEAD = 0.15
const intentDefinitions = {
  write_chapter: ["写新章节", "从头创作指定章节的正文。明确要求接着已有正文往下写时归续写。"],
  continue_chapter: ["续写章节", "从已有段落或上一章的结尾继续创作。"],
  rewrite_chapter: ["改写章节", "按新要求重写已有内容，涉及情节、视角、结构或表达方式的重新组织。"],
  polish_chapter: ["润色章节", "保留既有情节和结构，只调整措辞、句子或行文流畅度。"],
  review_chapter: ["审稿", "评价章节质量并指出问题。仅核对设定、人设、时间等一致性时归连贯性检查。"],
  lint_chapter: ["连贯性检查", "专门核对既有内容是否前后矛盾、衔接错误或超出人物所知。"],
  generate_outline: ["生成大纲", "产出或调整总纲、卷纲、章纲等情节规划。只要求按纲写正文时归写作。"],
  search_plot: ["在本书内检索剧情，不是公网搜索", "查某段情节、事件或原文。明确查询人物、伏笔、时间线或设定时归对应专类。"],
  extract_memory: ["章节摄取", "从章节正文抽取摘要、人物、事件等结构化记忆。"],
  character_query: ["查询本书人物", "询问人物的身份、关系、经历或当前状态。"],
  foreshadowing_query: ["查询本书伏笔", "询问线索的埋设、推进或回收情况。"],
  timeline_query: ["查询本书时间线", "询问事件发生的日期、顺序或时间跨度。"],
  setting_query: ["查询本书设定", "询问书中已有的世界规则、地点、物品、组织等设定。"],
  general_chat: ["与本书任务无关的闲聊", "当前要求不涉及本书的创作、编辑、资料或检索任务。"],
} satisfies Record<NovelTaskIntent, [string, string]>

const intents = Object.entries(intentDefinitions)
const intentPredicates = intents.map(([, [label, criterion]]) =>
  `用户当前请求的首要任务是「${label}」吗？${criterion}上轮对话只用于解释当前消息里的指代。`,
)

export const TASK_INTENT_CLASSIFIER_SYSTEM = [
  "你是小说写作任务意图分类器。只输出一个 JSON 对象，不要解释，不要使用 Markdown。",
  '格式：{"intent":"<意图>","confidence":0到1之间的小数}',
  "confidence 是你对这次判断的把握，由你估计，不要套固定公式。",
  "intent 只能是下面之一：",
  ...intents.map(([intent, [label]]) => `${intent}（${label}）`),
  "判断规则：",
  "- 换一种说法的写作、续写、改写、润色、审稿，仍选对应写作意图，不要因为措辞不在常见词表里就判成 general_chat。",
  "- 查本书伏笔、人物、设定、时间线、剧情是对应的 query 或 search_plot。这些是库内问题，不是公网搜索。",
  "- 消息里出现「搜索」「最新」「查一下」不能单独决定意图。",
  "- 只有与当前小说任务无关的闲聊才是 general_chat。",
  "- 不要输出章节号；章节号由程序另行解析。",
].join("\n")

export interface TaskIntentClassification {
  intent: string
  confidence: number
}

type StreamChatFn = (
  config: LlmConfig,
  messages: ChatMessage[],
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  requestOverrides?: RequestOverrides,
) => Promise<void>

export interface ClassifyTaskIntentInput {
  userInput: string
  history?: ReadonlyArray<Pick<DisplayMessage, "role" | "content" | "chapterDiscussProtocol">>
  llmConfig?: LlmConfig
  signal?: AbortSignal
  streamChat?: StreamChatFn
}

export function parseTaskIntentClassification(raw: string): TaskIntentClassification | null {
  const record = parseLlmJsonObject(raw)
  if (!record) return null
  const intent = String(record.intent ?? "").trim()
  if (!intent) return null
  const confidence = typeof record.confidence === "number"
    ? record.confidence
    : Number(record.confidence)
  if (!Number.isFinite(confidence)) return null
  return { intent, confidence }
}

export async function classifyTaskIntent(
  input: ClassifyTaskIntentInput,
): Promise<TaskIntentClassification | null> {
  throwIfAborted(input.signal)
  const text = input.userInput.trim()
  if (!text) return null
  const currentRequest = text.slice(0, CLASSIFIER_INPUT_CAP)
  const jev = getWritingDecisionConfig()
  if (jev) {
    const previousTurn = input.history
      ?.filter(message => message.role === "user" || message.role === "assistant")
      .slice(-2)
      .map(({ role, content, chapterDiscussProtocol }) => ({
        role,
        content: content.slice(-800),
        directions: chapterDiscussProtocol?.directions.map(({ title, summary }) => ({ title, summary: summary.slice(0, 120) })),
      }))
    const scores = await scoreWritingPredicates(jev, { currentRequest, previousTurn }, intentPredicates, input.signal)
    throwIfAborted(input.signal)
    if (scores) {
      const [first, second] = intents.map(([intent], i) => ({ intent, confidence: scores[i] }))
        .sort((a, b) => b.confidence - a.confidence)
      if (first.confidence >= MIN_INTENT_SCORE && first.confidence - second.confidence >= MIN_INTENT_LEAD) {
        return first
      }
    }
  }

  const llmConfig = resolveClassifierConfig(input.llmConfig)
  if (!llmConfig) return null

  try {
    const raw = await completeClassifierText(
      input.streamChat ?? streamChat,
      llmConfig,
      [
        { role: "system", content: TASK_INTENT_CLASSIFIER_SYSTEM },
        { role: "user", content: currentRequest },
      ],
      input.signal,
    )
    throwIfAborted(input.signal)
    return parseTaskIntentClassification(raw)
  } catch {
    throwIfAborted(input.signal)
    return null
  }
}

function resolveClassifierConfig(explicit?: LlmConfig): LlmConfig | null {
  const state = useWikiStore.getState()
  const providerConfigs = state.providerConfigs ?? {}
  if (explicit) return hasUsableLlm(explicit, providerConfigs) ? explicit : null

  const target = typeof state.aiChatModel === "string" ? state.aiChatModel.trim() : ""
  const resolved = target
    ? resolveModelConfig(target, state.llmConfig, providerConfigs)
    : state.llmConfig
  return hasUsableLlm(resolved, providerConfigs) ? resolved : null
}

async function completeClassifierText(
  stream: StreamChatFn,
  llmConfig: LlmConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<string> {
  let result = ""
  const failures: Error[] = []
  await stream(
    llmConfig,
    messages,
    {
      onToken: (token) => { result += token },
      onDone: () => {},
      onError: (error) => { failures.push(error) },
    },
    signal,
    withReasoningDisabled({
      max_tokens: CLASSIFIER_MAX_TOKENS,
      temperature: 0,
      toolChoice: "none",
      skipUserMemory: true,
    }),
  )
  const text = result.trim()
  if (!text && failures.length > 0) throw failures[0]
  return text
}
