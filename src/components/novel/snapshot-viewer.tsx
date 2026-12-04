import { confirmAction } from "@/lib/confirm-action"
import { useEffect, useState } from "react"
import { readFile } from "@/commands/fs"
import { CHAPTER_MEMORY_FIELDS, readChapterMemories, unverifiedQuoteMessages, type ChapterMemory } from "@/lib/novel/chapter-memory-records"
import { listChapterSources } from "@/lib/novel/refresh-memory"
import { parseFrontmatter } from "@/lib/frontmatter"
import { normalizeChapterSnapshot, snapshotForStorage } from "@/lib/novel/snapshot-format"
import { useTranslation } from "react-i18next"
import { listSnapshotHistory, loadSnapshot, restoreSnapshotHistory, syncSnapshotToMemory, type ChapterSnapshot, type SnapshotHistoryEntry } from "@/lib/novel/chapter-ingest"

const memoryDetails = {
  subject: "主体", alias: "原文同人代称", holder: "持有者", leader: "负责人", ability: "能力",
  limitation: "限制", relation: "关系", target: "关系对象", attribute: "属性", value: "属性值",
} as const

interface SnapshotViewerProps {
  projectPath: string
  chapterNumber: number
  onClose: () => void
}

function listToText(items: string[] | undefined): string {
  return (items ?? []).join("\n")
}

function textToList(value: string): string[] {
  return value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
}

function updateListField(snapshot: ChapterSnapshot, key: keyof ChapterSnapshot, value: string): ChapterSnapshot {
  return { ...snapshot, [key]: textToList(value) }
}

function updateTextField(snapshot: ChapterSnapshot, key: keyof ChapterSnapshot, value: string): ChapterSnapshot {
  return { ...snapshot, [key]: value }
}

function formatSyncTime(value: string | undefined): string {
  if (!value) return ""
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString("zh-CN", { hour12: false })
}

function Section({ title, items }: { title: string; items: string[] }) {
  if (!items || items.length === 0) return null
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <ul className="list-inside list-disc space-y-0.5">
        {items.map((item, i) => (
          <li key={i} className="text-sm text-muted-foreground">{item}</li>
        ))}
      </ul>
    </div>
  )
}

function TextSection({ title, content }: { title: string; content: string }) {
  if (!content) return null
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <p className="whitespace-pre-wrap text-sm text-muted-foreground">{content}</p>
    </div>
  )
}

function EditableTextSection({ title, value, onChange }: { title: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-h-[90px] w-full rounded border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-ring"
      />
    </div>
  )
}

function EditableListSection({ title, value, onChange }: { title: string; value: string[]; onChange: (value: string) => void }) {
  return (
    <div className="mb-3">
      <h4 className="mb-1 text-sm font-semibold text-foreground">{title}</h4>
      <textarea
        value={listToText(value)}
        onChange={(event) => onChange(event.target.value)}
        placeholder="每行一条，可删除、修改或新增"
        className="min-h-[86px] w-full rounded border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none focus:border-ring"
      />
    </div>
  )
}

export function SnapshotViewer({ projectPath, chapterNumber, onClose }: SnapshotViewerProps) {
  const { t } = useTranslation()
  const [snapshot, setSnapshot] = useState<ChapterSnapshot | null>(null)
  const [draft, setDraft] = useState<ChapterSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [showJson, setShowJson] = useState(false)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [history, setHistory] = useState<SnapshotHistoryEntry[]>([])
  const [restoring, setRestoring] = useState(false)
  const [saveMessage, setSaveMessage] = useState("")

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setEditing(false)
    setSaveMessage("")
    loadSnapshot(projectPath, chapterNumber)
      .then((data) => {
        if (!cancelled) {
          setSnapshot(data)
          setDraft(data)
          setLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) setLoading(false)
      })
    listSnapshotHistory(projectPath, chapterNumber)
      .then((items) => {
        if (!cancelled) setHistory(items)
      })
      .catch(() => {
        if (!cancelled) setHistory([])
      })
    return () => { cancelled = true }
  }, [projectPath, chapterNumber]
  )

  const refreshHistory = async () => {
    setHistory(await listSnapshotHistory(projectPath, chapterNumber))
  }

  const startEditing = () => {
    if (!snapshot) return
    setDraft(snapshot)
    setEditing(true)
    setSaveMessage("")
  }

  const cancelEditing = () => {
    setDraft(snapshot)
    setEditing(false)
    setSaveMessage("")
  }

  const saveEditing = async () => {
    if (!draft || saving) return
    setSaving(true)
    setSaveMessage("")
    try {
      if (draft.formatVersion === 2) {
        const source = (await listChapterSources(projectPath)).get(chapterNumber)
        if (!source) throw new Error("未找到这份快照的章节正文")
        readChapterMemories(draft.memories, parseFrontmatter(await readFile(`${projectPath}/${source.filePath}`)).body)
      }
      const result = await syncSnapshotToMemory(projectPath, draft)
      const updatedSnapshot = normalizeChapterSnapshot({ ...draft, memorySyncedAt: result.memorySyncedAt })!
      await refreshHistory()
      setSnapshot(updatedSnapshot)
      setDraft(updatedSnapshot)
      setEditing(false)
      setSaveMessage("已同步到小说记忆，后续写作将使用更新后的记忆。")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setSaveMessage(`保存失败：${message}`)
    } finally {
      setSaving(false)
    }
  }

  const restoreHistory = async (entry: SnapshotHistoryEntry) => {
    if (restoring || saving) return
    if (!(await confirmAction("恢复历史快照会恢复快照内容，并自动重建小说记忆。是否继续？"))) return
    setRestoring(true)
    setSaveMessage("")
    try {
      const restored = await restoreSnapshotHistory(projectPath, chapterNumber, entry.fileName)
      setSnapshot(restored)
      setDraft(restored)
      setEditing(false)
      await refreshHistory()
      setSaveMessage("已恢复历史快照，并自动重建小说记忆。")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setSaveMessage(`恢复失败：${message}`)
    } finally {
      setRestoring(false)
    }
  }

  const editList = (key: keyof ChapterSnapshot, value: string) => {
    setDraft((current) => current ? updateListField(current, key, value) : current)
  }

  const editText = (key: keyof ChapterSnapshot, value: string) => {
    setDraft((current) => current ? updateTextField(current, key, value) : current)
  }

  const updateMemories = (memories: ChapterMemory[]) => setDraft((current) => current && { ...current, memories })

  const renderMemories = (data: ChapterSnapshot, editable: boolean) => {
    const rows = data.memories ?? []
    return <div className="space-y-3">
      {rows.map((memory, index) => {
        const change = (updates: Partial<ChapterMemory>) => updateMemories(rows.map((m, i) => i === index ? { ...m, ...updates } : m))
        return <div key={index} className="space-y-1 border-b border-border py-2 text-sm">
          {editable ? <>
            <select className="rounded border border-border bg-background p-1" aria-label="记忆类别" value={memory.field}
              onChange={(e) => change({ field: e.target.value as ChapterMemory["field"] })}>
              {CHAPTER_MEMORY_FIELDS.map((field) => <option key={field} value={field}>{t(`novel.snapshot.${field}`)}</option>)}
            </select>
            <EditableTextSection title="记忆" value={memory.text} onChange={(text) => change({ text })} />
            <EditableTextSection title="原文依据" value={memory.quote} onChange={(quote) => change({ quote })} />
            <details><summary className="cursor-pointer text-xs">身份、关系与约束</summary>
              {Object.entries(memoryDetails).map(([key, label]) => <label key={key} className="my-1 flex items-center gap-2">
                {label}<input className="flex-1 rounded border border-border bg-background px-1" value={memory[key as keyof typeof memoryDetails] ?? ""}
                  onChange={(e) => change({ [key]: e.target.value })} />
              </label>)}
            </details>
            <button className="text-xs underline" onClick={() => updateMemories(rows.filter((_, i) => i !== index))}>移除此条</button>
          </> : <>
            <p className="text-xs text-muted-foreground">{t(`novel.snapshot.${memory.field}`)}</p>
            <p>{memory.text}</p>
            {memory.subject && memory.target && memory.relation && <p>{memory.subject} → {memory.relation} → {memory.target}</p>}
            <blockquote className="border-l-2 border-border pl-2 text-muted-foreground">第{data.chapterNumber}章原文　{memory.quote}</blockquote>
          </>}
        </div>
      })}
      {editable && <button className="rounded border border-border p-1 text-sm" onClick={() => updateMemories([...rows, { field: "events", text: "", quote: "" }])}>添加记忆</button>}
    </div>
  }

  const renderReadOnly = (data: ChapterSnapshot) => (
    <div className="space-y-2">
      <TextSection title={t("novel.snapshot.summary")} content={data.summary} />
      <Section title="引文核验提示" items={unverifiedQuoteMessages(data.validationWarnings)} />
      {data.formatVersion === 2 ? renderMemories(data, false) : <>
      <Section title={t("novel.snapshot.characters")} items={data.characters} />
      <Section title={t("novel.snapshot.locations")} items={data.locations} />
      <Section title={t("novel.snapshot.organizations")} items={data.organizations} />
      <Section title={t("novel.snapshot.items")} items={data.items} />
      <Section title={t("novel.snapshot.events")} items={data.events} />
      <Section title={t("novel.snapshot.characterStateChanges")} items={data.characterStateChanges} />
      <Section title={t("novel.snapshot.relationshipChanges")} items={data.relationshipChanges} />
      <Section title={t("novel.snapshot.knowledgeChanges")} items={data.knowledgeChanges} />
      <Section title={t("novel.snapshot.foreshadowingChanges")} items={data.foreshadowingChanges} />
      <Section title={t("novel.snapshot.newCanonFacts")} items={data.newCanonFacts} />
      <Section title={t("novel.snapshot.timelineEvents")} items={data.timelineEvents} />
      <Section title={t("novel.snapshot.conflicts")} items={data.conflicts} />
      </>}
      <TextSection title={t("novel.snapshot.endingHook")} content={data.endingHook} />
    </div>
  )

  const renderEditor = (data: ChapterSnapshot) => (
    <div className="space-y-2">
      <EditableTextSection title={t("novel.snapshot.summary")} value={data.summary} onChange={(value) => editText("summary", value)} />
      {data.formatVersion === 2 ? renderMemories(data, true) : <>
      <EditableListSection title={t("novel.snapshot.characters")} value={data.characters} onChange={(value) => editList("characters", value)} />
      <EditableListSection title={t("novel.snapshot.locations")} value={data.locations} onChange={(value) => editList("locations", value)} />
      <EditableListSection title={t("novel.snapshot.organizations")} value={data.organizations} onChange={(value) => editList("organizations", value)} />
      <EditableListSection title={t("novel.snapshot.items")} value={data.items} onChange={(value) => editList("items", value)} />
      <EditableListSection title={t("novel.snapshot.events")} value={data.events} onChange={(value) => editList("events", value)} />
      <EditableListSection title={t("novel.snapshot.characterStateChanges")} value={data.characterStateChanges} onChange={(value) => editList("characterStateChanges", value)} />
      <EditableListSection title={t("novel.snapshot.relationshipChanges")} value={data.relationshipChanges} onChange={(value) => editList("relationshipChanges", value)} />
      <EditableListSection title={t("novel.snapshot.knowledgeChanges")} value={data.knowledgeChanges} onChange={(value) => editList("knowledgeChanges", value)} />
      <EditableListSection title={t("novel.snapshot.foreshadowingChanges")} value={data.foreshadowingChanges} onChange={(value) => editList("foreshadowingChanges", value)} />
      <EditableListSection title={t("novel.snapshot.newCanonFacts")} value={data.newCanonFacts} onChange={(value) => editList("newCanonFacts", value)} />
      <EditableListSection title={t("novel.snapshot.timelineEvents")} value={data.timelineEvents} onChange={(value) => editList("timelineEvents", value)} />
      <EditableListSection title={t("novel.snapshot.conflicts")} value={data.conflicts} onChange={(value) => editList("conflicts", value)} />
      </>}
      <EditableTextSection title={t("novel.snapshot.endingHook")} value={data.endingHook} onChange={(value) => editText("endingHook", value)} />
    </div>
  )

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="flex max-h-[80vh] w-[720px] flex-col rounded-lg border border-border bg-background shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-lg font-semibold text-foreground">
              {chapterNumber < 0 && snapshot?.chapterTitle
                ? `${snapshot.chapterTitle}快照`
                : t("novel.snapshot.title", { number: chapterNumber })}
            </h3>
            {snapshot && !loading ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {snapshot.memorySyncedAt
                  ? t("novel.snapshot.memorySyncedAt", { time: formatSyncTime(snapshot.memorySyncedAt) })
                  : t("novel.snapshot.notSynced")}
              </p>
            ) : null}
            {saveMessage ? <p className="mt-1 text-xs text-muted-foreground">{saveMessage}</p> : null}
          </div>
          <div className="flex items-center gap-2">
            {snapshot && !loading ? (
              <button
                type="button"
                onClick={() => setShowHistory((value) => !value)}
                disabled={saving || restoring}
                title="查看历史版本。恢复正文快照后，将同步更新写作记忆与检索索引。"
                className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
              >
                历史版本
              </button>
            ) : null}
            {snapshot && !loading ? (
              editing ? (
                <>
                  <button
                    type="button"
                    onClick={() => void saveEditing()}
                    disabled={saving}
                    className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {saving ? "保存中" : "保存"}
                  </button>
                  <button
                    type="button"
                    onClick={cancelEditing}
                    disabled={saving}
                    className="rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={startEditing}
                  className="rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent"
                >
                  编辑
                </button>
              )
            ) : null}
            <button
              onClick={onClose}
              className="rounded p-1 text-muted-foreground hover:bg-accent"
            >
              <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto px-4 py-4">
          {loading ? (
            <p className="text-sm text-muted-foreground">{t("novel.snapshot.loading")}</p>
          ) : !snapshot ? (
            <p className="text-sm text-muted-foreground">{t("novel.snapshot.noSnapshot")}</p>
          ) : (
            <>
              <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                保存正文快照后，人物状态、角色认知、伏笔、时间线和检索索引会同步更新，后续写作会使用更新后的记忆。
              </div>
              {showHistory ? (
                <div className="mb-4 rounded-md border border-border bg-muted/30 px-3 py-2">
                  <div className="mb-2 text-sm font-medium text-foreground">历史版本</div>
                  {history.length === 0 ? (
                    <p className="text-xs text-muted-foreground">暂无历史版本。保存快照时会自动备份旧版本。</p>
                  ) : (
                    <div className="space-y-2">
                      {history.map((entry) => (
                        <div key={entry.fileName} className="flex items-center justify-between gap-2 rounded border border-border bg-background px-2 py-1.5">
                          <span className="truncate text-xs text-muted-foreground">{entry.createdAt}</span>
                          <button
                            type="button"
                            onClick={() => void restoreHistory(entry)}
                            disabled={restoring || saving}
                            className="shrink-0 rounded border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {restoring ? "恢复中" : "恢复"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
              {editing && draft ? renderEditor(draft) : renderReadOnly(snapshot)}
              <div className="border-t border-border pt-2">
                <button
                  onClick={() => setShowJson(!showJson)}
                  className="text-xs text-muted-foreground hover:text-foreground"
                >
                  {showJson ? "▲ " : "▼ "}{t("novel.snapshot.jsonDetails")}
                </button>
                {showJson && (
                  <pre className="mt-2 max-h-[200px] overflow-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs text-muted-foreground">
                    {JSON.stringify({ ...snapshotForStorage(editing && draft ? draft : snapshot), graphNodes: undefined, graphEdges: undefined }, null, 2)}
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
