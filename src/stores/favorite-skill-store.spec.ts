import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUILT_IN_DE_AI_SKILLS, loadDeAiSkillConfig } from "@/lib/novel/de-ai-skill-library"
import type { FavoriteSkillConfig } from "@/lib/novel/skill-favorite"
import { DEFAULT_SKILL_PRIORITY, type UserSkill } from "@/lib/novel/skill-library"
import { loadUserSkillConfig, USER_SKILL_CONFIG_FILE } from "@/lib/novel/user-skill-store"
import { createDeferred } from "@/test-helpers/deferred"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { useFavoriteSkillStore } from "./favorite-skill-store"
import { useWikiStore } from "./wiki-store"

const persistence = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), save: vi.fn() }))
vi.mock("@/lib/web-store", () => ({ getStore: async () => persistence }))
vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)
vi.mock("@tauri-apps/api/path", async () => ({ join: (await import("node:path")).join }))

let files: Awaited<ReturnType<typeof createTempProject>>
let stored: FavoriteSkillConfig | undefined

const skill: UserSkill = {
  id: "skill:watch",
  name: "city-gates",
  displayName: "城门巡守",
  description: "角色服从换岗顺序",
  kind: ["structure"],
  stages: ["drafting"],
  modes: ["standard"],
  content: "夜班交接后才能离开。",
  categoryId: "style-guide",
  priority: DEFAULT_SKILL_PRIORITY,
  tags: [],
  source: "uploaded",
}

const store = useFavoriteSkillStore.getState

async function openProject(id: string) {
  const path = `${files.path}/${id}`
  useWikiStore.setState({ project: { id, name: id, path } })
  await store().load(path)
  return path
}

beforeEach(async () => {
  files = await createTempProject("favorite-skill")
  stored = undefined
  persistence.get.mockReset().mockImplementation(async () => stored)
  persistence.set.mockReset().mockImplementation(async (_key, value: FavoriteSkillConfig) => { stored = value })
  persistence.save.mockReset().mockResolvedValue(undefined)
  useWikiStore.setState(useWikiStore.getInitialState())
  useFavoriteSkillStore.setState(useFavoriteSkillStore.getInitialState())
})

afterEach(async () => {
  vi.restoreAllMocks()
  await files.cleanup()
})

describe("跨项目技能收藏", () => {
  it("从链接文件固化正文和分类，并将快照复制到当前项目", async () => {
    const origin = await openProject("old")
    const linkedPath = `${origin}/skill.md`
    await writeFileRaw(linkedPath, "以换岗钟声结束本场。")
    await store().toggleFavorite({
      library: "writing",
      skill: { ...skill, source: "linked", linkedPath },
      originProjectPath: origin,
      writingCategories: [{ id: skill.categoryId, name: "场景结构" }],
    })
    const [favorite] = store().favorites
    expect(favorite).toMatchObject({
      originProjectPath: origin,
      source: "linked",
      snapshot: { name: skill.name, displayName: skill.displayName, content: "以换岗钟声结束本场。", category: "场景结构" },
    })
    await writeFileRaw(linkedPath, "已更新的文件规则。")

    const destination = await openProject("new")
    const oldVersion = useWikiStore.getState().dataVersion
    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: true })
    const copied = (await loadUserSkillConfig(destination)).skills.find(({ name }) => name === skill.displayName)
    expect(copied).toMatchObject({ name: skill.displayName, source: "uploaded", content: "以换岗钟声结束本场。" })
    expect(copied?.linkedPath).toBeUndefined()
    expect(useWikiStore.getState().dataVersion).toBe(oldVersion + 1)
    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: false, reason: "duplicate-name" })
    expect(await store().copyToCurrentProject("unknown")).toEqual({ ok: false })

    await store().removeFavorite(favorite.favoriteId)
    expect(store().isFavorited("writing", skill.id)).toBe(false)
    expect(stored?.favorites).toEqual([])
  })

  it("收藏内置去 AI 味技能时保留原版，复制后在项目中另建技能", async () => {
    const path = await openProject("book")
    const original = BUILT_IN_DE_AI_SKILLS[0]
    const selection = { ...original, name: "试改标题", content: "试改规则" }
    await store().toggleFavorite({ library: "de-ai", skill: selection, originProjectPath: path })
    expect(store().isFavorited("de-ai", original.id)).toBe(true)
    const [favorite] = store().favorites
    expect(favorite).toMatchObject({
      originProjectPath: "",
      snapshot: { name: original.name, content: original.content, templateId: original.templateId },
    })

    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: true })
    expect((await loadDeAiSkillConfig(path)).projectSkills).toMatchObject([{
      source: "project", name: original.name, content: original.content, templateId: original.templateId,
    }])
    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: false, reason: "duplicate-name" })
    await store().toggleFavorite({ library: "de-ai", skill: selection })
    expect(store().favorites).toEqual([])
  })

  it("项目切换后不应用来自旧项目的延迟结果", async () => {
    const path = await openProject("old")
    await store().toggleFavorite({ library: "writing", skill })
    const previous = stored
    const stale = createDeferred<FavoriteSkillConfig | undefined>()
    persistence.get.mockImplementationOnce(() => stale.promise)
    const loadingOldProject = store().load(path)
    expect(store().loading).toBe(true)
    const current = await openProject("current")
    stale.resolve({ version: 1, favorites: [] })
    await loadingOldProject

    expect(store().currentProjectPath).toBe(current)
    expect(store().favorites).toEqual(previous?.favorites)
    expect(store()).toMatchObject({ loaded: true, loading: false })
  })

  it("本地存储失败会撤销收藏状态变更，重试后仍可移除", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    await openProject("book")
    persistence.set.mockRejectedValue(new Error("存储空间不足"))
    await store().toggleFavorite({ library: "writing", skill })
    expect(store().favorites).toEqual([])

    persistence.set.mockImplementation(async (_key, config: FavoriteSkillConfig) => { stored = config })
    await store().toggleFavorite({ library: "writing", skill })
    const [favorite] = store().favorites
    expect(stored?.favorites).toEqual([favorite])

    persistence.set.mockRejectedValue(new Error("存储空间不足"))
    await store().removeFavorite(favorite.favoriteId)
    expect(store().favorites).toEqual([favorite])
  })

  it("缺少目标项目、正文为空或目录写入失败时保留收藏原件", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    await store().toggleFavorite({ library: "writing", skill })
    const [favorite] = store().favorites
    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: false, reason: "no-project" })
    const path = await openProject("book")
    await store().toggleFavorite({ library: "writing", skill: { ...skill, id: "empty", content: " " } })
    const empty = store().favorites.find(({ skillId }) => skillId === "empty")!
    expect(await store().copyToCurrentProject(empty.favoriteId)).toEqual({ ok: false, reason: "empty-content" })

    await realFs.createDirectory(`${path}/${USER_SKILL_CONFIG_FILE}`)
    expect(await store().copyToCurrentProject(favorite.favoriteId)).toEqual({ ok: false, reason: "write-failed" })
    expect(store().favorites).toEqual([favorite, empty])
  })
})
