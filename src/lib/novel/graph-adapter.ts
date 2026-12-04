import type { ChapterSnapshot } from "./chapter-ingest"
import type { WikiUpdateEntry } from "./chapter-ingest-output"
import { memoryRelations } from "./chapter-memory-records"

interface NovelGraphNode {
  id: string
  label: string
  type: NovelNodeType
}

interface NovelGraphEdge {
  source: string
  target: string
  relation: string
  confidence?: number
}

export type NovelNodeType =
  | "character"
  | "location"
  | "organization"
  | "item"
  | "event"
  | "chapter"
  | "outline"
  | "foreshadowing"
  | "secret"
  | "conflict"
  | "timeline-point"
  | "canon-rule"
  | "concept"

function uniqueNonEmpty(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

function normalizeCharacterAliases(snapshot: ChapterSnapshot): Record<string, string[]> | undefined {
  if (!snapshot.characterAliases) return undefined

  const normalizedEntries = Object.entries(snapshot.characterAliases)
    .map(([canonical, aliases]) => {
      const cleanCanonical = canonical.trim()
      if (!cleanCanonical) return null
      return [cleanCanonical, uniqueNonEmpty(aliases).filter((alias) => alias !== cleanCanonical)] as const
    })
    .filter((entry): entry is readonly [string, string[]] => Boolean(entry))

  if (normalizedEntries.length === 0) return undefined
  return Object.fromEntries(normalizedEntries)
}

function characterCanonicalMap(snapshot: ChapterSnapshot): Map<string, string> {
  const aliasMap = new Map<string, string>()
  const aliases = normalizeCharacterAliases(snapshot)
  if (!aliases) return aliasMap

  for (const [canonical, names] of Object.entries(aliases)) {
    aliasMap.set(canonical, canonical)
    for (const alias of names) {
      aliasMap.set(alias, canonical)
    }
  }

  return aliasMap
}

function getCanonicalCharacterName(snapshot: ChapterSnapshot, name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return trimmed
  return characterCanonicalMap(snapshot).get(trimmed) ?? trimmed
}

export function getCharacterNamesForMatching(snapshot: ChapterSnapshot, canonicalName: string): string[] {
  const canonical = getCanonicalCharacterName(snapshot, canonicalName)
  const aliases = normalizeCharacterAliases(snapshot)?.[canonical] ?? []
  return uniqueNonEmpty([canonical, ...aliases])
}

export function canonicalizeGraphNodeId(snapshot: ChapterSnapshot, raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return trimmed

  const index = trimmed.indexOf(":")
  if (index >= 0) {
    const prefix = trimmed.slice(0, index)
    const label = trimmed.slice(index + 1)
    if (prefix.toLowerCase() === "character") {
      return `character:${getCanonicalCharacterName(snapshot, label)}`
    }
    return trimmed
  }

  const canonical = getCanonicalCharacterName(snapshot, trimmed)
  return canonical !== trimmed ? `character:${canonical}` : trimmed
}

export function canonicalizeSnapshotCharacters(snapshot: ChapterSnapshot): ChapterSnapshot {
  if (snapshot.formatVersion === 2) return snapshot
  const aliases = normalizeCharacterAliases(snapshot)
  if (!aliases) return snapshot

  const canonicalCharacters = uniqueNonEmpty([
    ...snapshot.characters.map((name) => getCanonicalCharacterName(snapshot, name)),
    ...Object.keys(aliases),
  ])

  const characterDetails = snapshot.characterDetails
    ? Object.entries(snapshot.characterDetails).reduce<Record<string, NonNullable<ChapterSnapshot["characterDetails"]>[string]>>((result, [name, detail]) => {
        const canonical = getCanonicalCharacterName(snapshot, name)
        result[canonical] = { ...(result[canonical] ?? {}), ...detail }
        return result
      }, {})
    : undefined

  return {
    ...snapshot,
    characters: canonicalCharacters,
    characterAliases: aliases,
    characterDetails,
    graphNodes: uniqueNonEmpty(snapshot.graphNodes.map((node) => canonicalizeGraphNodeId(snapshot, node))),
  }
}

export const NOVEL_RELATION_LABELS: Record<string, string> = {
  APPEARS_IN: "出场于",
  HAPPENS_IN: "发生于",
  BELONGS_TO: "属于",
  HAS_ITEM: "持有",
  ENEMY_OF: "敌对",
  ALLY_OF: "合作",
  SUSPECTS: "怀疑",
  HIDES_FROM: "隐瞒",
  KNOWS: "知道",
  DOES_NOT_KNOW: "不知道",
  ADVANCES_FORESHADOWING: "推进伏笔",
  RESOLVES_FORESHADOWING: "回收伏笔",
  CREATES_FORESHADOWING: "新增伏笔",
  CAUSES: "导致",
  REVEALS: "揭示",
  AFFECTS: "影响",
  LOCATED_AT: "位于",
}

/** 只把记忆中有方向和原文依据的关系显示为边。 */
export function chapterMemoryGraph(snapshot: ChapterSnapshot) {
  const nodes = new Map<string, NovelGraphNode & { evidence: string }>()
  const edges: (NovelGraphEdge & { evidence: string })[] = []
  function add(label: string, type: NovelNodeType, evidence: string) {
    const id = `${type}:${label}`
    nodes.set(id, { id, label, type, evidence })
    return id
  }
  for (const m of snapshot.memories ?? []) {
    if (!m.subject || !m.quote) continue
    const subjectType = m.holder ? "item" : m.leader ? "organization"
      : ["characterStateChanges", "knowledgeChanges", "relationshipChanges"].includes(m.field) ? "character" : "concept"
    for (const edge of memoryRelations([m])) {
      const author = add(edge.subject, edge.subject === m.subject ? subjectType : "character", m.quote)
      const targetType = edge.target === m.subject ? subjectType : m.field === "relationshipChanges" ? "character" : "concept"
      edges.push({ source: author, target: add(edge.target, targetType, m.quote), relation: normalizeGraphEdgeRelation(edge.relation), evidence: m.quote })
    }
  }
  return { nodes: [...nodes.values()], edges }
}

export function snapshotToGraphNodes(snapshot: ChapterSnapshot): NovelGraphNode[] {
  if (snapshot.formatVersion === 2) return chapterMemoryGraph(snapshot).nodes
  const canonicalSnapshot = canonicalizeSnapshotCharacters(snapshot)
  const nodes: NovelGraphNode[] = []

  canonicalSnapshot.characters.forEach(name => {
    nodes.push({ id: `character:${name}`, label: name, type: "character" })
  })
  canonicalSnapshot.locations.forEach(name => {
    nodes.push({ id: `location:${name}`, label: name, type: "location" })
  })
  canonicalSnapshot.organizations.forEach(name => {
    nodes.push({ id: `organization:${name}`, label: name, type: "organization" })
  })
  canonicalSnapshot.items.forEach(name => {
    nodes.push({ id: `item:${name}`, label: name, type: "item" })
  })
  canonicalSnapshot.events.forEach(name => {
    nodes.push({ id: `event:${name}`, label: name, type: "event" })
  })

  nodes.push({
    id: `chapter:${canonicalSnapshot.chapterNumber}`,
    label: `第${canonicalSnapshot.chapterNumber}章`,
    type: "chapter",
  })

  return nodes
}

function stripGraphEdgeDecoration(raw: string): string {
  return raw.trim().replace(/[（(][^()（）]*[)）]\s*$/u, "").trim()
}

function normalizeGraphEdgeNodeId(raw: string, nodeIdsByLabel: Map<string, string>): string {
  const candidates = Array.from(new Set([
    raw.trim(),
    stripGraphEdgeDecoration(raw),
  ].filter(Boolean)))

  for (const candidate of candidates) {
    if (nodeIdsByLabel.has(candidate)) return nodeIdsByLabel.get(candidate)!
    if (/^[a-z-]+:/i.test(candidate)) return candidate
  }

  return candidates[candidates.length - 1] ?? raw.trim()
}

function normalizeGraphEdgeRelation(raw: string): string {
  const relation = raw.trim()
  if (!relation) return "AFFECTS"

  const relationType = relation.toUpperCase()
  if (NOVEL_RELATION_LABELS[relationType]) return relationType

  for (const [type, label] of Object.entries(NOVEL_RELATION_LABELS)) {
    if (label === relation) return type
  }

  return relation
}

export function snapshotToGraphEdges(snapshot: ChapterSnapshot): NovelGraphEdge[] {
  if (snapshot.formatVersion === 2) return chapterMemoryGraph(snapshot).edges
  const canonicalSnapshot = canonicalizeSnapshotCharacters(snapshot)
  const edges: NovelGraphEdge[] = []
  const chapterId = `chapter:${canonicalSnapshot.chapterNumber}`
  const nodeIdsByLabel = new Map<string, string>()
  for (const node of snapshotToGraphNodes(canonicalSnapshot)) {
    nodeIdsByLabel.set(node.id, node.id)
    nodeIdsByLabel.set(node.label, node.id)
    if (node.type === "character") {
      for (const alias of getCharacterNamesForMatching(canonicalSnapshot, node.label)) {
        nodeIdsByLabel.set(alias, node.id)
        nodeIdsByLabel.set(`character:${alias}`, node.id)
      }
    }
  }

  canonicalSnapshot.characters.forEach(name => {
    edges.push({ source: `character:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })
  canonicalSnapshot.locations.forEach(name => {
    edges.push({ source: chapterId, target: `location:${name}`, relation: "HAPPENS_IN" })
  })
  canonicalSnapshot.organizations.forEach(name => {
    edges.push({ source: `organization:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })
  canonicalSnapshot.items.forEach(name => {
    edges.push({ source: `item:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })

  const pushRelationEdge = (edge: string) => {
    const parts = edge.split("->")
    if (parts.length !== 3) return
    const source = normalizeGraphEdgeNodeId(parts[0], nodeIdsByLabel)
    const target = normalizeGraphEdgeNodeId(parts[2], nodeIdsByLabel)
    const relation = normalizeGraphEdgeRelation(parts[1])
    if (!source || !target) return
    edges.push({ source, target, relation })
  }

  canonicalSnapshot.graphEdges.forEach(pushRelationEdge)
  /*
   * `relationshipChanges` 也是同一套 `A->REL->B` 格式，但过去只有 `graphEdges`
   * 会变成图谱边。模型经常把人物关系写在前者、后者留空 —— 于是「主角和谁有关系」
   * 在图谱上整条缺失，而记忆中心的 relationshipSummary 里明明有。
   * 两处都收，最后按 (source, relation, target) 去重。
   */
  canonicalSnapshot.relationshipChanges.forEach(pushRelationEdge)

  const seen = new Set<string>()
  return edges.filter((edge) => {
    const key = `${edge.source}|${edge.relation}|${edge.target}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function detectNodeType(label: string): NovelNodeType {
  if (/^(第\d+章|Chapter\s+\d+)/.test(label)) return "chapter"

  const rules: [RegExp, NovelNodeType][] = [
    [/^character:/i, "character"],
    [/^人物[：:]/i, "character"],
    [/^location:/i, "location"],
    [/^地点[：:]/i, "location"],
    [/^organization:/i, "organization"],
    [/^组织[：:]/i, "organization"],
    [/^item:/i, "item"],
    [/^物品[：:]/i, "item"],
    [/^event:/i, "event"],
    [/^事件[：:]/i, "event"],
    [/^outline:/i, "outline"],
    [/^大纲[：:]/i, "outline"],
    [/^foreshadowing:/i, "foreshadowing"],
    [/^伏笔[：:]/i, "foreshadowing"],
    [/^secret:/i, "secret"],
    [/^秘密[：:]/i, "secret"],
    [/^conflict:/i, "conflict"],
    [/^冲突[：:]/i, "conflict"],
    [/^timeline-point:/i, "timeline-point"],
    [/^时间点[：:]/i, "timeline-point"],
    [/^canon-rule:/i, "canon-rule"],
    [/^正史[：:]/i, "canon-rule"],
  ]

  for (const [pattern, type] of rules) {
    if (pattern.test(label)) return type
  }

  if (/人物|角色|主角|配角|反派/.test(label)) return "character"
  if (/地点|城市|王国|山脉|森林|河流|海洋/.test(label)) return "location"
  if (/组织|门派|宗门|家族|势力|帝国|王国|联盟/.test(label)) return "organization"
  if (/物品|武器|法宝|丹药|卷轴|神器/.test(label)) return "item"
  if (/事件|战争|战役|大会|试炼|婚礼|葬礼/.test(label)) return "event"
  if (/大纲/.test(label)) return "outline"
  if (/伏笔|悬念/.test(label)) return "foreshadowing"
  if (/秘密|真相|揭露/.test(label)) return "secret"
  if (/冲突|对抗|竞争/.test(label)) return "conflict"
  if (/时间线|年表|纪元/.test(label)) return "timeline-point"
  if (/规则|正史|设定/.test(label)) return "canon-rule"

  return "concept"
}

function formatFieldValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === "object" && item !== null) {
        return JSON.stringify(item)
      }
      return String(item)
    }).join(", ")
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value)
  }
  return String(value)
}

export function buildChapterInfoSection(entry: WikiUpdateEntry): string {
  const lines: string[] = ["## 章节信息", ""]
  const detailLines: string[] = []
  const fieldLabelMap: Record<string, string> = {
    name: "名称",
    appearanceChapters: "出场章节",
    currentState: "当前状态",
    relationshipSummary: "关系变化",
    aliases: "别名",
    cognition: "角色认知",
    latestChangeSource: "最新来源",
    relatedChapters: "相关章节",
    keyEvents: "关键事件",
    stateChanges: "状态变化",
    chapterNumber: "章节编号",
    title: "标题",
    summary: "摘要",
    keyPlots: "关键情节",
    endingHook: "结尾钩子",
    endingState: "结尾状态",
    volume: "分卷",
    chapterGoal: "章节目标",
    outlineNodeIds: "大纲节点",
    canonStatus: "正史状态",
    sourceQuotes: "来源引用",
    createdAt: "创建时间",
    updatedAt: "更新时间",
    participants: "参与者",
    locations: "出场地点",
    organizations: "出场组织",
    result: "结果",
    impacts: "影响",
    status: "状态",
    evidence: "证据",
    content: "内容",
    relation: "关系",
    rule: "规则",
    sourceChapter: "来源章节",
    constraintStrength: "约束强度",
    timePoint: "时间点",
    identity: "身份",
    faction: "阵营",
    goals: "目标",
    arcChange: "弧光变化",
    region: "区域",
    type: "类型",
    controller: "控制者",
    hiddenInfo: "隐藏信息",
    leader: "领导者",
    members: "成员",
    resources: "资源",
    holder: "当前持有者",
    previousHolders: "前持有者",
    abilities: "能力",
    limitations: "限制",
    origin: "来源",
    cause: "起因",
    process: "过程",
    relatedForeshadowing: "关联伏笔",
    relatedConflicts: "关联冲突",
    followUpItems: "后续事项",
  }

  const detailKeys = new Set([
    "identity", "faction", "goals", "arcChange",
    "region", "type", "controller", "hiddenInfo",
    "leader", "members", "resources",
    "holder", "previousHolders", "abilities", "limitations", "origin",
    "cause", "process", "relatedForeshadowing", "relatedConflicts", "followUpItems",
  ])

  for (const [key, value] of Object.entries(entry.fields)) {
    if (value === undefined || value === null) continue
    if (value === "") continue
    if (Array.isArray(value) && value.length === 0) continue
    const displayValue = formatFieldValue(value)
    if (displayValue === "") continue
    const label = fieldLabelMap[key] ?? key
    if (detailKeys.has(key)) {
      detailLines.push(`## ${label}`, "", displayValue, "")
    } else {
      lines.push(`- **${label}**: ${displayValue}`)
    }
  }

  if (detailLines.length > 0) {
    lines.push(...detailLines)
  }
  return lines.join("\n")
}

/** Only strip the generated chapter blocks, leaving authored sections intact. */
export function stripGeneratedChapterInfo(markdown: string): string {
  let generated = false
  return markdown.split(/\r?\n/).filter((line) => {
    const heading = line.match(/^## (.+)$/)?.[1]?.trim()
    if (heading === "章节信息") generated = true
    else if (heading) generated = false
    return !generated
  }).join("\n").trimEnd() + "\n"
}
