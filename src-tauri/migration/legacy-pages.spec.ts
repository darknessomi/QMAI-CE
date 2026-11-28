import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ChapterSnapshot } from "@/lib/novel/chapter-ingest"
import { serializeVolumeEntries } from "@/lib/novel/retrieval/markdown-serializer"
import type { RetrievalEntry } from "@/lib/novel/retrieval/types"
import { bindStagingRoot, projectedFiles } from "./filesystem.mjs"
import { verifyLegacyPages } from "./legacy-pages"
import { refreshStagedProject } from "./refresh"

vi.mock("@/commands/fs", () => import("./filesystem.mjs"))

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qmai-legacy-pages-"))
  root = await bindStagingRoot(root)
})
afterEach(() => rm(root, { recursive: true }))

async function write(path: string, content: string) {
  const dest = join(root, path)
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, content)
}

function snapshot(chapterNumber: number, fields: Partial<ChapterSnapshot> = {}): ChapterSnapshot {
  return {
    chapterId: `chapter-${chapterNumber}`, chapterNumber, summary: "", endingHook: "",
    characters: [], locations: [], organizations: [], items: [], events: [],
    characterStateChanges: [], relationshipChanges: [], knowledgeChanges: [],
    foreshadowingChanges: [], newCanonFacts: [], timelineEvents: [],
    conflicts: [], graphNodes: [], graphEdges: [], ...fields,
  }
}

async function writeMemoryPage(type: string, title: string, lines: string[]) {
  await write(`QM/memory/${type}.md`, [
    "---", "type: structured-memory", `memory_type: ${type}`, `title: "${title}"`, "---", "", `# ${title}`, "", ...lines,
  ].join("\n"))
}

it("阻止从快照重建时覆盖同名页上的手写补充", async () => {
  await write("QM/memory/timeline.md", "# 时间线\n- 作者手写的重要见证")
  await expect(verifyLegacyPages(root, [])).rejects.toThrow("QM/memory/timeline.md")
})

it("缺少来源时保留追踪页并报告作者需要检查的文件", async () => {
  await write("migration-input/角色状态.md", "# 角色状态快照\n## 林老师")
  await expect(verifyLegacyPages(root, [])).rejects.toThrow("QM/tracking/角色状态.md")
})

it("手工索引备注不能因旧分卷格式异常而消失", async () => {
  await write(".qmai/retrieval/volume-1.md", "# 第1卷\n\n作者手写的下章提醒")
  await expect(verifyLegacyPages(root, [])).rejects.toThrow("retrieval/volume-1.md")
})

it("遇到旧总索引中的独立手记时中止", async () => {
  await write(".qmai/retrieval/index.md", "# 检索主索引\n\n## 作者手记\n- 稍后回收")
  await expect(verifyLegacyPages(root, [])).rejects.toThrow("retrieval/index.md")
})

it("旧认知含大纲内容时保留原始文件并继续按正文重建", async () => {
  const cognitionPath = ".qmai/novel/cognition-state.json"
  const original = JSON.stringify({
    characters: [{ character: "林老师", knows: ["访客已到", "下卷会前往港口"], doesNotKnow: [] }],
    readerKnows: [],
    lastUpdatedChapter: 1,
  }, null, 2) + "\n"
  await write(cognitionPath, original)
  await write("QM/chapters/第1章.md", "---\ntype: chapter\nchapter_number: 1\n---\n正文")
  await write(".qmai/novel/snapshots/001.snapshot.json", JSON.stringify({ chapterNumber: 1, knowledgeChanges: ["林老师知道访客已到"] }))
  await write(".qmai/novel/snapshots/outline-2.snapshot.json", JSON.stringify({ chapterNumber: -2, sourceType: "outline", knowledgeChanges: ["林老师知道下卷会前往港口"] }))

  const files = await refreshStagedProject(root)
  const backup = files.find(file => /^\.qmai\/novel\/cognition-state\.legacy-[a-f0-9]{64}\.bak$/.test(file.path))
  expect(backup?.contents).toBe(original)
  const rebuilt = files.find(file => file.path === cognitionPath)
  expect(JSON.parse(rebuilt?.contents ?? "null")?.characters).toEqual([
    { character: "林老师", knows: ["访客已到"], doesNotKnow: [] },
  ])
})

it("确认多章旧记忆可重建，保留正式条目的来源、人物最新状态和候选区", async () => {
  const first = snapshot(1, {
    characters: ["林老师"],
    characterStateChanges: ["林老师：抵达码头", "守卫：执勤", "林老师似乎着凉", " "],
    knowledgeChanges: ["林老师知道渡船停航", "林老师不知道船长去向", "守卫知道渡船停航", "读者知道船长已走", "林老师可能听见钟声", " "],
    foreshadowingChanges: ["新增伏笔：“钥匙”，柜中旧钥匙", "新增伏笔：“书信”，未署名", "新增伏笔：“印章”，旧货箱留有印记", "新增：", "线索可能指向远方", " "],
    timelineEvents: ["渡船停航", "可能有潮汐异常", "长".repeat(81), " "],
    newCanonFacts: ["港口两岸有栈桥"],
    conflicts: ["两份值班记录矛盾"],
  })
  const second = snapshot(2, {
    characters: ["林老师"],
    characterStateChanges: ["林老师离开了码头", "没有识别出主语"],
    knowledgeChanges: ["林老师得知渡船停航", "林老师不知道船长去向", "夜半有声"],
    foreshadowingChanges: ["推进伏笔：“钥匙”，发现匹配的门锁", "回收伏笔：“书信”，找到发件人"],
    timelineEvents: ["渡船停航", "林老师离开码头"],
    newCanonFacts: ["港口两岸有栈桥"],
  })
  await writeMemoryPage("character-cognition", "角色认知记忆", [
    "## 当前正式认知", "", "### 林老师", "- 已知：渡船停航（来源：第1章、第2章）", "- 未知：船长去向（来源：第1章、第2章）",
    "", "## 候选区", "", "- 第1章：林老师可能听见钟声",
  ])
  await writeMemoryPage("character-states", "人物状态记忆", [
    "## 当前正式状态", "", "### 林老师", "- 当前状态：林老师离开了码头", "- 最近更新：第2章", "", "## 候选区", "", "- 第1章：林老师似乎着凉",
  ])
  await writeMemoryPage("foreshadowing-tracker", "伏笔追踪记忆", [
    "## 进行中", "", "### 钥匙", "- 状态：推进中", "- 说明：发现匹配的门锁", "- 初次出现：第1章", "- 来源回查：第1章、第2章", "",
    "### 印章", "- 状态：待推进", "- 说明：旧货箱留有印记", "- 初次出现：第1章", "- 来源回查：第1章", "",
    "## 已完成", "", "### 书信", "- 状态：已完成", "- 说明：找到发件人", "- 初次出现：第1章", "- 完成章节：第2章", "- 来源回查：第1章、第2章",
    "", "## 候选区", "", "- 第1章：线索可能指向远方",
  ])
  await writeMemoryPage("timeline", "时间线记忆", [
    "## 已发生事件", "", "- 渡船停航（来源：第1章、第2章）", "- 林老师离开码头（来源：第2章）", "", "## 候选区", "", "- 第1章：可能有潮汐异常",
  ])
  await writeMemoryPage("canon-facts", "正式设定记忆", [
    "## 正式事实", "", "- 港口两岸有栈桥（来源：第1章、第2章）", "", "## 候选区", "", "暂无候选内容。",
  ])
  await writeMemoryPage("conflicts", "冲突追踪记忆", [
    "## 当前冲突", "", "- 两份值班记录矛盾（来源：第1章）", "", "## 候选区", "", "暂无候选内容。",
  ])

  await expect(verifyLegacyPages(root, [second, first])).resolves.toBe(true)

  await writeMemoryPage("timeline", "时间线记忆", [
    "## 已发生事件", "", "- 渡船停航（来源：第2章）", "- 林老师离开码头（来源：第2章）", "", "## 候选区", "", "- 第1章：可能有潮汐异常",
  ])
  await expect(verifyLegacyPages(root, [second, first])).rejects.toThrow("QM/memory/timeline.md 第 11 行")
})

it("追踪页与旧 JSON 对得上时保留人工状态，并记录可重建状态", async () => {
  const statePath = ".qmai/novel/character-states.json"
  const state = { characterName: "林老师", currentLocation: "码头", status: "作者备注", publicImage: "游客",
    pendingForeshadowing: ["钥匙"], stateChangeHistory: [{ chapter: 2, change: "离开旅馆" }], lastUpdatedChapter: 2 }
  await write(statePath, JSON.stringify({ characters: [state] }))
  await write("migration-input/角色状态.md", [
    "# 角色状态快照", "", "> 最后更新：第2章", "", "## 林老师", "- **当前位置**：码头", "- **状态**：作者备注", "- **公众形象**：游客", "- **待回收伏笔**：钥匙",
    "", "### 状态变更记录（最近10条）", "- 第2章：离开旅馆", "",
  ].join("\n"))
  await write(".qmai/novel/timeline.json", JSON.stringify({ entries: [{ chapterNumber: 2, event: "抵达码头" }, { chapterNumber: 1, event: "找到了钥匙" }] }))
  await write("migration-input/时间线.md", "\uFEFF# 时间线\r\n\r\n| 章节 | 事件 | \r\n|---|---|\r\n| 第1章 | 找到了钥匙 |\r\n| 第2章 | 抵达码头 |\r\n")
  await write(".qmai/novel/foreshadowing-tracker.json", JSON.stringify({ items: [
    { id: "active", name: "钥匙", plantedChapter: 1, expectedResolveChapter: 3, status: "planted", relatedCharacters: ["林老师"], notes: "待确认" },
    { id: "resolved", name: "书信", plantedChapter: 1, resolvedChapter: 2, status: "resolved" },
    { id: "abandoned", name: "印章", description: "仓库印章", plantedChapter: 1, status: "abandoned", notes: "作者决定取消" },
  ] }))
  await write("migration-input/伏笔.md", [
    "# 伏笔追踪", "", "## 活跃伏笔", "| ID | 伏笔内容 | 埋设章节 | 预计回收章节 | 状态 | 重要度 | 相关角色 | 备注 |", "|---|---|---|---|---|---|---|---|",
    "| active | 钥匙 | 第1章 | 第3章 | 已埋设 | medium | 林老师 | 待确认 |", "", "## 已回收伏笔", "| ID | 伏笔内容 | 埋设章节 | 回收章节 | 回收方式 |", "|---|---|---|---|---|",
    "| resolved | 书信 | 第1章 | 第2章 | 伏笔「书信」在第2章回收 |", "", "## 已放弃伏笔", "| ID | 伏笔内容 | 埋设章节 | 状态 | 备注 |", "|---|---|---|---|---|",
    "| abandoned | 仓库印章 | 第1章 | 已放弃 | 作者决定取消 |",
  ].join("\n"))

  const chapters = [snapshot(2, { characterStateChanges: ["林老师：抵达码头"] })]
  await expect(verifyLegacyPages(root, chapters)).resolves.toBe(false)
  const projected = projectedFiles().find(file => file.path === statePath)
  expect(JSON.parse(projected?.contents ?? "null")).toEqual({ characters: [{ ...state, generatedStatus: "抵达码头" }] })
  expect(JSON.parse(await readFile(join(root, statePath), "utf8"))).toEqual({ characters: [state] })
  await expect(verifyLegacyPages(root, chapters)).resolves.toBe(false)

  await bindStagingRoot(root)
  await write(statePath, JSON.stringify({ characters: [{ ...state, generatedStatus: "冲突的状态" }] }))
  await expect(verifyLegacyPages(root, chapters)).rejects.toThrow("人物“林老师”在旧追踪页和 JSON 中有不同的人工状态")
})

it("核对旧分卷索引，并拒绝丢弃无快照的人工备注和重复章号", async () => {
  const entry: RetrievalEntry = {
    chapterNumber: 1, chapterTitle: "渡口", filePath: "QM/chapters/第1章.md", volumeName: "第1卷", summary: "渡船停航",
    characterStates: "林老师抵达码头", foreshadowingChanges: "旧钥匙", timelineEvents: "渡船停航",
    sourceHash: "fixture-hash", indexStatus: "valid", manualNotes: "需要解释季节变化", manualReminders: "补船长姓名",
  }
  const volume = ".qmai/retrieval/volume-1.md"
  const contents = serializeVolumeEntries([entry], "第1卷")
  await write(volume, contents)
  await write(".qmai/retrieval/index.md", [
    "# 检索主索引", "", "## 分卷目录", "- 第1卷：retrieval/volume-1.md（第1-1章）", "",
    "## 伏笔倒排索引", "- 旧钥匙：第1章", "## 人物倒排索引", "- 林老师抵达码头：第1章", "## 时间线倒排索引", "- 渡船停航：第1章",
  ].join("\n"))

  await expect(verifyLegacyPages(root, [])).rejects.toThrow("第 1 章仍有人工备注或提醒")
  await expect(verifyLegacyPages(root, [snapshot(1)])).resolves.toBe(true)
  expect(await readFile(join(root, volume), "utf8")).toBe(contents)

  await write(".qmai/retrieval/volume-2.md", serializeVolumeEntries([{ ...entry, volumeName: "第2卷" }], "第2卷"))
  await expect(verifyLegacyPages(root, [snapshot(1)])).rejects.toThrow("检索中有重复章号：第1章")
})

it("旧认知 JSON 损坏时保留原始文件并阻止迁移", async () => {
  const file = ".qmai/novel/cognition-state.json"
  const contents = JSON.stringify({ readerKnows: [], characters: [{ character: "林老师", knows: "访客已到" }] })
  await write(file, contents)

  await expect(verifyLegacyPages(root, [snapshot(1)])).rejects.toThrow("旧 cognition-state.json 格式损坏")
  expect(await readFile(join(root, file), "utf8")).toBe(contents)
})
