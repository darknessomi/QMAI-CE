import { isWritingPersona } from "./persona-skill-types"
/**
 * 本节速记 - 上下文筛选机制
 * 根据本章细纲，从追踪数据中筛选出本节所需的角色状态、伏笔信息和世界观约束
 */

import { matchesPersonaName } from "./persona-skill-context"
import { loadPersonaSkillIndex } from "./persona-skill-store"
import { normalizePersonaName } from "./persona-skill-types"
import { readContextMd } from "./tracking-files"
import { isWritingCharacterState, loadCharacterStates } from "./character-state"
import { hasReadableHistory } from "./ai-exclude-chapters"
import { loadForeshadowingTracker } from "./foreshadowing-tracker"
import {
  selectRelevantCharacterBriefs,
  type OutlineCharacterBrief,
  buildRelevantForeshadowing,
  capOutlineSourcesToBudget,
  loadOutlineDocumentIndex,
} from "./outline-context-index"
import type { ChapterSnapshot } from "./chapter-ingest"
import { buildMemoryProjection } from "./memory-rebuild"
import { chapterOutlineCharacterNames } from "./persona-outline-sync"
import { loadExtractionHistory } from "./extract-established-context"
import {
  collectItemRecords,
  formatItemBriefings,
  selectBriefingItems,
} from "./item-category"

const RELEVANT_FORESHADOWING_MAX_CHARS = 6_000
const RELEVANT_ITEMS_MAX_CHARS = 4_000

/** 一次最多列几件道具，避免「道具清单」把速记挤爆。 */
const MAX_BRIEFING_ITEMS = 20

/**
 * 从细纲文本中提取伏笔相关线索
 */
function extractForeshadowingHints(chapterOutlineContent: string): string[] {
  const hints: string[] = []
  const pattern = /(?:伏笔|铺垫|悬念)[：:]\s*([^\n]+)/gi
  let m: RegExpExecArray | null
  while ((m = pattern.exec(chapterOutlineContent)) !== null) {
    const hint = m[1].trim()
    if (hint) hints.push(hint)
  }
  return hints
}

/**
 * 构建本节速记 Markdown 文本
 *
 * @param projectPath - 项目路径
 * @param chapterNumber - 当前章节号
 * @param chapterOutlineContent - 本章细纲文本内容
 * @returns 本节速记和候选人物小传。组装写作上下文时再与最新的人物档案合并。
 */
export async function buildSectionBriefing(
  projectPath: string,
  chapterNumber: number | undefined,
  chapterOutlineContent: string,
  task = "",
  readable?: ReadonlyMap<number, string>,
  scopedHistory?: ChapterSnapshot[],
): Promise<{ text: string; characterBriefs: OutlineCharacterBrief[] }> {
  const sections: string[] = []
  let characterBriefs: OutlineCharacterBrief[] = []
  const trimmedOutline = chapterOutlineContent.trim()
  const matchingText = [task, trimmedOutline].filter(Boolean).join("\n")

  // ── 1. 提取出场角色并筛选角色状态 ──────────────────
  const characterNames = chapterOutlineCharacterNames(matchingText)
  const history = scopedHistory ?? (chapterNumber ? await loadExtractionHistory(projectPath, chapterNumber, readable).catch(() => []) : [])
  const asOf = history.length ? buildMemoryProjection(history) : undefined
  const visible = (number: number) => (!chapterNumber || number < chapterNumber) && (!readable || readable.has(number))

  if (characterNames.length > 0) {
    const charStore = await loadCharacterStates(projectPath)
    const briefs: string[] = []

    if (charStore || asOf) {
      for (const name of characterNames) {
        const match = charStore?.characters.find(c => c.characterName === name && visible(c.lastUpdatedChapter) && isWritingCharacterState(c))
          ?? asOf?.characters.characters.find(c => c.characterName === name)
        if (match) {
          const parts: string[] = [`**${match.characterName}**`]
          parts.push(match.status || "正常")
          if (match.currentLocation && match.currentLocation !== "未知") {
            parts.push(`（${match.currentLocation}）`)
          }
          if (match.publicImage) {
            parts.push(`——公众形象：${match.publicImage}`)
          }
          briefs.push(`- ${parts.join(" ")}`)
        }
      }
    }

    if (briefs.length > 0) {
      sections.push("### 出场角色状态")
      sections.push(...briefs)
      sections.push("")
    }
  }

  try {
    const [outlineIndex, personas] = await Promise.all([
      loadOutlineDocumentIndex(projectPath),
      loadPersonaSkillIndex(projectPath),
    ])
    const query = normalizePersonaName(matchingText)
    const matchedPeople = personas.skills.filter((meta) => isWritingPersona(meta) && matchesPersonaName(query, [meta.characterName, ...meta.aliases]))
    characterBriefs = await selectRelevantCharacterBriefs(outlineIndex, matchingText, matchedPeople)

    const outlineForeshadowing = capOutlineSourcesToBudget(
      chapterNumber ? buildRelevantForeshadowing(outlineIndex, chapterNumber, matchingText) : "",
      RELEVANT_FORESHADOWING_MAX_CHARS,
    )
    if (outlineForeshadowing) {
      sections.push("### 相关伏笔规划")
      sections.push(outlineForeshadowing)
      sections.push("")
    }
  } catch {}

  if (!chapterNumber) return { text: sections.join("\n").trimEnd(), characterBriefs }

  // ── 2. 筛选相关伏笔 ────────────────────────────────
  const fStore = await loadForeshadowingTracker(projectPath)

  const foreshadowingHints = extractForeshadowingHints(matchingText)

  const byName = new Map(asOf?.foreshadows.items.map(f => [f.name, f]))
  for (const f of fStore.items) {
    if (f.status === "abandoned") { byName.delete(f.name); continue }
    if ([f.plantedChapter, ...f.advancedChapters, ...(f.resolvedChapter ? [f.resolvedChapter] : [])].every(visible)) byName.set(f.name, f)
  }
  const relevantForeshadowing = [...byName.values()].filter((f) => {
    if (f.status === "abandoned") return false
    const sources = [f.plantedChapter, ...f.advancedChapters, ...(f.resolvedChapter ? [f.resolvedChapter] : [])]
    if (sources.some(n => n >= chapterNumber || (readable && !readable.has(n)))) return false
    // 细纲中明确提到了该伏笔的描述
    if ((f.name && matchingText.includes(f.name))
      || (f.description && foreshadowingHints.some(hint => f.description.includes(hint) || hint.includes(f.description.slice(0, 10))))) {
      return true
    }
    // 出场角色与该伏笔关联
    if (f.relatedCharacters && characterNames.some((name) => f.relatedCharacters!.includes(name))) {
      return true
    }
    // 伏笔的埋设/推进/回收在本章
    if (f.plantedChapter === chapterNumber) return true
    if (f.advancedChapters && f.advancedChapters.includes(chapterNumber)) return true
    if (f.resolvedChapter === chapterNumber) return true
    if (f.expectedResolveChapter === chapterNumber) return true
    return false
  })

  if (relevantForeshadowing.length > 0) {
    sections.push("### 相关伏笔")
    for (const f of relevantForeshadowing) {
      const chapterHint =
        f.plantedChapter === chapterNumber
          ? "（本章埋设）"
          : f.advancedChapters?.includes(chapterNumber)
            ? "（本章推进）"
            : f.resolvedChapter === chapterNumber
              ? "（本章回收）"
              : f.expectedResolveChapter === chapterNumber
                ? "（预计本章回收）"
                : ""

      const statusLabel =
        f.status === "resolved" ? "已回收"
        : f.status === "advanced" ? "推进中"
        : f.status === "abandoned" ? "已放弃"
        : "已埋设"

      sections.push(
        `- ${f.description} — 状态：${statusLabel}${chapterHint}` +
        (f.importance ? `，重要度：${f.importance === "high" ? "高" : f.importance === "low" ? "低" : "中"}` : ""),
      )
    }
    sections.push("")
  }

  // ── 2.5 相关道具 ────────────────────────────────────
  // 这是物品**唯一**能进入写作提示词的通道。
  //
  // 在修这里之前，物品是只写不读的：`ContextPack` 里没有物品字段、
  // `DATA_SOURCE_CATEGORY_MAP` 里没有 items、检索式里也没有物品语义
  // （段标题写着 `## 相关地点/组织/物品`，检索式却是 `"setting 设定 location 地点"`，
  // 图谱分支又只返回邻居且正文被 frontmatter 吃掉）。也就是说，无论分类做得多细，
  // 不修这条通路就一件道具都读不到 —— 这正是本小节存在的理由。
  //
  // 挂在「本节速记」而不是新增数据源：`sectionBriefing` 的 FIELD_PRIORITY = 0，
  // 是最后才被裁剪的字段，等于保底通道；而新增数据源还要改
  // `context-hub/source-paths.ts` 的依赖前缀，否则缓存会永久陈旧。
  // 巧合的是 `sectionBriefing` 的依赖前缀**本来就含 `.qmai/novel/snapshots/`**，
  // 且它已在 TASK_SCOPED_SOURCES 里，故新读快照不需要动缓存接线。
  const itemBriefings = selectBriefingItems(
    collectItemRecords(history),
    { characterNames, matchingText, limit: MAX_BRIEFING_ITEMS },
  )
  if (itemBriefings.length > 0) {
    const rendered = capOutlineSourcesToBudget(
      formatItemBriefings(itemBriefings).join("\n"),
      RELEVANT_ITEMS_MAX_CHARS,
    )
    if (rendered) {
      sections.push("### 相关道具")
      sections.push(rendered)
      sections.push("")
    }
  }

  // ── 3. 加载世界观约束 ──────────────────────────────
  const progress = await readContextMd(projectPath)
  if (progress && progress.lastCompletedChapter < chapterNumber && (!readable || hasReadableHistory(progress.lastCompletedChapter, readable))) {
    const constraints: string[] = []
    if (progress.currentArc && progress.currentArc !== "尚未开始") {
      constraints.push(`当前剧情阶段：${progress.currentArc}`)
    }
    if (progress.relationshipStatus) {
      constraints.push(`当前关系状态：${progress.relationshipStatus}`)
    }
    if (constraints.length > 0) {
      sections.push("### 世界观约束")
      for (const c of constraints) {
        sections.push(`- ${c}`)
      }
      sections.push("")
    }
  }

  return { text: sections.join("\n").trimEnd(), characterBriefs }
}
