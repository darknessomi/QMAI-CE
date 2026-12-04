import { parseChineseNumber } from "./chapter-utils"
import type { ChapterSnapshot } from "./chapter-ingest"

/** 格式化章节标签：负数章节号（大纲快照）使用章节标题，正数使用"第N章" */
function chapterLabel(snapshot: ChapterSnapshot): string {
  if (snapshot.chapterNumber < 0) {
    return snapshot.chapterTitle || `大纲快照(${snapshot.chapterNumber})`
  }
  return `第${snapshot.chapterNumber}章`
}

export interface FactCheckResult {
  severity: "blocking" | "high" | "medium" | "low"
  type: "character_jump" | "location_conflict" | "item_holder_change"
    | "org_flip" | "timeline_conflict" | "setting_conflict"
    | "relationship_reversal" | "causality_break"
  message: string
  evidenceA: string
  evidenceB: string
  chapters: [number, number]
  confidence: number
  suggestion: string
}

export interface FactCheckReport {
  results: FactCheckResult[]
  checkedChapterCount: number
  ruleEngineTime: number
  llmTime?: number
}

interface FactCheckOptions {
  llmMode?: boolean
  projectPath?: string
}

export async function runFactCheck(
  snapshots: ChapterSnapshot[],
  _options?: FactCheckOptions,
): Promise<FactCheckReport> {
  const startTime = Date.now()

  if (snapshots.length < 2) {
    return {
      results: [],
      checkedChapterCount: snapshots.length,
      ruleEngineTime: Date.now() - startTime,
    }
  }

  const results: FactCheckResult[] = []
  const sorted = [...snapshots].sort((a, b) => a.chapterNumber - b.chapterNumber)

  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]
    const curr = sorted[i]
    results.push(...checkCharacterJump(prev, curr))
    results.push(...checkItemHolderChange(prev, curr))
    results.push(...checkOrgFlip(prev, curr))
    results.push(...checkTimelineConflict(prev, curr))
    results.push(...checkSettingConflict(prev, curr))
    if (prev.formatVersion !== 2 && curr.formatVersion !== 2) results.push(...checkRelationshipReversal(prev, curr))
    results.push(...checkCausalityBreak(prev, curr))
  }

  results.push(...checkRecordedChanges(sorted))
  return {
    results,
    checkedChapterCount: sorted.length,
    ruleEngineTime: Date.now() - startTime,
  }
}

interface Observation {
  subject: string
  property: string
  value: string
  evidence: string
  modern: boolean
  chapter: number
  type: FactCheckResult["type"]
}

// 模型有时把规格保存在引文中，未填可选的 attribute/value。仅接受与主体名紧连的量词。
function quotedSpecifications(subject: string, quote: string): Array<[string, string]> {
  const measures: Array<[string, string]> = []
  for (const m of quote.matchAll(/([0-9]+(?:\.[0-9]+)?|[零一二两三四五六七八九十]+)\s*(万吨|吨|千克|公斤|毫米|厘米|千米|公里|米|兆瓦|千瓦)(?:级|重|的)*([\p{Script=Han}A-Za-z]{2,40})/gu)) {
    const number = /^[0-9]/.test(m[1]) ? Number(m[1]) : parseChineseNumber(m[1])
    if (number === null) continue
    for (let i = 0; i < subject.length - 1; i++) {
      if (!m[3].startsWith(subject.slice(i))) continue
      measures.push([m[2], `${number}${m[2]}`])
      break
    }
  }
  return measures
}

// 同一来源可能写全称或简称。只为规格差异提出核对，同前缀、长后缀、唯一匹配也不能成为合并身份的依据。
function similarQualifiedSubject(a: string, b: string): boolean {
  return a.length >= 5 && b.length >= 5 && a.slice(0, 2) === b.slice(0, 2) && a.slice(-4) === b.slice(-4)
}

function explainsTransition(type: FactCheckResult["type"], quote: string, newValue: string): boolean {
  if (/尚未|并未|拟于|计划|可能/u.test(quote)) return false
  if (type === "relationship_reversal") return /正式结盟|达成和解|彻底决裂|解除同盟|宣告决裂/u.test(quote)
  if (!quote.includes(newValue)) return false
  if (type === "org_flip") return /接任|继任|任命|接替|交接/u.test(quote)
  return type === "item_holder_change" && /交给|交还|转交|归还|移交/u.test(quote)
}

function checkRecordedChanges(snapshots: ChapterSnapshot[]): FactCheckResult[] {
  if (!snapshots.some(s => s.formatVersion === 2)) return []
  const last = new Map<string, Observation>()
  const results: FactCheckResult[] = []
  for (const s of snapshots) {
    if (s.chapterNumber <= 0 || s.sourceType === "outline" || s.isHistorical) continue
    const observe = (subject: string, property: string, value: string, evidence: string, type: Observation["type"]) => {
      const key = JSON.stringify([subject.trim(), property.trim()])
      let previous = last.get(key)
      if (!previous && property.startsWith("规格（")) {
        const candidates = [...last.values()].filter(o => o.property === property && similarQualifiedSubject(o.subject, subject))
        if (candidates.length === 1) previous = candidates[0]
      }
      const modern = s.formatVersion === 2
      if (previous && previous.chapter !== s.chapterNumber && (previous.modern || modern) && previous.value !== value && !explainsTransition(type, evidence, value)) {
        results.push({
          type, severity: "medium", confidence: 0.8,
          message: `${subject}${previous.subject === subject ? "" : `（与「${previous.subject}」名称相近）`}的${property}从「${previous.value}」变为「${value}」，请核对两处来源。`,
          evidenceA: `第${previous.chapter}章：${previous.evidence}`, evidenceB: `第${s.chapterNumber}章：${evidence}`,
          chapters: [previous.chapter, s.chapterNumber], suggestion: "核对是否为有依据的变更、不同对象或设定冲突。",
        })
      }
      last.set(key, { subject, property, value, evidence, type, chapter: s.chapterNumber, modern })
    }
    if (s.formatVersion === 2) {
      for (const m of s.memories ?? []) {
        if (!m.subject || !m.quote || /身份存疑|尚不确定|未证实|疑似/.test(m.text)) continue
        if (m.holder) observe(m.subject, "持有者", m.holder, m.quote, "item_holder_change")
        if (m.leader) observe(m.subject, "负责人", m.leader, m.quote, "org_flip")
        if (m.target && m.relation) observe(m.subject, `与${m.target}的关系`, m.relation, m.quote, "relationship_reversal")
        if (m.attribute && m.value) observe(m.subject, m.attribute, m.value, m.quote, "setting_conflict")
        for (const [unit, value] of quotedSpecifications(m.subject, m.quote)) {
          observe(m.subject, `规格（${unit}）`, value, m.quote, "setting_conflict")
        }
      }
    } else {
      for (const [name, value] of extractItemHolders(s)) observe(name, "持有者", value, `旧快照记载「${name}」由${value}持有`, "item_holder_change")
      for (const [name, value] of extractOrgLeaders(s)) observe(name, "负责人", value, `旧快照记载「${name}」由${value}负责`, "org_flip")
      for (const [names, value] of parseRelationships(s.relationshipChanges)) {
        const pair = names.split(/与|和|→|—|-/u)
        if (pair.length === 2) observe(pair[0], `与${pair[1]}的关系`, value, `旧快照记载「${names}：${value}」`, "relationship_reversal")
      }
    }
  }
  return results
}

function checkCharacterJump(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevMap = parseStateChanges(prev.characterStateChanges)
  const currMap = parseStateChanges(curr.characterStateChanges)

  const severityLevels: Record<string, number> = {
    "健康": 5,
    "轻伤": 4,
    "受伤": 3,
    "重伤": 2,
    "濒死": 1,
    "死亡": 0,
    "已死": 0,
  }

  for (const [name, currState] of currMap) {
    const prevState = prevMap.get(name)
    if (!prevState) continue

    const prevLevel = severityLevels[prevState]
    const currLevel = severityLevels[currState]
    if (prevLevel !== undefined && currLevel !== undefined) {
      const delta = prevLevel - currLevel
      if (delta >= 2) {
        results.push({
          severity: "blocking",
          type: "character_jump",
          message: `角色"${name}"状态从"${prevState}"跳变到"${currState}"，但中间缺少受伤或治疗事件`,
          evidenceA: `${chapterLabel(prev)}：${name}=${prevState}`,
          evidenceB: `${chapterLabel(curr)}：${name}=${currState}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 1,
          suggestion: `请在${chapterLabel(prev)}到${chapterLabel(curr)}之间补充状态变化事件，或修正角色状态。`,
        })
      }
      continue
    }

    if (prevState !== currState) {
      results.push({
        severity: "medium",
        type: "character_jump",
        message: `角色"${name}"状态从"${prevState}"变为"${currState}"，需要确认是否有对应事件支撑`,
        evidenceA: `${chapterLabel(prev)}：${name}=${prevState}`,
        evidenceB: `${chapterLabel(curr)}：${name}=${currState}`,
        chapters: [prev.chapterNumber, curr.chapterNumber],
        confidence: 0.7,
        suggestion: "请确认该状态变化是否合理，若合理可忽略。",
      })
    }
  }

  return results
}

function parseStateChanges(changes: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const change of changes) {
    const parts = change.split(/[:：]/)
    if (parts.length < 2) continue
    const name = parts[0].trim()
    const state = parts.slice(1).join(":").trim()
    if (name && state) {
      map.set(name, state)
    }
  }
  return map
}

function checkItemHolderChange(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevHolders = extractItemHolders(prev)
  const currHolders = extractItemHolders(curr)

  for (const [itemName, currHolder] of currHolders) {
    const prevHolder = prevHolders.get(itemName)
    if (!prevHolder || prevHolder === currHolder) continue

    const hasTransferEvent = prev.events.some((event) =>
      event.includes(itemName) && ["给", "交给", "夺取", "失去"].some((keyword) => event.includes(keyword)),
    ) || curr.events.some((event) =>
      event.includes(itemName) && ["获得", "拿到", "拾取"].some((keyword) => event.includes(keyword)),
    )

    if (!hasTransferEvent) {
      results.push({
        severity: "medium",
        type: "item_holder_change",
        message: `物品"${itemName}"的持有者从"${prevHolder}"变为"${currHolder}"，但缺少转移事件`,
        evidenceA: `${chapterLabel(prev)}：${itemName}由${prevHolder}持有`,
        evidenceB: `${chapterLabel(curr)}：${itemName}由${currHolder}持有`,
        chapters: [prev.chapterNumber, curr.chapterNumber],
        confidence: 0.8,
        suggestion: `请补充"${itemName}"如何从${prevHolder}转移到${currHolder}，或修正持有者信息。`,
      })
    }
  }

  return results
}

function extractItemHolders(snapshot: ChapterSnapshot): Map<string, string> {
  const map = new Map<string, string>()
  if (!snapshot.itemDetails) return map
  for (const [name, detail] of Object.entries(snapshot.itemDetails)) {
    if (detail.holder) {
      map.set(name, detail.holder)
    }
  }
  return map
}

function checkOrgFlip(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevOrgs = extractOrgLeaders(prev)
  const currOrgs = extractOrgLeaders(curr)

  for (const [orgName, currLeader] of currOrgs) {
    const prevLeader = prevOrgs.get(orgName)
    if (!prevLeader || prevLeader === currLeader) continue

    const hasPowerChange = prev.events.some((event) =>
      event.includes(orgName) && ["易主", "夺权", "换帅", "推翻"].some((keyword) => event.includes(keyword)),
    ) || curr.events.some((event) =>
      event.includes(orgName) && ["新主", "接任", "上位"].some((keyword) => event.includes(keyword)),
    )

    if (!hasPowerChange) {
      results.push({
        severity: "medium",
        type: "org_flip",
        message: `组织"${orgName}"的领导者从"${prevLeader}"变为"${currLeader}"，但缺少权力变更事件`,
        evidenceA: `${chapterLabel(prev)}：${orgName}由${prevLeader}领导`,
        evidenceB: `${chapterLabel(curr)}：${orgName}由${currLeader}领导`,
        chapters: [prev.chapterNumber, curr.chapterNumber],
        confidence: 0.8,
        suggestion: `请补充"${orgName}"权力变更的原因，或修正领导者信息。`,
      })
    }
  }

  return results
}

function extractOrgLeaders(snapshot: ChapterSnapshot): Map<string, string> {
  const map = new Map<string, string>()
  if (!snapshot.organizationDetails) return map
  for (const [name, detail] of Object.entries(snapshot.organizationDetails)) {
    if (detail.leader) {
      map.set(name, detail.leader)
    }
  }
  return map
}

function checkTimelineConflict(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []

  for (const prevEvent of prev.timelineEvents) {
    for (const currEvent of curr.timelineEvents) {
      const prevTime = extractTimeHint(prevEvent)
      const currTime = extractTimeHint(currEvent)
      if (!prevTime || !currTime || prevTime !== currTime) continue

      if (checkTimelineContradiction(prevEvent, currEvent)) {
        results.push({
          severity: "high",
          type: "timeline_conflict",
          message: `时间线冲突：同一时间点"${prevTime}"出现互相矛盾的事件`,
          evidenceA: `${chapterLabel(prev)}：${prevEvent}`,
          evidenceB: `${chapterLabel(curr)}：${currEvent}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.9,
          suggestion: `请统一"${prevTime}"这个时间点发生的事件。`,
        })
      }
    }
  }

  return results
}

function extractTimeHint(event: string): string | null {
  const match = event.match(/第[零一二三四五六七八九十百千万两\d]+[天日月年]/)
  return match ? match[0] : null
}

function checkTimelineContradiction(a: string, b: string): boolean {
  const exclusivePairs: Array<[string, string]> = [
    ["出发", "到达"],
    ["死亡", "出现"],
    ["开始", "结束"],
    ["闭关", "外出"],
  ]

  for (const [left, right] of exclusivePairs) {
    if ((a.includes(left) && b.includes(right)) || (a.includes(right) && b.includes(left))) {
      return true
    }
  }

  return false
}

function checkSettingConflict(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []

  for (const prevFact of prev.newCanonFacts) {
    for (const currFact of curr.newCanonFacts) {
      const prevSubject = extractFactSubject(prevFact)
      const currSubject = extractFactSubject(currFact)
      if (!prevSubject || !currSubject || prevSubject !== currSubject) continue

      if (areFactsContradictory(prevFact, currFact)) {
        results.push({
          severity: "high",
          type: "setting_conflict",
          message: `设定矛盾：关于"${prevSubject}"的描述前后不一致`,
          evidenceA: `${chapterLabel(prev)}：${prevFact}`,
          evidenceB: `${chapterLabel(curr)}：${currFact}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.85,
          suggestion: `请统一"${prevSubject}"的设定描述。`,
        })
      }
    }
  }

  return results
}

function extractFactSubject(fact: string): string | null {
  const match = fact.match(/^(.+?)(：|:|是|为|属于)/)
  return match ? match[1].trim() : fact.slice(0, 20).trim()
}

function areFactsContradictory(a: string, b: string): boolean {
  const negations = ["不是", "不再", "并非", "没有"]
  const affirmations = ["是", "属于", "拥有"]

  for (const negation of negations) {
    for (const affirmation of affirmations) {
      if ((a.includes(negation) && b.includes(affirmation)) || (b.includes(negation) && a.includes(affirmation))) {
        return true
      }
    }
  }

  return false
}

function checkRelationshipReversal(
  prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  const prevRels = parseRelationships(prev.relationshipChanges)
  const currRels = parseRelationships(curr.relationshipChanges)
  const reversalPairs: Array<[string, string]> = [
    ["友好", "敌对"],
    ["信任", "怀疑"],
    ["爱慕", "仇恨"],
    ["同盟", "敌对"],
  ]

  for (const [pairKey, currStatus] of currRels) {
    const prevStatus = prevRels.get(pairKey)
    if (!prevStatus) continue

    for (const [positive, negative] of reversalPairs) {
      const isReversed =
        (prevStatus.includes(positive) && currStatus.includes(negative)) ||
        (prevStatus.includes(negative) && currStatus.includes(positive))
      if (!isReversed) continue

      const hasTransitionEvent = prev.events.some((event) =>
        ["关系", "背叛", "决裂", "和解"].some((keyword) => event.includes(keyword)),
      ) || curr.events.some((event) =>
        ["关系", "背叛", "决裂", "和解"].some((keyword) => event.includes(keyword)),
      )

      if (!hasTransitionEvent) {
        results.push({
          severity: "medium",
          type: "relationship_reversal",
          message: `关系反转：${pairKey.replace("->", "与")}从"${prevStatus}"变为"${currStatus}"，但缺少过渡事件`,
          evidenceA: `${chapterLabel(prev)}：${pairKey.replace("->", "与")}关系=${prevStatus}`,
          evidenceB: `${chapterLabel(curr)}：${pairKey.replace("->", "与")}关系=${currStatus}`,
          chapters: [prev.chapterNumber, curr.chapterNumber],
          confidence: 0.75,
          suggestion: "请补充关系变化的原因，或修正关系状态。",
        })
      }
      break
    }
  }

  return results
}

function parseRelationships(changes: string[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const change of changes) {
    const parts = change.split(/[:：]/)
    if (parts.length < 2) continue
    map.set(parts[0].trim(), parts.slice(1).join(":").trim())
  }
  return map
}

function checkCausalityBreak(
  _prev: ChapterSnapshot,
  curr: ChapterSnapshot,
): FactCheckResult[] {
  const results: FactCheckResult[] = []
  if (!curr.eventDetails) return results

  for (const [eventName, detail] of Object.entries(curr.eventDetails)) {
    if (!detail.cause || (!detail.cause.includes("参考") && !detail.cause.includes("见"))) {
      continue
    }

    const causeMatch = detail.cause.match(/第(\d+)章/)
    if (!causeMatch?.[1]) continue

    const causeChapter = Number.parseInt(causeMatch[1], 10)
    const knownEvents = curr.events.filter((event) => event !== eventName)
    const causePrefix = detail.cause.split(/[:：]/)[0]?.trim() ?? ""

    if (!causePrefix || knownEvents.some((event) => event.includes(causePrefix))) {
      continue
    }

    results.push({
      severity: "low",
      type: "causality_break",
      message: `事件"${eventName}"引用了可能不存在的前置事件：${detail.cause}`,
      evidenceA: `${chapterLabel(curr)}：该事件依赖第${causeChapter}章内容`,
      evidenceB: "当前快照中未找到匹配的前置事件",
      chapters: [causeChapter, curr.chapterNumber],
      confidence: 0.5,
      suggestion: `请确认第${causeChapter}章是否存在对应前置事件。`,
    })
  }

  return results
}
