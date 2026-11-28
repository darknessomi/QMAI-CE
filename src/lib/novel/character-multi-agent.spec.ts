import { describe, expect, it, vi } from "vitest"
import { createDeferred, flushMicrotasks } from "@/test-helpers/deferred"
import {
  buildCharacterAgentPlans,
  buildCharacterAgentSystemPrompt,
  buildCharacterPlannerSystemPrompt,
  buildCharacterPlannerUserPrompt,
  parseCharacterPlannerResult,
  runCharacterMultiAgent,
} from "./character-multi-agent"

describe("人物小传任务规划", () => {
  it("从含多个代码块的回复中读取角色，去除重复和无效名字", () => {
    const result = parseCharacterPlannerResult([
      "```text\n这里没有角色名单\n```",
      "```json",
      JSON.stringify({
        characters: [
          { name: " 陆清 ", roleType: "主角" },
          { name: "陆清", roleType: "主角" },
          { name: "李春", roleType: "城门守卫" },
          { name: "" },
          { name: "长".repeat(21), roleType: "盟友" },
          null,
        ],
      }),
      "```",
    ].join("\n"))

    expect(result.characters).toEqual([
      { name: "陆清", roleType: "主角" },
      { name: "李春", roleType: "配角" },
    ])
    const [lead, guard] = buildCharacterAgentPlans(result, "为两人写小传", "城池三面环水")
    expect(lead.taskPrompt).toContain("请为「陆清（主角）」撰写完整的人物小传")
    expect(lead.taskPrompt).toContain("城池三面环水")
    expect(guard.taskPrompt).toContain("为两人写小传")
    expect(buildCharacterAgentSystemPrompt(guard)).toContain("## 李春（配角）")
  })

  it("无角色资料的提示语明确允许返回空结果，并限定名单大小", () => {
    expect(buildCharacterPlannerSystemPrompt()).toContain("只输出角色清单 JSON")
    expect(buildCharacterPlannerUserPrompt({ userPrompt: "先确认角色", projectContext: " " }))
      .toContain("当前无已有大纲内容")
    expect(buildCharacterPlannerUserPrompt({ userPrompt: "列出角色", projectContext: " 有两名守卫 " }))
      .toContain("## 已有项目大纲/记忆\n有两名守卫")
    expect(parseCharacterPlannerResult("尚未决定人物")).toEqual({ characters: [] })
    expect(parseCharacterPlannerResult('{"characters":[')).toEqual({ characters: [] })
    expect(parseCharacterPlannerResult('{"characters":"陆清"}')).toEqual({ characters: [] })

    const raw = JSON.stringify({
      characters: Array.from({ length: 22 }, (_, index) => ({ name: `角色${index + 1}`, roleType: "盟友" })),
    })
    const { characters } = parseCharacterPlannerResult(raw)
    expect(characters).toHaveLength(20)
    expect(characters.at(-1)).toEqual({ name: "角色20", roleType: "盟友" })
  })
})

describe("并行生成人物小传", () => {
  it("限制同时生成数量，单个失败后继续处理，并按原规划顺序组装结果", async () => {
    const plans = buildCharacterAgentPlans({ characters: [
      { name: "陆清", roleType: "主角" },
      { name: "李春", roleType: "盟友" },
      { name: "何春", roleType: "反派" },
      { name: "叶落", roleType: "配角" },
    ] }, "补全资料", "")
    const responses = plans.map(() => createDeferred<string>())
    const onCharacterStart = vi.fn()
    const onCharacterComplete = vi.fn()
    const onCharacterError = vi.fn()
    const running = runCharacterMultiAgent({
      plans, maxConcurrency: 2,
      runCharacterAgent: (plan) => responses[plan.index].promise,
      onCharacterStart, onCharacterComplete, onCharacterError,
    })
    expect(onCharacterStart.mock.calls.map(([plan]) => plan.characterName)).toEqual(["陆清", "李春"])
    responses[1].reject(new Error("上游超时"))
    await flushMicrotasks()
    expect(onCharacterStart.mock.calls.map(([plan]) => plan.characterName)).toEqual(["陆清", "李春", "何春"])
    responses[2].resolve("## 何春(反派)\n\n故城主人")
    await flushMicrotasks()
    responses[3].resolve("## 其他标题\n\n新来的驿卒")
    responses[0].resolve("  河岸向导  ")

    const result = await running
    expect(result.failedCharacters).toEqual([{ plan: plans[1], error: "上游超时" }])
    expect(onCharacterError).toHaveBeenCalledWith(plans[1], expect.objectContaining({ message: "上游超时" }))
    expect(onCharacterComplete).toHaveBeenCalledTimes(3)
    expect(result.characters.map(({ fileName }) => fileName)).toEqual([
      "角色-主角-陆清.md", "角色-反派-何春.md", "角色-配角-叶落.md",
    ])
    expect(result.combinedMarkdown).toBe("## 陆清（主角）\n\n河岸向导\n\n---\n\n## 何春（反派）\n\n故城主人\n\n---\n\n## 叶落（配角）\n\n新来的驿卒")
  })

  it("空名单不调用生成端，符合格式的标题原样保留", async () => {
    const runCharacterAgent = vi.fn(async () => "## 陆清（主角）\n\n河岸向导")
    expect(await runCharacterMultiAgent({ plans: [], runCharacterAgent })).toEqual({
      characters: [], failedCharacters: [], combinedMarkdown: "",
    })
    expect(runCharacterAgent).not.toHaveBeenCalled()
    const plans = buildCharacterAgentPlans({ characters: [{ name: "陆清", roleType: "主角" }] }, "补全资料", "")
    expect((await runCharacterMultiAgent({ plans, runCharacterAgent })).combinedMarkdown)
      .toBe("## 陆清（主角）\n\n河岸向导")
  })
})
