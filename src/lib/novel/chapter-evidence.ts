import { listDirectory, readFile } from "@/commands/fs"
import { mapWithConcurrency } from "@/lib/async-pool"
import { parseFrontmatter } from "@/lib/frontmatter"
import { isAiExcluded } from "./ai-exclude"
import { isChapterPage, isFinalChapter, parseChapterNumber } from "./chapter-meta"
import { extractChapterNumber, flattenMdFiles } from "./chapter-utils"

export function chapterBound(value: unknown): number | undefined {
  if (value === undefined || value === "") return undefined
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) throw new Error("章号必须是正整数")
  return n
}

function quoteAt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 160)
  const end = Math.min(text.length, index + length + 160)
  const before = text.slice(start, index)
  const after = text.slice(index + length, end)
  const left = before.match(/[^。！？\n]*$/u)?.[0] ?? ""
  const right = after.match(/^[^。！？\n]*[。！？]?/u)?.[0] ?? ""
  return text.slice(index - left.length, index + length + right.length)
}

// 保留换行，使摘录可以定位回含 frontmatter 的源文件。
export function chapterProse(body: string): string {
  return body.replace(/^[ \t]*#{1,6}[ \t]+[^\r\n]*/gm, "")
}

/** 搜索先给数处摘录。指定文件补读时放宽窗口，以便核对相邻段落。 */
export function keywordPassages(text: string, keyword: string, firstLine: number, budget: number, expand = false): string {
  if (!keyword) return ""
  const positions: number[] = []
  for (let i = text.indexOf(keyword); i >= 0; i = text.indexOf(keyword, i + keyword.length)) positions.push(i)
  if (!positions.length) return ""
  const salient = positions.filter(i => {
    const after = i + keyword.length
    return /主任|经理|院长|局长|队长|师傅|先生|女士|担任|接任|任命|出任|辞去|已经|尚未|交付|生效|签署|验收|结算|[零一二两三四五六七八九十\d][年月日岁批]/.test(
      text.slice(Math.max(0, i - 16), i) + " " + text.slice(after, after + 16),
    )
  })
  const count = Math.max(1, Math.min(expand ? 8 : 4, positions.length, Math.floor(budget / (keyword.length + 160))))
  const radius = Math.max(0, Math.min(expand ? 600 : 200, Math.floor((budget / count - keyword.length - 24) / 2)))
  const selected: number[] = []
  for (const index of [salient[0] ?? positions[0], positions[0], positions[positions.length - 1], ...salient, ...positions]) {
    if (selected.every(i => Math.abs(index - i) > radius)) selected.push(index)
    if (selected.length === count) break
  }
  return selected.sort((a, b) => a - b).map(index => {
    const line = firstLine + text.slice(0, index).split("\n").length - 1
    const start = Math.max(0, index - radius)
    const end = Math.min(text.length, index + keyword.length + radius)
    return `第${line}行命中：${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
  }).join("\n")
}

export async function searchChapterEvidence(chaptersDir: string, query: string, options: {
  from?: number; to?: number; read?: typeof readFile; signal?: AbortSignal; withContext?: boolean
} = {}) {
  const from = chapterBound(options.from) ?? 1
  const to = chapterBound(options.to)
  if (to !== undefined && to < from) throw new Error("结束章号不能小于起始章号")
  const keyword = query.trim()
  if (!keyword) throw new Error("请输入要在定稿正文中核对的原词或短句")
  options.signal?.throwIfAborted()
  const files = flattenMdFiles(await listDirectory(chaptersDir))
  let scanned = 0
  let failed = 0
  const titleOnly: string[] = []
  const matches = await mapWithConcurrency(files, 12, async file => {
    options.signal?.throwIfAborted()
    let content: string
    try { content = await (options.read ?? readFile)(file.path) } catch { failed++; return null }
    const { frontmatter, body, rawBlock } = parseFrontmatter(content)
    if (!frontmatter || isAiExcluded(frontmatter) || !isChapterPage(frontmatter) || !isFinalChapter(frontmatter)) return null
    const number = parseChapterNumber(frontmatter.chapter_number) ?? extractChapterNumber(file.name)
    if (number === null || number < from || (to !== undefined && number > to)) return null
    scanned++
    const prose = chapterProse(body)
    const index = prose.indexOf(keyword)
    const title = typeof frontmatter.title === "string" && frontmatter.title.trim() || file.name.replace(/\.md$/i, "")
    if (index === -1) {
      if (options.withContext && (body.includes(keyword) || title.includes(keyword) || file.name.includes(keyword))) {
        titleOnly.push(file.path)
      }
      return null
    }
    return {
      number, path: file.path, title, quote: quoteAt(prose, index, keyword.length),
      prose: options.withContext ? prose : "", firstLine: rawBlock.split("\n").length,
    }
  }, { signal: options.signal })
  options.signal?.throwIfAborted()
  const all = matches.filter(item => item !== null).sort((a, b) => a.number - b.number)
  const includeRecent = options.withContext && all.length > 20
  const shown = includeRecent ? [...all.slice(0, 10), ...all.slice(-10)] : all.slice(0, 20)
  const hits = shown.map(({ prose, firstLine, ...hit }) => ({
    ...hit,
    ...(options.withContext ? { passages: keywordPassages(prose, keyword, firstLine, Math.floor(6400 / shown.length)) } : {}),
  }))
  const range = to === undefined ? `第 ${from} 章起` : `第 ${from} 至 ${to} 章`
  const coverage = `${range}，已核对 ${scanned} 份定稿正文，${all.length} 章含原词「${keyword}」` +
    (includeRecent ? "，显示最早和最近各 10 章" : all.length > hits.length ? `，显示前 ${hits.length} 章` : "") +
    (failed ? `；另有 ${failed} 份文件读取失败` : "") +
    (titleOnly.length ? `\n仅标题或文件名命中，不能作为正文证据，可按路径补读：\n${titleOnly.sort().slice(0, 3).join("\n")}` : "")
  return { hits, coverage }
}
