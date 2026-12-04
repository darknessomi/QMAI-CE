import { movePathIfAbsent, fileExists, readFile, readMarkdownBatch, writeFileAtomic, writeFileIfAbsent } from "@/commands/fs"
import { getOpenDocumentGuard } from "@/lib/mcp/open-document"
import { useWikiStore } from "@/stores/wiki-store"
import { clearGraphCache } from "@/lib/graph-relevance"
import { normalizeComparablePath } from "@/lib/path-utils"
import { refreshProjectFileTree } from "@/lib/project-file-tree-refresh"
import { withMemoryWriteLock } from "./memory-cleanup-policy"
import { personaSkillLockKey, withPersonaSkillLock } from "./persona-skill-store"
const PERSONA_INDEX = ".qmai/persona-skills/index.json"
const PERSONA_SIGHTINGS = ".qmai/persona-skills/sightings.json"
interface Change { path: string; before: string; after: string | null }
interface Receipt { version: 1; id: string; previous: string | null; state: "prepared" | "applied" | "undone"; files: Change[]; actions: { id: string; paths: string[] }[] }
const dir = (p: string) => p + "/.qmai/entity-cleanup"
const pointer = (p: string) => dir(p) + "/latest.json"
const archivedPath = (p: string, id: string, position: number) => dir(p) + "/" + id + "-" + position + ".retired.md"
const validId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v)
function lock<T>(p: string, f: () => Promise<T>) {
  return withMemoryWriteLock(p, () => withPersonaSkillLock(personaSkillLockKey(p), f))
}
async function current(path: string): Promise<string | null> {
  if (!await fileExists(path)) return null
  if (!path.endsWith(".md")) return readFile(path)
  const [text] = await readMarkdownBatch([path])
  if (text === null) throw new Error("无法核对文件内容：" + path)
  return text
}
async function latest(p: string): Promise<string | null> {
  const value = await current(pointer(p))
  if (value === null) return null
  const id: unknown = JSON.parse(value).id
  if (id !== null && !validId(id)) throw new Error("清理记录索引异常，已停止操作。")
  return id
}
export async function hasEntityCleanupToUndo(project: string) {
  return !!await latest(normalizeComparablePath(project))
}
function writable(path: string) {
  if (path === PERSONA_INDEX || path === PERSONA_SIGHTINGS) return true
  const match = /^wiki\/(?:entities|concepts|outlines\/人物小传)\/([^/]+)\.md$/.exec(path) ?? /^\.qmai\/persona-skills\/([^/]+)\/SKILL\.md$/.exec(path)
  return !!match && !match[1].startsWith(".") && !/[\\/:*?"<>|\p{Cc}]/u.test(match[1])
}
async function readReceipt(p: string, id: string): Promise<Receipt> {
  const r: Receipt = JSON.parse(await readFile(dir(p) + "/" + id + ".json"))
  if (r.version !== 1 || r.id !== id || (r.previous !== null && !validId(r.previous)) || !["prepared","applied","undone"].includes(r.state)
    || !Array.isArray(r.files) || !r.files.length || r.files.some(f => !writable(f.path) || typeof f.before !== "string" || f.after !== null && typeof f.after !== "string")
    || new Set(r.files.map(f => f.path)).size !== r.files.length
    || !Array.isArray(r.actions) || r.actions.some(a => !Array.isArray(a.paths) || a.paths.some(p => !r.files.some(f => f.path === p)))) throw new Error("备份格式异常，已停止撤销。")
  return r
}
function openGuard(p: string, path: string) {
  return getOpenDocumentGuard(p + "/" + path) ?? (path.startsWith("wiki/") ? getOpenDocumentGuard(p + "/QM/" + path.slice(5)) : null)
}
function dirty(p: string, path: string) {
  const state = useWikiStore.getState()
  return openGuard(p, path)?.isDirty() || (state.personaSkillLibraryDraftDirty && normalizeComparablePath(state.project?.path ?? "") === p && path.startsWith(".qmai/persona-skills/"))
}
async function restore(p: string, receipt: Receipt) {
  // 同一人物的索引、正文和投影必须一起撤销；独立条目可继续恢复。
  const conflicts = new Set<string>()
  const skipped = new Set<string>()
  for (const f of receipt.files) {
    const contents = await current(p + "/" + f.path)
    if (dirty(p, f.path) || (contents !== f.after && contents !== f.before)) conflicts.add(f.path)
  }
  for (const path of conflicts) skipped.add(path)
  let count: number
  do {
    count = skipped.size
    for (const action of receipt.actions) {
      if (action.paths.some(path => skipped.has(path))) for (const path of action.paths) skipped.add(path)
    }
  } while (count !== skipped.size)
  for (let i = receipt.files.length - 1; i >= 0; i--) {
    const f = receipt.files[i]
    if (skipped.has(f.path)) continue
    const target = p + "/" + f.path
    if (dirty(p, f.path)) { conflicts.add(f.path); continue }
    const text = await current(target)
    if (text === f.before) continue
    if (text !== f.after) { conflicts.add(f.path); continue }
    if (text === null) {
      const archived = archivedPath(p, receipt.id, i)
      if (await fileExists(archived)) {
        if (await current(archived) !== f.before) { conflicts.add(f.path); continue }
        try { await movePathIfAbsent(archived, target) }
        catch (error) { if (await fileExists(target)) conflicts.add(f.path); else throw error }
      } else if (!await writeFileIfAbsent(target, f.before)) conflicts.add(f.path)
    } else await writeFileAtomic(target, f.before)
  }
  if (!conflicts.size) {
    receipt.state = "undone"
    await writeFileAtomic(dir(p) + "/" + receipt.id + ".json", JSON.stringify(receipt))
    await writeFileAtomic(pointer(p), JSON.stringify({ id: receipt.previous }))
  }
  return [...conflicts]
}
async function refresh(p: string, files: Change[]) {
  // 文件操作已逐项发布来源失效事件。SAG 按文件集和内容指纹检索。
  for (const file of files) {
    const guard = openGuard(p, file.path)
    if (!guard || guard.isDirty()) continue
    const text = await current(p + "/" + file.path)
    if (guard.isDirty()) continue
    if (text !== null) guard.applyMarkdown(text)
    else await useWikiStore.getState().setSelectedFile(null)
  }
  clearGraphCache()
  await refreshProjectFileTree(p, { bumpDataVersion: true })
}
export async function undoHistoricalEntityCleanup(project: string) {
  const p = normalizeComparablePath(project)
  return lock(p, async () => {
    const id = await latest(p)
    if (!id) throw new Error("当前项目没有可撤销的实体清理。")
    const receipt = await readReceipt(p, id)
    const conflicts = await restore(p, receipt)
    await refresh(p, receipt.files)
    return conflicts
  })
}
