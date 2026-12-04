import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { buildSourceHash, normalizeChapterSnapshot } from "./snapshot-format"
import { mapWithConcurrency } from "@/lib/async-pool"
import { prepareSagChapterScope } from "@/lib/sag-search"
import type { ChapterSnapshot } from "./chapter-ingest"
import { CHARACTER_ROLE_TYPES } from "./character-multi-agent"
import { buildMemoryProjection } from "./memory-rebuild"

export interface CharacterRoleEntry {
  name: string
  role: string
}

/**
 * 从角色文件名解析定位：`角色-主角-萧炎.md` → `{ role: "主角", name: "萧炎" }`。
 *
 * 用「以某个已知定位 + `-` 开头」来匹配而不是 `split("-")`：角色名里可能含 `-`
 * （sanitize 未必把它替换掉），按分隔符硬切会把名字截断。
 * 解析不出就返回 null —— 识别不了的条目宁可不进名册，也不要塞一个错定位给模型。
 */
export function parseCharacterRoleFileName(fileName: string): CharacterRoleEntry | null {
  if (!fileName.endsWith(".md")) return null
  const stem = fileName.slice(0, -".md".length)
  if (!stem.startsWith("角色-")) return null
  const rest = stem.slice("角色-".length)
  for (const role of CHARACTER_ROLE_TYPES) {
    if (rest.startsWith(`${role}-`)) {
      const name = rest.slice(role.length + 1).trim()
      return name ? { name, role } : null
    }
  }
  return null
}

export async function loadExtractionHistory(
  projectPath: string, before: number, readableChapters?: ReadonlyMap<number, string>,
): Promise<ChapterSnapshot[]> {
  if (before <= 1) return []
  // 与写作时采用相同的正文权限，草稿和大纲快照均不能成为已发生事实。
  const chapters = readableChapters ?? (await prepareSagChapterScope(projectPath, before)).chapters
  const { loadSnapshot } = await import("./chapter-ingest")
  const sources = [...chapters].filter(([n]) => n > 0 && n < before)
  const history = await mapWithConcurrency(sources, 12, async ([n, path]) => {
    const snapshot = await loadSnapshot(projectPath, n)
    if (snapshot?.formatVersion !== 2) return snapshot
    const content = await readFile(path).catch(() => "")
    if (!content) return null
    if (snapshot.sourceHash === buildSourceHash(content)) return snapshot
    const body = parseFrontmatter(content).body.replace(/\s+/gu, " ")
    const memories = snapshot.memories?.filter(m => body.includes(m.quote.replace(/\s+/gu, " ")))
    // 原稿有变时，只使用仍可在新正文定位的记忆。
    return normalizeChapterSnapshot({ ...snapshot, summary: "", endingHook: "", memories })
  })
  return history.filter((s): s is ChapterSnapshot => !!s && !s.isHistorical && s.sourceType !== "outline")
}

export async function buildEstablishedContextForExtraction(
  projectPath: string,
  chapterNumber: number,
  precedingSnapshots?: readonly ChapterSnapshot[],
): Promise<string> {
  const snapshots = precedingSnapshots ?? await loadExtractionHistory(projectPath, chapterNumber).catch(() => [])
  const history = snapshots.filter(s => s.chapterNumber > 0 && s.chapterNumber < chapterNumber && !s.isHistorical && s.sourceType !== "outline")
    .sort((a, b) => b.chapterNumber - a.chapterNumber)
  if (!history.length) return ""
  const projection = buildMemoryProjection(history)
  const open = projection.foreshadows.items.filter(f => f.status === "planted" || f.status === "advanced")
    .sort((a, b) => Math.max(b.plantedChapter, ...b.advancedChapters) - Math.max(a.plantedChapter, ...a.advancedChapters))
    .map(f => `第${f.plantedChapter}章 ${f.name}：${f.description}`)
  const properties = new Set<string>()
  const facts = history.flatMap(s => s.newCanonFacts.flatMap(text => {
    const fact = s.memories?.find(m => m.text === text && m.field === "newCanonFacts")
    if (fact?.subject && fact.attribute && fact.value) {
      const key = JSON.stringify([fact.subject, fact.attribute])
      if (properties.has(key)) return []
      properties.add(key)
    }
    return [`第${s.chapterNumber}章 ${text}`]
  }))
  const identities = history.flatMap(s => (s.memories ?? []).filter(m => m.subject && m.alias)
    .map(m => `第${s.chapterNumber}章 ${m.subject}：${m.alias}（${m.quote}）`))
  const sections: [string, string[], number][] = [
    ["有原文依据的身份", identities, 350],
    ["尚未回收的伏笔", open, 500],
    ["此前已发生的事实", facts, 620],
  ]
  return sections.map(([label, items, limit]) => {
    if (!items.length) return ""
    return `${label}：${items.join("；")}`.slice(0, limit)
  }).filter(Boolean).join("\n")
}
