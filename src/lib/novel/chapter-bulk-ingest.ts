import { fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizeChapterWriting } from "@/lib/chapter-formatting"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getOpenDocumentGuard } from "@/lib/mcp/open-document"
import { normalizePath } from "@/lib/path-utils"
import { useImportProgressStore } from "@/stores/import-progress-store"
import { loadExtractionHistory } from "./extract-established-context"
import { unverifiedQuoteMessages } from "./chapter-memory-records"
import { buildSourceHash } from "./snapshot-format"
import { hasPendingMemoryRefresh } from "./memory-refresh-status"
import { chapterSnapshotJsonPath, finalizeProjectMemoryRebuild, ingestChapter } from "./chapter-ingest"
import { isAiExcludedContent } from "./ai-exclude"
import { isFinalChapter, updateChapterStatus } from "./chapter-meta"
import { extractChapterNumber, flattenMdFiles } from "./chapter-utils"

export type BulkChapterIngestMode = "all" | "pending"

/** 调用方（章节右键菜单）手里已经算好的章节页。 */
export interface BulkChapterTarget {
  path: string
  title?: string
  chapterNumber?: number
  /**
   * 文件名里的数字。树推不出 `chapterNumber` 时会带这个兜底
   * （见 `WikiPageInfo.fileChapterNumber` 的说明）：不兜的话，这类章节
   * 会因为「算不出章号」被整章跳过，用户按了「提取全部」却什么都没发生。
   */
  fileChapterNumber?: number
}

export interface RunBulkChapterIngestOptions {
  /**
   * `all` 连已提取过的一起重提取；`pending`（默认）只处理还没有快照的章节。
   *
   * 默认是 pending：一键提取的常见用法是「把还没建档的补上」，全量重提取
   * 会白烧一遍模型额度。需要修坏档时由界面显式选 `all`。
   */
  mode?: BulkChapterIngestMode
  /** 给了就不再扫盘：右键菜单那条路用的是树里已经加载好的章节页。 */
  chapters?: BulkChapterTarget[]
}

export interface BulkChapterIngestResult {
  total: number
  succeeded: number
  failed: number
  /** 用户在提取途中取消。此时 total 是计划数，succeeded 是实际完成数。 */
  cancelled: boolean
  emptyReason?: "no_chapters" | "already_extracted"
  failures: Array<{ name: string; reason: string }>
  warnings?: string[]
}

export function formatBulkChapterIngestResult(result: BulkChapterIngestResult): string {
  if (result.cancelled) {
    return [`已取消章节记忆提取：计划 ${result.total} 个，已完成 ${result.succeeded} 个。`, ...(result.warnings ?? [])].join("\n")
  }
  if (result.total === 0) {
    return result.emptyReason === "already_extracted"
      ? "所有章节都已提取过，没有需要处理的未提取章节。"
      : "当前章节列表里没有可提取的章节。"
  }
  const details = result.failures.map((item) => `${item.name}：${item.reason}`)
  const summary = result.failed
    ? `章节记忆提取完成：成功 ${result.succeeded} 个，失败 ${result.failed} 个。`
    : `一键提取完成：共 ${result.total} 个章节，成功 ${result.succeeded} 个。`
  return [summary, ...details, ...(result.warnings ?? [])].join("\n")
}

interface ResolvedChapter {
  path: string
  /** 显示用名字，不带 `.md`。 */
  name: string
  /** 原始文件名，用来从命名里认章节号。 */
  fileName: string
  title?: string
  chapterNumber?: number
  fileChapterNumber?: number
}

function stripMarkdownExtension(name: string): string {
  return name.replace(/\.md$/i, "")
}

function baseName(path: string): string {
  return stripMarkdownExtension(path.slice(path.lastIndexOf("/") + 1))
}

function positiveNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function chapterNumberOf(fileName: string, content: string): number | undefined {
  const parsed = parseFrontmatter(content)
  const value = parsed.frontmatter?.chapter_number
  const fromMeta = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN
  if (Number.isFinite(fromMeta) && fromMeta > 0) return fromMeta
  return extractChapterNumber(fileName) ?? undefined
}

function emptyResult(emptyReason: BulkChapterIngestResult["emptyReason"]): BulkChapterIngestResult {
  return { total: 0, succeeded: 0, failed: 0, cancelled: false, failures: [], emptyReason }
}

/**
 * 提取成功后把章节标成正式稿。
 *
 * 单章「提取记忆」会先写 `chapter_status: final` 再摄取。一键提取为了能扫草稿，
 * 只给 `ingestChapter` 传了 `allowDraft`，成功后却不回写状态，于是快照有了、
 * 列表里仍是草稿。失败的章节保持原状态：没有快照却标成正式，就是以前
 * 「正式却无记忆」的来源。
 *
 * 当前打开的章节若有未保存修改，状态要写在编辑器那一份上。只改磁盘的话，
 * 下一次自动保存会把 `final` 盖回 `draft`。
 */
async function markExtractedChapterFinal(path: string): Promise<void> {
  const guard = getOpenDocumentGuard(path)
  const fromEditor = Boolean(guard?.isDirty() && guard.getMarkdown)
  const content = fromEditor ? guard!.getMarkdown!() : await readFile(path)
  const parsed = parseFrontmatter(content)
  if (parsed.frontmatter && isFinalChapter(parsed.frontmatter)) return

  const withStatus = updateChapterStatus(content, "final")
  if (withStatus === content) {
    throw new Error("章节没有 frontmatter，无法写入 chapter_status")
  }
  const next = fromEditor ? normalizeChapterWriting(withStatus) : withStatus
  await writeFileAtomic(path, next)
  guard?.applyMarkdown(next)
}

/**
 * 批量提取章节记忆。
 *
 * 章节与大纲两条「一键提取」入口共用这里的进度与取消语义：进度任务写进
 * `useImportProgressStore`，树里的进度条、取消按钮、章节行的「提取中」灰点
 * 全部读同一份状态 —— 界面上一秒的反馈都必须来自真实任务，不另做一套。
 */
const runningBatches = new Map<string, { selection: string; result: Promise<BulkChapterIngestResult> }>()

export function runBulkChapterIngest(projectPath: string, options: RunBulkChapterIngestOptions = {}): Promise<BulkChapterIngestResult> {
  const root = normalizePath(projectPath)
  const selection = JSON.stringify([options.mode ?? "pending", options.chapters?.map(c => normalizePath(c.path)).sort()])
  const active = runningBatches.get(root)
  if (active) {
    if (active.selection === selection) return active.result
    return Promise.reject(new Error("本书另有章节批次正在提取。"))
  }
  const result = ingestBatch(root, options).finally(() => runningBatches.delete(root))
  runningBatches.set(root, { selection, result })
  return result
}

async function ingestBatch(
  projectPath: string,
  options: RunBulkChapterIngestOptions = {},
): Promise<BulkChapterIngestResult> {
  const root = normalizePath(projectPath)
  const mode: BulkChapterIngestMode = options.mode ?? "pending"

  let candidates: ResolvedChapter[]
  if (options.chapters) {
    candidates = options.chapters.map((chapter) => ({
      path: normalizePath(chapter.path),
      name: chapter.title?.trim() || baseName(chapter.path),
      fileName: baseName(chapter.path),
      title: chapter.title,
      chapterNumber: positiveNumber(chapter.chapterNumber),
      fileChapterNumber: positiveNumber(chapter.fileChapterNumber),
    }))
  } else {
    let files: Array<{ name: string; path: string }> = []
    try {
      files = flattenMdFiles(
        await listDirectory(`${root}/wiki/chapters`) as Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>,
      )
    } catch {
      return emptyResult("no_chapters")
    }
    candidates = files.map((file) => ({
      path: file.path,
      name: stripMarkdownExtension(file.name),
      fileName: file.name,
    }))
  }

  if (candidates.length === 0) return emptyResult("no_chapters")

  const abortController = new AbortController()
  /*
   * 进度任务在「筛出待提取章节」之前就开。
   *
   * 为什么要提前：筛选要对每个候选章节 readFile + fileExists，书一大就是
   * 几百次磁盘往返、几秒钟。那几秒同样是「用户已经按下按钮」的时间 ——
   * 不先开任务，那段时间图标是静的、取消是灰的，正是用户报的「点了没反应」。
   */
  const taskId = useImportProgressStore.getState().startTask({
    projectPath: root,
    kind: "chapter",
    total: candidates.length,
    currentTitle: candidates[0].title ?? candidates[0].name,
    message: "正在检查待提取章节",
    abortController,
  })

  let succeeded = 0
  const failures: BulkChapterIngestResult["failures"] = []
  const warnings: string[] = []
  let plannedTotal = candidates.length
  let settled = false

  /*
   * 取消有两种来源：用户点界面上的「取消」（store 的 cancelTask 已经把任务
   * 结算成 cancelled 并 abort），或别处直接 abort。
   *
   * 第一种情况不能再指望「任务还在 running」这个前提：store 早就把 status
   * 改成 cancelled 了，只在 running 时才补结算的话，恰恰会把「已取消，完成了
   * N 个」这句话漏掉，任务栏会一直停在「正在一键提取章节记忆」的旧文案上。
   * 只有 done / error 才是不该覆盖的终态。
   */
  function settleCancelled(): BulkChapterIngestResult {
    const task = useImportProgressStore.getState().tasks.find((item) => item.id === taskId)
    if (task && task.status !== "done" && task.status !== "error") {
      settled = true
      useImportProgressStore.getState().finishTask(taskId, "cancelled", {
        completed: succeeded,
        total: plannedTotal,
        currentTitle: "",
        message: [`已取消章节记忆提取：已完成 ${succeeded}/${plannedTotal} 个章节。`, ...warnings].join("\n"),
      })
    }
    return { total: plannedTotal, succeeded, failed: failures.length, cancelled: true, failures, ...(warnings.length ? { warnings } : {}) }
  }

  /** 章号：调用方给的 → 调用方给的「文件名数字」→ 正文 frontmatter → 文件名。 */
  async function resolveChapterNumber(chapter: ResolvedChapter, content?: string): Promise<number | undefined> {
    if (chapter.chapterNumber) return chapter.chapterNumber
    if (chapter.fileChapterNumber) return chapter.fileChapterNumber
    return chapterNumberOf(chapter.fileName, content ?? await readFile(chapter.path))
  }

  if (await hasPendingMemoryRefresh(root)) {
    useImportProgressStore.getState().updateTask(taskId, { message: "正在从已保存快照刷新记忆" })
    try {
      await finalizeProjectMemoryRebuild(root)
    } catch (error) {
      const reason = `已保存快照的记忆刷新失败：${error instanceof Error ? error.message : String(error)}`
      useImportProgressStore.getState().finishTask(taskId, "error", { message: reason, completed: 0, total: 1 })
      return { total: 1, succeeded: 0, failed: 1, cancelled: false, failures: [{ name: "刷新记忆", reason }] }
    }
  }

  const checkpointPath = `${root}/.qmai/novel/bulk-extraction-progress.json`
  const selection = JSON.stringify(candidates.map(c => c.path).sort())
  let completed: Record<string, string> = {}
  // 全量重提时已有快照不能证明本批次已完成，按正文版本恢复断点。
  if (mode === "all") {
    try {
      const saved = JSON.parse(await readFile(checkpointPath))
      if (saved.selection === selection && saved.completed && typeof saved.completed === "object") completed = saved.completed
    } catch { /* 首次运行没有断点。 */ }
  }
  const pending: ResolvedChapter[] = []
  for (const chapter of candidates) {
    if (abortController.signal.aborted) return settleCancelled()
    try {
      /*
       * 「选中（AI 不读取）」：被选中的章节**不参与**批量提取 —— 提取记忆本身就是
       * 让模型读这一章，静默跳过才守得住"选中即不读取"；跳过不计失败，因为它不是
       * 错误，是用户明确表达过的意图。
       *
       * ⚠️ 读不到时**不能**当成"已排除"：`读不到` 要按既有语义交给 ingestChapter
       * 报错（见下面「算不出章号的章节不会被静默丢掉」那条回归用例），
       * 在这里吞掉会把"文件损坏"和"作者不想让 AI 读"混成同一件事。
       */
      const content = await readFile(chapter.path).catch(() => "")
      if (content && isAiExcludedContent(content)) continue
      const chapterNumber = await resolveChapterNumber(chapter, content || undefined)
      // 算不出章号就没法查快照；这种情况仍然放行，让 ingestChapter 明确报
      // 「章节号无效」并被计成一次失败 —— 悄悄跳过会让用户以为全书都提完了。
      if (mode === "pending" && chapterNumber && await fileExists(chapterSnapshotJsonPath(root, chapterNumber))) {
        continue
      }
      if (chapterNumber && completed[chapter.path] === buildSourceHash(parseFrontmatter(content).body)
        && await fileExists(chapterSnapshotJsonPath(root, chapterNumber))) continue
      const name = chapterNumber && !new RegExp(`第\\s*${chapterNumber}\\s*章`).test(chapter.name)
        ? `第${chapterNumber}章 ${chapter.name}` : chapter.name
      pending.push({ ...chapter, chapterNumber, name })
    } catch {
      pending.push(chapter)
    }
  }

  pending.sort((a, b) => (a.chapterNumber ?? Infinity) - (b.chapterNumber ?? Infinity))
  plannedTotal = pending.length
  if (plannedTotal === 0) {
    if (mode === "all" && Object.keys(completed).length) await writeFileAtomic(checkpointPath, "{}")
    settled = true
    useImportProgressStore.getState().finishTask(taskId, "done", {
      completed: 0,
      total: candidates.length,
      currentTitle: "",
      message: mode === "pending" ? "所有章节都已提取过，没有需要处理的未提取章节。" : "没有可提取的章节。",
    })
    // 只有 pending 档才可能因为「都已提取过」而空手而归；all 档本来就要求
    // 连已提取的一起重来，这里再报 already_extracted 就是对用户说谎。
    return emptyResult(mode === "pending" ? "already_extracted" : "no_chapters")
  }

  useImportProgressStore.getState().updateTask(taskId, {
    total: plannedTotal,
    message: "正在一键提取章节记忆",
  })

  const history = await loadExtractionHistory(root, Math.max(0, ...pending.map(c => c.chapterNumber ?? 0))).catch(() => [])
  const established = new Map(history.map(s => [s.chapterNumber, s]))
  let needsRefresh = false
  for (const chapter of pending) {
    if (abortController.signal.aborted) break

    useImportProgressStore.getState().updateTask(taskId, {
      completed: succeeded,
      total: plannedTotal,
      currentTitle: chapter.title ?? chapter.name,
      // 章节目录的「提取中」灰点按路径点亮：标题会重名，路径不会。
      activeChapterPaths: [chapter.path],
    })

    try {
      const result = await ingestChapter(root, chapter.path, undefined, abortController.signal, chapter.chapterNumber, {
        allowDraft: true,
        deferDerivedRebuild: true,
        establishedSnapshots: [...established.values()].filter(s => s.chapterNumber < (chapter.chapterNumber ?? 0)),
      })
      if (!result.snapshot) {
        failures.push({ name: chapter.name, reason: result.error ?? result.failReason ?? "提取失败" })
        continue
      }
      for (const message of unverifiedQuoteMessages(result.snapshot.validationWarnings)) {
        warnings.push(`${chapter.name}：${message}`)
      }
      needsRefresh = true
      try {
        await markExtractedChapterFinal(chapter.path)
      } catch (error) {
        const message = error instanceof Error ? error.message : "章节状态没有改成正式"
        failures.push({ name: chapter.name, reason: `记忆已提取，但 chapter_status 没有改成正式：${message}` })
        continue
      }
      established.set(result.snapshot.chapterNumber, result.snapshot)
      if (mode === "all") {
        completed[chapter.path] = buildSourceHash(parseFrontmatter(await readFile(chapter.path)).body)
        await writeFileAtomic(checkpointPath, JSON.stringify({ selection, completed }))
      }
      succeeded += 1
    } catch (error) {
      failures.push({ name: chapter.name, reason: error instanceof Error ? error.message : "提取失败" })
    }
  }

  if (needsRefresh || await hasPendingMemoryRefresh(root)) {
    try { await finalizeProjectMemoryRebuild(root) }
    catch (error) { failures.push({ name: "刷新记忆", reason: String(error) }) }
  }
  if (abortController.signal.aborted) return settleCancelled()
  if (mode === "all" && !failures.length) await writeFileAtomic(checkpointPath, "{}")

  const result = { total: plannedTotal, succeeded, failed: failures.length, cancelled: false, failures, ...(warnings.length ? { warnings } : {}) }
  if (!settled) {
    useImportProgressStore.getState().finishTask(taskId, failures.length > 0 ? "error" : "done", {
      completed: succeeded,
      total: plannedTotal,
      currentTitle: "",
      message: failures.length || warnings.length ? formatBulkChapterIngestResult(result) : `章节记忆提取完成：成功 ${succeeded} 个章节。`,
    })
  }

  return result
}
