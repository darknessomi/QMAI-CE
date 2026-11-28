import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import { buildDeAiRewriteMessages, buildDeAiSkillSystemPrompt, injectDeAiDirective, loadSmartDeAiSkill } from "./de-ai-adapter"
import type { ContextPack } from "./context-engine"

const resources = vi.hoisted(() => ({ directory: "" }))
vi.mock("@tauri-apps/api/path", async () => ({
  join: (await import("node:path")).join,
  resourceDir: async () => resources.directory,
}))
vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

let temp: Awaited<ReturnType<typeof createTempProject>>
let project: string

beforeEach(async () => {
  temp = await createTempProject("de-ai-resources")
  project = `${temp.path}/book`
  resources.directory = `${temp.path}/bundle`
  await writeFileRaw(`${resources.directory}/skills/good-writing/SKILL.md`, "  文章保留可核对的论据。  ")
  await writeFileRaw(`${resources.directory}/skills/de-ai-writing/SKILL.md`, "  情节保持原样。  ")
})

afterEach(async () => temp.cleanup())

describe("去 AI 味规则来源", () => {
  it.each([
    ["科普解释月相", "文章保留可核对的论据。"],
    ["写一篇电影评论", "文章保留可核对的论据。"],
    ["翻译这篇科普文章", "情节保持原样。"],
    ["续写下一章", "情节保持原样。"],
  ])("根据任务 %s 读取对应资源文件", async (task, expected) => {
    expect(await loadSmartDeAiSkill(project, task)).toBe(expected)
  })

  it("优先采用项目规则，空项目规则回退为场景规则", async () => {
    const custom = `${project}/de-ai-skill.txt`
    await writeFileRaw(custom, "\n项目中的旁白使用过去时。\n")
    expect(await loadSmartDeAiSkill(project, "写一篇科普")).toBe("项目中的旁白使用过去时。")
    await writeFileRaw(custom, "\n   \n")
    const context = { outline: "genre: xianxia" } as ContextPack
    expect(await loadSmartDeAiSkill(project, "润色这段", context)).toBe("情节保持原样。")
  })

  it("资源不可用时回退到内置提示词，校验改写正文并保留开关语义", async () => {
    resources.directory = `${temp.path}/missing-resources`
    expect(await loadSmartDeAiSkill(project, "改写")).toBeNull()
    expect(await loadSmartDeAiSkill(null, "改写")).toBeNull()
    const builtin = buildDeAiSkillSystemPrompt(null)
    expect(builtin.length).toBeGreaterThan(50)
    expect(buildDeAiSkillSystemPrompt(" \n ")).toBe(builtin)
    expect(() => buildDeAiRewriteMessages(" \n ")).toThrow("内容为空")
    const draft = "渡口的船仍停在原处。"
    expect(buildDeAiRewriteMessages(draft, "保留专名")).toEqual([
      { role: "system", content: "保留专名" },
      { role: "user", content: expect.stringContaining(draft) },
    ])
    expect(injectDeAiDirective(draft, false)).toBe(draft)
    expect(injectDeAiDirective(draft, true)).toMatch(/保持剧情一致[\s\S]+渡口的船仍停在原处。$/)
  })
})
