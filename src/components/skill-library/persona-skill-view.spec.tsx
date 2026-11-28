// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import {
  personaSkillLockKey,
  withPersonaSkillLock,
  __resetPersonaSkillLocksForTesting,
} from "@/lib/novel/persona-skill-store"
import { PersonaSkillView } from "./persona-skill-view"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const io = vi.hoisted(() => ({ files: new Map<string, string>(), writes: 0 }))

vi.mock("@/commands/fs", () => ({
  readFile: async (path: string) => {
    if (!io.files.has(path)) throw new Error(`文件缺失：${path}`)
    return io.files.get(path)!
  },
  writeFileAtomic: async (path: string, contents: string) => {
    io.writes += 1
    io.files.set(path, contents)
  },
  deleteFile: async (path: string) => { io.files.delete(path) },
  // 加固后的 store 靠 fileExists 区分「索引不存在」（可安全当空索引）与
  // 「存在但读不出来」（拒绝写，绝不覆盖）。不 mock 它会掉进真实 Tauri invoke。
  fileExists: async (path: string) => io.files.has(path),
  createDirectory: async () => {},
  listDirectory: async (dir: string) => {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`
    const nodes = new Map<string, { name: string; path: string; is_dir: boolean }>()
    for (const path of io.files.keys()) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length)
      const head = rest.split("/")[0]
      const childPath = `${prefix}${head}`
      nodes.set(childPath, { name: head, path: childPath, is_dir: rest.includes("/") })
    }
    return [...nodes.values()]
  },
}))

// 视图只需要「重新整理研究文件」「把候选人物建档」「把误建档的人退回候选」三个动作
// 来自学习模块；整块 mock 掉，免得把 llm-client / Tauri 那串东西拖进 jsdom。
const learning = vi.hoisted(() => ({
  promoteLocal: vi.fn(async () => ({ id: "小紫" })),
  deleteSighting: vi.fn(async () => true),
  demote: vi.fn(async () => true),
  regenerateResearch: vi.fn(async () => true),
}))

vi.mock("@/lib/novel/persona-skill-learning", () => ({
  regeneratePersonaSkillResearch: learning.regenerateResearch,
  promotePersonaSightingLocal: learning.promoteLocal,
  deletePersonaSighting: learning.deleteSighting,
  demotePersonaSkillToSighting: learning.demote,
  /*
   * 保存路径必须**真实跑一遍**：这一组用例要验证的正是「正文与 editedByUser
   * 在同一把锁内写入」。mock 成空函数等于把被测对象换成 `() => {}`，
   * 用例永远绿、功能永远错。这里用纯文本重建 + store 的真实保存，
   * 只省掉 learning 模块拖进来的 llm-client / Tauri 依赖。
   */
  savePersonaSkillProfileByUser: async (input: {
    projectPath: string
    id: string
    fields: Record<string, string>
    roleType?: string
  }) => {
    const { applyPersonaProfileEdits } = await import("@/lib/novel/persona-skill-profile")
    const store = await import("@/lib/novel/persona-skill-store")
    const previous = await store.readPersonaSkillDocument(input.projectPath, input.id)
    const base = previous.trim() ? previous : `# ${input.id} · 人物 Skill\n`
    return store.savePersonaSkillDocumentByUser(
      input.projectPath,
      input.id,
      applyPersonaProfileEdits(base, input.fields),
    )
  },
}))

const project = "C:/project"
const indexFile = `${project}/.qmai/persona-skills/index.json`

function writeIndex(skills: unknown[]) {
  io.files.set(indexFile, JSON.stringify({ version: 1, skills }))
}

function meta(overrides: Record<string, unknown> = {}) {
  return {
    id: "林清越",
    characterName: "林清越",
    aliases: [],
    roleType: "男主",
    tier: "major",
    pinned: false,
    status: "active",
    firstChapter: 1,
    lastChapter: 3,
    appearanceCount: 3,
    createdChapter: 1,
    lastLearnedChapter: 3,
    skillRevision: 1,
    editedByUser: false,
    hasResearch: false,
    updatedAt: "2026-10-10T00:00:00.000Z",
    ...overrides,
  }
}

function readIndex(): { skills: Array<Record<string, unknown>> } {
  return JSON.parse(io.files.get(indexFile)!)
}

async function renderView() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(<PersonaSkillView />)
  })
  await flushEffects()
  return { container, root }
}

function cleanup(root: Root, container: HTMLElement) {
  act(() => root.unmount())
  document.body.removeChild(container)
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function getButton(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
    (button) => button.textContent?.trim() === label,
  )
}

/** 自动保存有 800ms 去抖：等它真的写盘。 */
async function waitForAutosave() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 950))
  })
  await flushEffects()
}

async function click(element: HTMLElement | null) {
  await act(async () => {
    element?.click()
  })
  await flushEffects()
}

async function changeProfileStatus(container: HTMLElement, choice: string) {
  const select = container.querySelector<HTMLSelectElement>('header select[aria-label="人物状态"]')!
  await act(async () => {
    select.value = choice
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await flushEffects()
  return select
}

describe("PersonaSkillView", () => {
  beforeEach(() => {
    useWikiStore.getState().setPersonaOutlinePane(null)
    io.files.clear()
    io.writes = 0
    learning.promoteLocal.mockClear()
    learning.deleteSighting.mockClear()
    learning.demote.mockClear()
    // 占锁那条用例若在断言前失败，锁链会留在模块级 locks Map 里，
    // 把后面所有用例一起挂死（报出来的是假失败）。每条都从干净锁表开始。
    __resetPersonaSkillLocksForTesting()
    useWikiStore.getState().setProject({ id: "p1", name: "测试项目", path: project })
    useWikiStore.getState().setActiveView("personaSkillLibrary")
    useWikiStore.getState().setPersonaSkillLibraryDraftDirty(false)
  })

  it("按 index.json 渲染卡片", async () => {
    writeIndex([meta(), meta({ id: "沈砚", characterName: "沈砚", tier: "minor", roleType: "配角" })])
    const { container, root } = await renderView()

    expect(container.querySelector('[data-testid="persona-skill-view"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-card-林清越"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-card-沈砚"]')).not.toBeNull()

    cleanup(root, container)
  })

  it("没有档案时给出「点提取记忆会自动建档」的空态", async () => {
    const { container, root } = await renderView()
    expect(container.textContent).toContain("提取记忆")
    cleanup(root, container)
  })

  it("点绿勾把 pinned 写进 index.json，并把档位升成 major", async () => {
    writeIndex([meta({ characterName: "沈砚", id: "沈砚", tier: "minor", roleType: "配角" })])
    const { container, root } = await renderView()

    expect(container.querySelectorAll('[data-testid="persona-skill-card-沈砚"] button')).toHaveLength(1)
    await click(getButton(container, "打开档案")!)
    const pin = container.querySelector<HTMLInputElement>('header [data-testid="persona-mark-important"]')!
    expect(pin.checked).toBe(false)

    await click(pin)

    const stored = readIndex().skills[0]
    expect(stored.pinned).toBe(true)
    expect(stored.tier).toBe("major")
    expect(pin.checked).toBe(true)

    cleanup(root, container)
  })

  it("再点一次取消绿勾", async () => {
    writeIndex([meta({ pinned: true })])
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案")!)
    await click(container.querySelector('header [data-testid="persona-mark-important"]'))

    expect(readIndex().skills[0].pinned).toBe(false)
    expect(readIndex().skills[0].tier).toBe("major") // 男主本来就是 major

    cleanup(root, container)
  })

  it("打开档案后按表单保存：写回 SKILL.md 并把 editedByUser 置真", async () => {
    writeIndex([meta()])
    io.files.set(
      `${project}/.qmai/persona-skills/林清越/SKILL.md`,
      "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n原始内容。\n",
    )
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案") ?? null)

    // E2：全部卡片同页可见，这里取一张普通文本卡验证「表单保存」
    const field = container.querySelector<HTMLTextAreaElement>('[data-testid="persona-field-背景"]')!
    expect(field).not.toBeNull()
    expect(container.textContent).toContain("势力组织")

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(field, "沉得住气，不轻易表态。")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await flushEffects()
    // 自动保存：不再有「未保存」提示，800ms 后直接写盘

    await waitForAutosave()

    const saved = io.files.get(`${project}/.qmai/persona-skills/林清越/SKILL.md`)!
    expect(saved).toContain("## 背景")
    expect(saved).toContain("沉得住气，不轻易表态。")
    // 既有分区必须原样保留：表单保存是在旧文档上重建，不是从零拼一份
    expect(saved).toContain("## 怎么说话")
    expect(saved).toContain("原始内容。")
    expect(readIndex().skills[0].editedByUser).toBe(true)
    expect(readIndex().skills[0].skillRevision).toBe(2)

    cleanup(root, container)
  })

  it("切换自动更新只保存开关，回退时恢复上一版的正文并保留开关", async () => {
    const dir = `${project}/.qmai/persona-skills/林清越`
    const current = "# 林清越 · 人物 Skill\n\n## 当前状态\n\n驻守渡口。\n"
    const previous = "# 林清越 · 人物 Skill\n\n## 当前状态\n\n正在赶往渡口。\n"
    const history = `${dir}/references/history/r000001.md`
    writeIndex([meta({ skillRevision: 2 })])
    io.files.set(`${dir}/SKILL.md`, current)
    io.files.set(history, previous)
    const { container, root } = await renderView()
    try {
      await click(getButton(container, "打开档案")!)
      await click(container.querySelector('[data-testid="persona-page-relation"]'))
      const toggle = () => container.querySelector<HTMLInputElement>('[data-testid="persona-auto-update"]')!
      expect(toggle().checked).toBe(true)
      await click(toggle())
      expect(readIndex().skills[0]).toMatchObject({ autoUpdate: false, skillRevision: 2 })
      expect(toggle().checked).toBe(false)
      expect(io.files.get(`${dir}/SKILL.md`)).toBe(current)

      await click(container.querySelector('[data-testid="persona-skill-restore"]'))
      expect(io.files.get(`${dir}/SKILL.md`)).toBe(previous)
      expect(io.files.has(history)).toBe(false)
      expect(readIndex().skills[0]).toMatchObject({ autoUpdate: false, skillRevision: 3 })
      expect(container.querySelector<HTMLTextAreaElement>('[data-testid="persona-live-当前状态"]')?.value)
        .toContain("正在赶往渡口。")
      expect(container.textContent).toContain("暂无可回退版本")
      await click(toggle())
      expect(readIndex().skills[0]).toMatchObject({ autoUpdate: true, skillRevision: 3 })
      expect(io.files.get(`${dir}/SKILL.md`)).toBe(previous)
    } finally {
      cleanup(root, container)
    }
  })

  it("已建档的重要人物可重新整理现有研究文件并查看更新结果", async () => {
    const directory = `${project}/.qmai/persona-skills/林清越`
    const reference = `${directory}/references/research/voice.md`
    writeIndex([meta({ pinned: true, hasResearch: true })])
    io.files.set(`${directory}/SKILL.md`, "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n回答简短。")
    io.files.set(reference, "旧口吻观察")
    learning.regenerateResearch.mockClear().mockImplementationOnce(async () => {
      io.files.set(reference, "新口吻观察")
      return true
    })
    const { container, root } = await renderView()
    try {
      await click(getButton(container, "打开档案")!)
      await click(container.querySelector('[data-testid="persona-page-research"]'))
      expect(container.textContent).toContain("旧口吻观察")
      await click(getButton(container, "重新整理研究文件")!)
      expect(learning.regenerateResearch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        projectPath: project, id: "林清越",
      }))
      expect(container.textContent).toContain("新口吻观察")
      expect(container.textContent).not.toContain("旧口吻观察")
    } finally {
      cleanup(root, container)
    }
  })

  it("档案页签把 SKILL.md 的分区回填成结构化字段", async () => {
    writeIndex([meta()])
    io.files.set(
      `${project}/.qmai/persona-skills/林清越/SKILL.md`,
      [
        "---",
        "character: 林清越",
        "role: 男主",
        "---",
        "",
        "# 林清越 · 人物 Skill",
        "",
        "## 性别",
        "",
        "男",
        "",
        "## 势力组织",
        "",
        "青云会",
        "",
        "## 关系网",
        "",
        "沈砚：旧识（互相提防）",
        "",
        "## 怎么说话",
        "",
        "句子短。",
        "",
        "## 补充（截至第 3 章）",
        "",
        "右肩有旧伤。",
        "",
      ].join("\n"),
    )
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案") ?? null)

    expect(container.querySelector<HTMLInputElement>('[data-testid="persona-field-性别"]')!.value).toBe("男")
    expect(container.querySelector<HTMLInputElement>('[data-testid="persona-field-势力组织"]')!.value).toBe("青云会")

    // 语言与行为卡：5 条演技字段 + AI 追加的「补充」段（E2 下同页可见，无需切页签）
    await click(container.querySelector('[data-testid="persona-page-act"]'))
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="persona-field-怎么说话"]')!.value).toBe(
      "句子短。",
    )
    expect(container.textContent).toContain("右肩有旧伤。")

    // 关系：把「对象：关系（性质）」拆成一行一条
    await click(container.querySelector('[data-testid="persona-page-relation"]'))
    const relations = container.querySelector(".ui-test-persona-relations")!
    expect(relations.textContent).toContain("沈砚")
    expect(relations.textContent).toContain("旧识")
    expect(relations.textContent).toContain("互相提防")

    cleanup(root, container)
  })

  it("「当前状态」卡展示提取记忆投影的四段动态内容", async () => {
    writeIndex([meta()])
    io.files.set(
      `${project}/.qmai/persona-skills/林清越/SKILL.md`,
      [
        "# 林清越 · 人物 Skill",
        "",
        "## 怎么说话",
        "",
        "句子短。",
        "",
        "## 当前状态",
        "",
        "第 7 章：右肩受伤，被困在码头",
        "",
        "## 出场组织",
        "",
        "青云会：成员（第 7 章）",
        "",
        "## 认知变化",
        "",
        "第 7 章：林清越知道账本是假的",
        "",
        "## 关系变化",
        "",
        "第 7 章：与 沈砚 关系 → 怀疑",
        "",
      ].join("\n"),
    )
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案") ?? null)

    await click(container.querySelector('[data-testid="persona-page-relation"]'))
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="persona-live-当前状态"]')!.value,
    ).toContain("右肩受伤")
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="persona-live-出场组织"]')!.value,
    ).toContain("青云会：成员")
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="persona-live-认知变化"]')!.value,
    ).toContain("知道账本是假的")
    expect(
      container.querySelector<HTMLTextAreaElement>('[data-testid="persona-live-关系变化"]')!.value,
    ).toContain("与 沈砚 关系")

    cleanup(root, container)
  })

  it("原始 Markdown 卡仍可整篇编辑", async () => {
    writeIndex([meta()])
    const docPath = `${project}/.qmai/persona-skills/林清越/SKILL.md`
    io.files.set(docPath, "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n原始内容。\n")
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案") ?? null)

    await click(container.querySelector('[data-testid="persona-page-research"]'))
    const editor = container.querySelector<HTMLTextAreaElement>('[data-testid="persona-skill-editor"]')!
    expect(editor.value).toContain("原始内容。")

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(editor, "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n用户改过的内容。\n")
      editor.dispatchEvent(new Event("input", { bubbles: true }))
    })

    await waitForAutosave()
    expect(editor.value).toContain("用户改过的内容。")
    expect(io.files.get(docPath)).toContain("原始内容。")
    await click(container.querySelector('[data-testid="persona-raw-save"]'))

    expect(io.files.get(docPath)).toContain("用户改过的内容。")
    expect(readIndex().skills[0].editedByUser).toBe(true)

    cleanup(root, container)
  })

  it("原文与表格共用草稿，跨页编辑保留自定义段落和清空的字段", async () => {
    writeIndex([meta()])
    const path = `${project}/.qmai/persona-skills/林清越/SKILL.md`
    io.files.set(path, "# 林清越\n\n## 背景\n\n旧背景。\n")
    const { container, root } = await renderView()
    await click(getButton(container, "打开档案") ?? null)
    async function edit(selector: string, text: string) {
      await act(async () => {
        const input = container.querySelector<HTMLTextAreaElement>(selector)!
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
    }
    await click(container.querySelector('[data-testid="persona-page-research"]'))
    await edit('[data-testid="persona-skill-editor"]', io.files.get(path)! + "\n## 作者笔记\n\n留给第三卷。\n")
    await click(container.querySelector('[data-testid="persona-page-profile"]'))
    await edit('[data-testid="persona-field-背景"]', "")
    await waitForAutosave()
    expect(io.files.get(path)).toContain("留给第三卷。")
    expect(io.files.get(path)).not.toContain("旧背景。")
    cleanup(root, container)
  })

  it("从人物档案重开保存的 HTML 原文", async () => {
    const ref = "人物小传/角色-男主-林清越.html"
    const path = `${project}/wiki/outlines/${ref}`
    writeIndex([meta({ outlineRefs: [ref] })])
    useWikiStore.getState().setFileTree([{ path, name: "角色-男主-林清越.html", is_dir: false }])
    const { container, root } = await renderView()
    await click(getButton(container, "打开档案") ?? null)
    await click(getButton(container, ref) ?? null)
    expect(useWikiStore.getState()).toMatchObject({ selectedFile: path, activeView: "sources", personaOutlinePane: null })
    cleanup(root, container)
  })

  it("状态筛选：点「归档」只剩归档的人", async () => {
    writeIndex([
      meta(),
      meta({ id: "路人", characterName: "路人", status: "archived" }),
    ])
    const { container, root } = await renderView()

    await click(getButton(container, "归档 1") ?? null)

    expect(container.querySelector('[data-testid="persona-skill-card-路人"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-card-林清越"]')).toBeNull()

    cleanup(root, container)
  })

  it("搜索框按人物名过滤", async () => {
    writeIndex([meta(), meta({ id: "沈砚", characterName: "沈砚" })])
    const { container, root } = await renderView()

    const input = container.querySelector<HTMLInputElement>('[data-testid="persona-skill-search-input"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
      setter?.call(input, "沈")
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "沈" }))
    })
    await flushEffects()

    expect(container.querySelector('[data-testid="persona-skill-card-沈砚"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-card-林清越"]')).toBeNull()

    cleanup(root, container)
  })

  it("保存档案：正文与 editedByUser 在同一把锁内写入", async () => {
    writeIndex([meta()])
    const docPath = `${project}/.qmai/persona-skills/林清越/SKILL.md`
    io.files.set(docPath, "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n原始内容。\n")
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案") ?? null)

    const field = container.querySelector<HTMLTextAreaElement>('[data-testid="persona-field-背景"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(field, "用户改过的内容。")
      field.dispatchEvent(new Event("input", { bubbles: true }))
    })

    // 先自己占住锁，模拟「后台学习正在跑」
    let release!: () => void
    const held = withPersonaSkillLock(
      personaSkillLockKey(project),
      () => new Promise<void>((resolve) => { release = () => resolve() }),
    )

    await waitForAutosave()

    // 锁还被占着 —— 正文必须一字未动，证明「写正文」也在锁内。
    // 若实现是「先写正文、再单独取锁改标志」，这里会提前看到用户那句话。
    expect(io.files.get(docPath)).toContain("原始内容。")
    expect(io.files.get(docPath)).not.toContain("用户改过的内容。")

    release()
    await act(async () => { await held })
    await flushEffects()

    expect(io.files.get(docPath)).toContain("用户改过的内容。")
    expect(readIndex().skills[0].editedByUser).toBe(true)
    expect(readIndex().skills[0].skillRevision).toBe(2)

    cleanup(root, container)
  })

  it("出场频次分析：只列低出场/潜伏/归档者，且不写盘", async () => {
    writeIndex([
      meta({ id: "主角", characterName: "主角", appearanceCount: 3, status: "active" }),
      meta({ id: "低出场", characterName: "低出场", appearanceCount: 1, status: "active" }),
      meta({ id: "潜伏者", characterName: "潜伏者", appearanceCount: 5, status: "dormant" }),
      meta({ id: "归档者", characterName: "归档者", appearanceCount: 6, status: "archived" }),
    ])
    const { container, root } = await renderView()

    await click(container.querySelector('[data-testid="persona-skill-analysis-toggle"]'))
    await flushEffects()

    expect(container.querySelector('[data-testid="persona-skill-analysis"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-analysis-低出场"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-skill-analysis-潜伏者"]')).not.toBeNull()
    const archived = container.querySelector<HTMLElement>('[data-testid="persona-skill-analysis-归档者"]')
    expect(archived).not.toBeNull()
    expect(archived!.textContent).toContain("建议归档")
    expect(container.querySelector('[data-testid="persona-skill-analysis-主角"]')).toBeNull()
    // 只读面板：绝不允许写盘
    expect(io.writes).toBe(0)

    cleanup(root, container)
  })

  it("列表、筛选计数和分析展示手动状态，手动归档不产生自动归档建议", async () => {
    writeIndex([
      meta({ id: "程澄", characterName: "程澄", status: "active", manualStatus: "archived" }),
      meta({ id: "沈砚", characterName: "沈砚", status: "archived", manualStatus: "active" }),
    ])
    const { container, root } = await renderView()
    await click(getButton(container, "归档 1")!)
    expect(container.querySelector('[data-testid="persona-skill-card-程澄"]')?.textContent).toContain("归档")
    expect(container.querySelector('[data-testid="persona-skill-card-沈砚"]')).toBeNull()
    await click(container.querySelector('[data-testid="persona-skill-analysis-toggle"]'))
    const card = container.querySelector('[data-testid="persona-skill-analysis-程澄"]')
    expect(card?.textContent).toContain("手动设置")
    expect(card?.textContent).not.toContain("建议归档")
    expect(container.querySelector('[data-testid="persona-skill-analysis-沈砚"]')).toBeNull()
    expect(io.writes).toBe(0)
    cleanup(root, container)
  })

  it("候选人物区渲染未建档人物，点「建档」走本地即时建档（不调模型）", async () => {
    io.files.set(
      `${project}/.qmai/persona-skills/sightings.json`,
      JSON.stringify({
        version: 1,
        sightings: [
          {
            characterName: "小紫",
            aliases: ["紫儿"],
            roleType: "",
            appearanceCount: 2,
            firstChapter: 1,
            lastChapter: 4,
            chapters: [1, 4],
          },
        ],
      }),
    )
    const { container, root } = await renderView()

    // E2 起候选区默认折叠，先展开再断言
    await click(container.querySelector('[data-testid="persona-skill-candidates-toggle"]'))
    const candidate = container.querySelector<HTMLElement>('[data-testid="persona-skill-candidate-小紫"]')
    expect(candidate).not.toBeNull()
    expect(candidate!.textContent).toContain("小紫")
    expect(candidate!.textContent).toContain("出场 2 章")
    expect(candidate!.querySelector('input[type="checkbox"]')).toBeNull()
    expect(candidate!.textContent).toContain("建档")

    await click(container.querySelector('[data-testid="persona-skill-promote-小紫"]'))
    await flushEffects()

    expect(learning.promoteLocal).toHaveBeenCalledTimes(1)
    expect(learning.promoteLocal).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: project, characterName: "小紫" }),
    )

    cleanup(root, container)
  })

  it("候选人物提供删除，确认后调用 deletePersonaSighting", async () => {
    writeIndex([])
    io.files.set(
      `${project}/.qmai/persona-skills/sightings.json`,
      JSON.stringify({
        version: 1,
        sightings: [
          {
            characterName: "小紫",
            aliases: [],
            roleType: "",
            appearanceCount: 2,
            firstChapter: 1,
            lastChapter: 2,
            chapters: [1, 2],
          },
        ],
      }),
    )
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    const { container, root } = await renderView()

    // 候选区默认折叠，先展开
    await click(container.querySelector('[data-testid="persona-skill-candidates-toggle"]'))
    await click(container.querySelector('[data-testid="persona-skill-delete-sighting-小紫"]'))
    await flushEffects()

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(learning.deleteSighting).toHaveBeenCalledWith({
      projectPath: project,
      characterName: "小紫",
    })

    confirmSpy.mockRestore()
    cleanup(root, container)
  })

  it("H2：三态切换，并排与 MD 都能看到 MD 编辑器", async () => {
    writeIndex([meta()])
    io.files.set(
      `${project}/.qmai/persona-skills/林清越/SKILL.md`,
      "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n句子短。\n",
    )
    const { container, root } = await renderView()
    await click(getButton(container, "打开档案") ?? null)

    // 默认表格态：没有 MD 编辑器
    expect(container.querySelector('[data-testid="persona-md-editor"]')).toBeNull()

    await click(container.querySelector('[data-testid="persona-viewmode-split"]'))
    // MD 现在是「整页文档」视图（无页签、点开即编辑）
    expect(container.querySelector('[data-testid="persona-doc-view"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-doc-field-怎么说话"]')).not.toBeNull()
    // 并排时表格仍在同屏
    expect(container.querySelector('[data-testid="persona-field-性别"]')).not.toBeNull()

    await click(container.querySelector('[data-testid="persona-viewmode-md"]'))
    expect(container.querySelector('[data-testid="persona-md-editor"]')).not.toBeNull()
    // 只看 MD 时表格被隐藏
    expect(container.querySelector('[data-testid="persona-field-性别"]')).toBeNull()

    cleanup(root, container)
  })

  it("H2：并排时表格与 MD 同屏，且 MD 由字段实时生成", async () => {
    writeIndex([meta()])
    io.files.set(
      `${project}/.qmai/persona-skills/林清越/SKILL.md`,
      "# 林清越 · 人物 Skill\n\n## 怎么说话\n\n句子短。\n",
    )
    const { container, root } = await renderView()
    await click(getButton(container, "打开档案") ?? null)
    await click(container.querySelector('[data-testid="persona-viewmode-split"]'))

    // 表格那一半与 MD 那一半同时存在
    expect(container.querySelector('[data-testid="persona-field-性别"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="persona-md-editor"]')).not.toBeNull()
    // 文档里能看到表格里的内容
    expect(container.querySelector('[data-testid="persona-doc-view"]')!.textContent).toContain("怎么说话")
    expect(container.querySelector('[data-testid="persona-doc-field-怎么说话"]')!.textContent).toContain("句子短。")

    cleanup(root, container)
  })

  it("从顶栏状态菜单移入候选，确认后调用 demotePersonaSkillToSighting", async () => {
    writeIndex([meta({ id: "小紫", characterName: "小紫", appearanceCount: 2 })])
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案")!)
    const select = await changeProfileStatus(container, "candidate")

    expect(Array.from(select.querySelectorAll(":scope > option"), (item) => item.textContent)).toEqual([
      "自动（活跃）", "活跃", "潜伏", "归档", "候选（待建档）",
    ])
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining("可自动重新建档"))
    expect(learning.demote).toHaveBeenCalledWith({ projectPath: project, id: "小紫" })

    confirmSpy.mockRestore()
    cleanup(root, container)
  })

  it("档案被其他操作移走时，顶栏保留原选项并提示状态保存失败", async () => {
    writeIndex([meta({ manualStatus: "dormant" })])
    const { container, root } = await renderView()
    await click(getButton(container, "打开档案")!)
    writeIndex([])
    const select = await changeProfileStatus(container, "archived")

    expect(select.value).toBe("dormant")
    expect(container.querySelector("header")?.textContent).toContain("状态保存失败")
    expect(io.writes).toBe(0)
    cleanup(root, container)
  })

  it("「移回候选」在确认框被取消时一个字节都不写", async () => {
    writeIndex([meta({ id: "小紫", characterName: "小紫", manualStatus: "dormant" })])
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false)
    const { container, root } = await renderView()

    await click(getButton(container, "打开档案")!)
    const select = await changeProfileStatus(container, "candidate")

    expect(learning.demote).not.toHaveBeenCalled()
    expect(select.value).toBe("dormant")
    expect(io.writes).toBe(0)

    confirmSpy.mockRestore()
    cleanup(root, container)
  })
})
