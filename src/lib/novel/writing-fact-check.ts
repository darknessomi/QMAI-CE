import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChineseNumber } from "./chapter-utils"
import { isChapterOutlineRead } from "./outline-context-index"

interface Claim {
  kind: string
  value: string
  year?: string
  literal: string
  nearby: string
  excerpt: string
  source: string
}

// 只提示可逐字对照的差异。两个日期也可能分别是签约和生效，不能据此改稿。
function claimsIn(text: string, source: string, scope?: RegExp): Claim[] {
  const claims: Claim[] = []
  const { body, rawBlock } = parseFrontmatter(text)
  const firstLine = rawBlock.split("\n").length
  for (const [index, line] of body.split(/\r?\n/).entries()) {
    if (scope && !scope.test(line)) continue
    const pattern = /第\s*([零一二两三四五六七八九十\d]{1,6})\s*(批|期|轮|次|届|阶段)|(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]|([零一二两三四五六七八九十\d]{1,4})岁/g
    for (const match of line.matchAll(pattern)) {
      const [literal, ordinal, unit, year, month, day, age] = match
      const value = month ? `${Number(month)}/${Number(day)}` : parseChineseNumber(ordinal ?? age)
      if (value === null) continue
      const before = line.slice(Math.max(0, match.index - 60), match.index)
      const after = line.slice(match.index + literal.length, match.index + literal.length + 65)
      const radius = month ? 16 : age ? 8 : 48
      const boundary = month ? /[。！？；，、,]|\d{1,2}月\d{1,2}[日号]/ : /[。！？；]/
      const nearby = before.slice(-radius).split(boundary).pop() + " " + after.slice(0, radius).split(boundary)[0]
      claims.push({
        kind: unit ?? (month ? "日期" : "年龄"), literal, value: String(value), year, nearby,
        excerpt: (before + literal + after).trim(),
        source: `${source} 第${firstLine + index}行`,
      })
      if (claims.length === 48) return claims
    }
  }
  return claims
}

/** 仅保存本轮已读的目标章纲和明确提及该章的资料摘录，兼容任意读取顺序。 */
export function createWritingFactCheck(chapter: number) {
  const marker = new RegExp(`第\\s*0*${chapter}\\s*章|[／/]\\s*0*${chapter}\\s*\\|`)
  let plan: Claim[] = []
  const materials = new Map<string, Claim[]>()

  function compare(other: Claim[]): string {
    if (!other.length) return ""
    const differences = new Map<string, string>()
    const references = new Set<number>()
    for (const a of plan) {
      if (differences.has(a.kind)) continue
      // 章号只能限定范围。日期尤其容易与同段的另一事件混淆，要求紧邻的描述也重合。
      const width = a.kind === "日期" ? 4 : a.kind === "年龄" ? 2 : 3
      const anchors = Array.from(a.nearby.matchAll(new RegExp(`(?=(\\p{Script=Han}{${width}}))`, "gu")), m => m[1])
      const candidates = other.filter(b => b.kind === a.kind && anchors.some(word => b.nearby.includes(word)))
      const b = candidates[0]
      if (!b || candidates.some(item => item.value === a.value && (!item.year || !a.year || item.year === a.year))) continue
      differences.set(a.kind, [`「${a.literal}」与「${b.literal}」`,
        `章纲 · ${a.source}：${a.excerpt}`, `资料 · ${b.source}：${b.excerpt}`].join("\n"))
      for (const match of (a.excerpt + "\n" + b.excerpt).matchAll(/第\s*(\d+(?:\s*[、,，]\s*\d+)*)\s*章/g)) {
        for (const number of match[1].split(/[、,，]/).map(Number)) {
          if (number > 0 && number < chapter) references.add(number)
        }
      }
      if (differences.size === 3) break
    }
    if (!differences.size) return ""
    return [
      `【第${chapter}章待核对，以下为自动对照提示】`,
      ...differences.values(),
      ...(references.size ? [`请优先补读两处引用的前文：${[...references].slice(0, 4).map(n => `第${n}章`).join("、")}。`] : []),
      "先辨明是否同一对象、事件和阶段，再查前文原句及相关台账。保留剧情目标，依据已证实的事实统一全文，无法确认时避免写死。",
    ].join("\n")
  }

  return {
    context(outline: string) {
      plan = claimsIn(outline, "本章上下文")
      return compare([...materials.values()].flat())
    },
    read(path: string, result: string) {
      const source = path.replace(/\\/g, "/").replace(/^.*\/outlines\//, "")
      if (isChapterOutlineRead(source, result)) {
        const { frontmatter, body } = parseFrontmatter(result)
        const title = body.match(/^#\s+.+$/m)?.[0] ?? ""
        const number = frontmatter?.chapter_number ?? /第\s*(\d+)\s*章/.exec(source.split("/").pop() ?? "")?.[1]
          ?? /第\s*(\d+)\s*章/.exec(title)?.[1]
        if (Number(number) !== chapter) return ""
        plan = claimsIn(result, source)
        return compare([...materials.values()].flat())
      }
      const claims = claimsIn(result, source, marker)
      materials.set(source, claims)
      return compare(claims)
    },
  }
}
