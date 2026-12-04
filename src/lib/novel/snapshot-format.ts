import { readChapterMemories, type ChapterMemoryField, type ChapterMemory } from "./chapter-memory-records"
import type { ChapterSnapshot, CharacterDetail, LocationDetail, OrganizationDetail, ItemDetail, EventDetail, ValidationWarning } from "./chapter-ingest"
import { parseChapterNumber } from "./chapter-meta"
import { normalizeItemCategoryRecord } from "./item-category"

function normalizeSnapshotText(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

function normalizePositiveInteger(value: unknown): number | undefined {
  const parsed = parseChapterNumber(value)
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed <= 0) return undefined
  return parsed
}

function normalizeSnapshotList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeSnapshotText(item).trim())
      .filter(Boolean)
  }

  const single = normalizeSnapshotText(value).trim()
  return single ? [single] : []
}

function normalizeSnapshotAliasRecord(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined

  const aliases = Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([name, rawAliases]) => [name.trim(), normalizeSnapshotList(rawAliases)] as const)
      .filter(([name, names]) => name.length > 0 && names.length > 0),
  )

  return Object.keys(aliases).length > 0 ? aliases : undefined
}

function normalizeValidationWarnings(value: unknown): ValidationWarning[] | undefined {
  if (!Array.isArray(value)) return undefined
  const warnings = value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return []
    const rawType = (item as { type?: unknown }).type
    const message = normalizeSnapshotText((item as { message?: unknown }).message).trim()
    if (!message) return []
    if (rawType === "entity_new" || rawType === "canon_conflict" || rawType === "unverified_quote") {
      return [{ type: rawType as ValidationWarning["type"], message }]
    }
    return []
  })
  return warnings.length > 0 ? warnings : undefined
}

function normalizeSnapshotDetailRecord<T extends object>(value: unknown): Record<string, T> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, T>
}

export function normalizeChapterSnapshot(
  value: unknown,
  fallback: Partial<Pick<ChapterSnapshot, "chapterId" | "chapterNumber">> = {},
): ChapterSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null

  const raw = value as Record<string, unknown>
  const chapterNumber = parseChapterNumber(raw.chapterNumber) ?? fallback.chapterNumber ?? 0
  const normalizedChapterId = normalizeSnapshotText(raw.chapterId).trim()
  const chapterId = normalizedChapterId || fallback.chapterId || `chapter-${chapterNumber}`

  if (raw.formatVersion !== undefined && raw.formatVersion !== 1 && raw.formatVersion !== 2) return null
  let memories: ChapterMemory[] | undefined
  if (raw.formatVersion === 2) {
    try { memories = readChapterMemories(raw.memories) }
    catch { return null }
  }
  function list(field: ChapterMemoryField) {
    if (!memories) return normalizeSnapshotList(raw[field])
    return [...new Set(memories.filter((memory) => memory.field === field).map((memory) => memory.text))]
  }
  return {
    ...(memories ? { formatVersion: 2 as const, memories } : {}),
    chapterId,
    chapterNumber,
    sourceHash: normalizeSnapshotText(raw.sourceHash) || undefined,
    chapterTitle: normalizeSnapshotText(raw.chapterTitle) || undefined,
    summary: normalizeSnapshotText(raw.summary),
    characters: memories ? [] : normalizeSnapshotList(raw.characters),
    characterAliases: memories ? undefined : normalizeSnapshotAliasRecord(raw.characterAliases),
    locations: memories ? [] : normalizeSnapshotList(raw.locations),
    organizations: memories ? [] : normalizeSnapshotList(raw.organizations),
    items: memories ? [] : normalizeSnapshotList(raw.items),
    events: list("events"),
    characterStateChanges: list("characterStateChanges"),
    relationshipChanges: list("relationshipChanges"),
    knowledgeChanges: list("knowledgeChanges"),
    foreshadowingChanges: list("foreshadowingChanges"),
    newCanonFacts: list("newCanonFacts"),
    timelineEvents: list("timelineEvents"),
    conflicts: list("conflicts"),
    endingHook: normalizeSnapshotText(raw.endingHook),
    graphNodes: memories ? [] : normalizeSnapshotList(raw.graphNodes),
    graphEdges: memories ? [] : normalizeSnapshotList(raw.graphEdges),
    sourceType: raw.sourceType === "chapter" || raw.sourceType === "outline" ? raw.sourceType : undefined,
    sourceSequence: normalizePositiveInteger(raw.sourceSequence),
    revision: normalizePositiveInteger(raw.revision),
    snapshotId: normalizeSnapshotText(raw.snapshotId) || undefined,
    supersedes: normalizeSnapshotText(raw.supersedes) || undefined,
    isHistorical: typeof raw.isHistorical === "boolean" ? raw.isHistorical : undefined,
    validationWarnings: normalizeValidationWarnings(raw.validationWarnings),
    memorySyncedAt: normalizeSnapshotText(raw.memorySyncedAt) || undefined,
    characterDetails: memories ? undefined : normalizeSnapshotDetailRecord<CharacterDetail>(raw.characterDetails),
    locationDetails: memories ? undefined : normalizeSnapshotDetailRecord<LocationDetail>(raw.locationDetails),
    organizationDetails: memories ? undefined : normalizeSnapshotDetailRecord<OrganizationDetail>(raw.organizationDetails),
    itemDetails: memories ? undefined : normalizeSnapshotDetailRecord<ItemDetail>(raw.itemDetails),
    // 用专门的归一化器而不是 normalizeSnapshotDetailRecord：分类是**闭集**，
    // 模型偶尔会回「其他」「重要」这类词，直接落盘会在读取侧变成无意义的键。
    itemCategories: memories ? undefined : normalizeItemCategoryRecord(raw.itemCategories),
    eventDetails: memories ? undefined : normalizeSnapshotDetailRecord<EventDetail>(raw.eventDetails),
  }
}

/** 新快照只保存有证据的原始记录，旧格式在读盘时保留。 */
export function snapshotForStorage(snapshot: ChapterSnapshot) {
  if (snapshot.formatVersion !== 2) return snapshot
  return {
    formatVersion: snapshot.formatVersion, chapterId: snapshot.chapterId, chapterNumber: snapshot.chapterNumber,
    chapterTitle: snapshot.chapterTitle, sourceHash: snapshot.sourceHash, sourceType: snapshot.sourceType,
    sourceSequence: snapshot.sourceSequence, snapshotId: snapshot.snapshotId, revision: snapshot.revision,
    supersedes: snapshot.supersedes, isHistorical: snapshot.isHistorical, memorySyncedAt: snapshot.memorySyncedAt,
    summary: snapshot.summary, memories: snapshot.memories, endingHook: snapshot.endingHook, validationWarnings: snapshot.validationWarnings,
  }
}

export function buildSourceHash(content: string): string {
  let hash = 0
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash |= 0
  }
  return String(hash)
}
