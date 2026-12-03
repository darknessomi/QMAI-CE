import { invoke } from "@tauri-apps/api/core"
import { fileExists, listDirectory } from "@/commands/fs"
import { getJevConfig } from "@/lib/jev-config"
import { normalizePath } from "@/lib/path-utils"
import { parsePersonaProjectionFrontmatter } from "@/lib/novel/persona-projection"
import { isAiExcluded } from "@/lib/novel/ai-exclude"
import { isChapterPage, isFinalChapter, parseChapterNumber } from "@/lib/novel/chapter-meta"
import type { FileNode } from "@/types/wiki"

export interface SagHit {
  path: string
  title: string
  content: string
  startLine: number
  endLine: number
  score: number
}

export interface SagSourceVersion {
  path: string
  contentHash: string
}

function markdownFiles(nodes: FileNode[]): FileNode[] {
  return nodes.flatMap(node => node.is_dir
    ? markdownFiles(node.children ?? [])
    : /\.md$/i.test(node.name) ? [node] : [])
}

/** 精确文件清单。调用方必须已配置 Jev，文件为空时不会扩大到全项目。 */
export async function sagSearchFiles(
  projectPath: string, query: string, files: string[], topK: number, signal?: AbortSignal,
  options: { beforeChapter?: number; scopeFingerprint?: string; querySource?: SagSourceVersion } = {},
): Promise<SagHit[]> {
  signal?.throwIfAborted()
  const config = getJevConfig()
  if (!config) throw new Error("使用 SAG2 原文检索前，请先在「设置 → 模型设置 → 决策模型」填写并保存配置。")
  if (!query.trim() || !files.length || topK <= 0) return []
  const requestId = crypto.randomUUID()
  const cancel = () => { void invoke("sag_cancel", { requestId }).catch(() => {}) }
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const hits = await invoke<SagHit[]>("sag_search", {
      projectPath: normalizePath(projectPath), query, files: [...new Set(files)], topK,
      config, requestId, ...options,
    })
    signal?.throwIfAborted()
    return hits
  } catch (error) {
    signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.startsWith("SAG2 检索失败") ? message : `SAG2 检索失败：${message}`)
  } finally {
    signal?.removeEventListener("abort", cancel)
  }
}

export function eligibleChapterNumber(path: string, content: string, beforeChapter: number): number | null {
  if (!/\/(?:QM|wiki)\/chapters\//.test(normalizePath(path))) return null
  const { frontmatter } = parsePersonaProjectionFrontmatter(content)
  if (!frontmatter || isAiExcluded(frontmatter)) return null
  const name = normalizePath(path).split("/").pop() ?? ""
  const number = parseChapterNumber(frontmatter.chapter_number)
    ?? Number(/^(?:第\s*(\d+)\s*章|chapter[-_ ]?(\d+))/i.exec(name)?.slice(1).find(Boolean))
  if (!Number.isInteger(number) || number <= 0 || number >= beforeChapter) return null
  const previousDraft = number === beforeChapter - 1 && (isChapterPage(frontmatter) || frontmatter.chapter_status === "draft")
  return isFinalChapter(frontmatter) || previousDraft ? number : null
}

async function listSagFiles(projectPath: string, beforeChapter?: number, includePages = false): Promise<string[]> {
  if (beforeChapter !== undefined && beforeChapter <= 1) return []
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const directory = beforeChapter === undefined ? `${root}/wiki` : `${root}/wiki/chapters`
  let files = markdownFiles(await listDirectory(directory))
  if (includePages && beforeChapter !== undefined) {
    for (const kind of ["entities", "concepts"]) {
      const folder = `${root}/wiki/${kind}`
      if (await fileExists(folder)) files = files.concat(markdownFiles(await listDirectory(folder)))
    }
  }
  return files.map(file => file.path)
}

export interface ChapterScope {
  fingerprint: string
  chapters: ReadonlyMap<number, string>
  /** 上一章草稿仅供读取正文，不能用来放行快照和派生设定。 */
  previousDraftPath?: string
  /** 仅含全部来源章均可读的实体、概念页，以及此次校验的正文版本。 */
  pages: ReadonlyMap<string, string>
}

export async function prepareSagChapterScope(projectPath: string, beforeChapter: number, signal?: AbortSignal, includePages = false) {
  signal?.throwIfAborted()
  const files = await listSagFiles(projectPath, beforeChapter, includePages)
  signal?.throwIfAborted()
  const result = files.length
    ? await invoke<{ fingerprint: string; chapters: { path: string; chapterNumber: number }[]; previousDraftPath?: string; pages: Record<string, string> }>("sag_scope_fingerprint", { projectPath, files, beforeChapter })
    : { fingerprint: "empty", chapters: [], pages: {} }
  signal?.throwIfAborted()
  return {
    files,
    fingerprint: result.fingerprint,
    previousDraftPath: result.previousDraftPath,
    chapters: new Map(result.chapters.map(ch => [ch.chapterNumber, ch.path])),
    pages: new Map(Object.entries(result.pages).map(([path, hash]) => [normalizePath(path), hash])),
  }
}

export async function searchSagProject(
  projectPath: string, query: string, topK: number,
  options: { beforeChapter?: number; signal?: AbortSignal; scope?: Awaited<ReturnType<typeof prepareSagChapterScope>> } = {},
): Promise<SagHit[]> {
  const { beforeChapter, signal, scope } = options
  signal?.throwIfAborted()
  const files = scope?.files ?? await listSagFiles(projectPath, beforeChapter)
  return sagSearchFiles(projectPath, query, files, topK, signal, { beforeChapter, scopeFingerprint: scope?.fingerprint })
}

export interface SagEvidenceSource {
  title: string
  path: string
  anchor: string
}

export function buildSagEvidence(projectPath: string, hits: SagHit[]) {
  const prefix = normalizePath(projectPath).replace(/\/+$/, "") + "/"
  const sources: SagEvidenceSource[] = []
  const text = hits.map(hit => {
    const path = normalizePath(hit.path)
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
    const anchor = `【${hit.title} · ${relative} 第 ${hit.startLine}–${hit.endLine} 行】`
    sources.push({ title: hit.title, path: relative, anchor })
    return `${anchor}\n${hit.content}`
  }).join("\n\n")
  return { text, sources }
}

/** 保留引文开头的出处，不能把后一个段落的末尾拼到前一条引文上。 */
export function fitSagEvidence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const prefix = text.slice(0, Math.max(0, maxChars - 1))
  const lastAnchor = prefix.lastIndexOf("【")
  const partial = lastAnchor >= 0 && !prefix.slice(lastAnchor).includes("】\n")
  const result = (partial ? prefix.slice(0, lastAnchor) : prefix).trimEnd()
  return result ? result + "…" : ""
}
