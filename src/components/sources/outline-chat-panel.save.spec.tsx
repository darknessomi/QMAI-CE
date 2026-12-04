// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as fs from "@/commands/fs"
import { AgentRunner } from "@/lib/agent/runner"
import type { AgentRunRecord } from "@/lib/agent/types"
import { GUIDE_DEMO_NOVELS, rememberGuideDemoNovel } from "@/lib/guide/guide-demo-novel"
import { useGuideStore } from "@/lib/guide/guide-store"
import { streamChat } from "@/lib/llm-client"
import { readChapterOutlineDraft } from "@/lib/novel/chapter-outline-draft"
import { fanficCanonPath } from "@/lib/novel/fanfic-canon"
import { useOutlineChatStore, type OutlineChatMessage } from "@/stores/outline-chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { createDeferred } from "@/test-helpers/deferred"
import { OutlineChatPanel } from "./outline-chat-panel"

vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(),
  ...(await import("@/test-helpers/fs-temp")).realFs,
  getFileSize: async (path: string) => (await (await import("node:fs/promises")).stat(path)).size,
}))
vi.mock("@/lib/llm-client", async (original) => ({
  ...await original<typeof import("@/lib/llm-client")>(),
  streamChat: vi.fn(),
}))

type ToolCall = AgentRunRecord["toolCalls"][number]
let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  useWikiStore.setState(useWikiStore.getInitialState())
  useOutlineChatStore.setState(useOutlineChatStore.getInitialState())
  project = await createTempProject("outline-save")
  useWikiStore.setState({ project: { id: "save-demo", name: "潮汐记", path: project.path } })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await project.cleanup()
})

async function mount(messages: OutlineChatMessage[]) {
  useOutlineChatStore.setState({
    loaded: true, activeConversationId: "outline-save",
    conversations: [{ id: "outline-save", title: "大纲资料", createdAt: 100, updatedAt: 100, messages }],
  })
  await act(async () => root.render(<OutlineChatPanel onClose={vi.fn()} />))
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const item = [...scope.querySelectorAll("button")].find(element => (
    element.getAttribute("aria-label") === label || element.textContent?.trim() === label
  ))
  if (!item) throw new Error(`未找到按钮「${label}」`)
  return item
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const activeMessage = () => useOutlineChatStore.getState().conversations[0].messages[0]

it("另存大纲前保留原文，确认后按所选文件夹保存并清除旧校验提示", async () => {
  await mount([{
    id: "outline-draft", role: "assistant",
    content: "# 渡口航运记录\n\n白天只准货船从东岸驶出。\n\n夜间停航。",
    outlineSaveReport: { fileName: "旧章纲.md", fileType: "chapter-outline", problems: ["还需核对章号"], repairAttempted: true },
  }])
  await act(async () => button("保存为大纲", host).click())
  expect(dialog()?.textContent).toContain("请确认文件分类和保存位置")
  expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)
  await act(async () => button("取消", dialog()!).click())
  expect(dialog()).toBeNull()
  expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)

  await act(async () => button("保存为大纲", host).click())
  const pathChoice = dialog()!.querySelector<HTMLSelectElement>("select")!
  await act(async () => {
    pathChoice.value = "材料"
    pathChoice.dispatchEvent(new Event("change", { bubbles: true }))
  })
  const expectedFolder = `${project.path}/wiki/outlines/材料/`
  await act(async () => {
    button("确认保存", dialog()!).click()
    await expect.poll(() => useWikiStore.getState().selectedFile).toEqual(expect.stringContaining(expectedFolder))
  })
  const saved = useWikiStore.getState().selectedFile!
  expect(saved).toMatch(/\.md$/)
  expect(await readFileRaw(saved)).toContain("白天只准货船从东岸驶出。")
  expect(useWikiStore.getState().fileTree.some(item => item.name === "wiki")).toBe(true)
  expect(activeMessage().outlineSaveReport).toBeUndefined()
  expect(dialog()).toBeNull()
})

it("新手引导预填示例需求，未配置模型也能生成并保存示例卷纲", async () => {
  const previousGuide = useGuideStore.getState()
  const demo = GUIDE_DEMO_NOVELS[0]
  const request = vi.spyOn(AgentRunner.prototype, "run")
  useGuideStore.setState({ status: "running" })
  rememberGuideDemoNovel(demo)
  try {
    await mount([])
    await act(async () => button("生成小说大纲", host).click())
    const inspiration = dialog()?.querySelector<HTMLTextAreaElement>('[aria-label="故事灵感/处理要求"]')
    expect(inspiration?.value).toContain(demo.name)
    await act(async () => button("提交需求", dialog()!).click())
    expect(dialog()).toBeNull()
    expect(host.textContent).toContain(`《${demo.name}》全书卷纲`)
    expect(host.textContent).toContain("没有调用模型、没有消耗 Token")
    expect(request).not.toHaveBeenCalled()
    expect(streamChat).not.toHaveBeenCalled()
    expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)
    await act(async () => button("保存为大纲", host).click())
    await act(async () => {
      button("确认保存", dialog()!).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toMatch(/\.md$/)
    })
    expect(await readFileRaw(useWikiStore.getState().selectedFile!)).toContain(`《${demo.name}》全书卷纲`)
    expect(request).not.toHaveBeenCalled()
  } finally {
    useGuideStore.setState(previousGuide)
  }
})

it.each(["plan", "discuss"] as const)("大纲向导按 %s 模式提交需求，先讨论再写文件", async (mode) => {
  configureOutlineModel("standard")
  useWikiStore.setState({ outlineWorkflowMode: mode })
  const generation = vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (_config, _registry, _messages, callbacks) => {
    const finalText = mode === "plan"
      ? `<!-- outline_plan -->\n${JSON.stringify({ status: "needs_input", module: "完整新书规划", elements: [], missing: ["主角目标"], questions: [] })}\n<!-- /outline_plan -->`
      : `<!-- outline_discuss -->\n${JSON.stringify({ status: "ready", module: "完整新书规划", judgment: "渡口主线已经对齐", nextStep: "确认后开写", decisions: [], agreed: [{ id: "hook", question: "开场", value: "涨潮封港" }] })}\n<!-- /outline_discuss -->`
    callbacks.onText(finalText)
    callbacks.onDone()
    return { finalText, toolCalls: [], roundsUsed: 1 }
  })
  await mount([])
  await act(async () => button("生成小说大纲", host).click())
  await act(async () => changeField("故事灵感/处理要求", "守灯人要在涨潮封港前护送旅人。"))
  await act(async () => {
    button("提交需求", dialog()!).click()
    await expect.poll(() => generation.mock.calls.length).toBeGreaterThan(0)
    await expect.poll(() => useOutlineChatStore.getState().runStates["outline-save"]?.status).not.toBe("running")
  })

  const messages = generation.mock.calls[0][2]
  expect(JSON.stringify(messages.find(item => item.role === "system")?.content)).toContain(mode === "plan" ? "计划模式要素盘点" : "共创讨论")
  expect(JSON.stringify(messages.findLast(item => item.role === "user")?.content)).toContain("守灯人要在涨潮封港前护送旅人")
  expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)
  expect(dialog()).toBeNull()
})

function pendingWrite(id: string, name: string): ToolCall {
  return {
    id, name: "write_outline_node",
    params: { outlineName: name, nodeTitle: "渡船安排", nodeContent: "夜间停航。" },
    status: "approval_required", result: "需要作者确认", preview: "夜间停航。",
    startedAt: 100, finishedAt: 110,
  }
}

it("确认写入工具会保存新文件并更新工具状态，放弃时不创建文件", async () => {
  await mount([{
    id: "tool-response", role: "assistant", content: "已整理两份渡船安排。", intentPhase: "generation",
    agentToolCalls: [pendingWrite("allowed", "东岸计划.md"), pendingWrite("denied", "西岸计划.md")],
  }])
  const saved = `${project.path}/wiki/outlines/东岸计划.md`
  const denied = `${project.path}/wiki/outlines/西岸计划.md`
  expect(await realFs.fileExists(saved)).toBe(false)
  await act(async () => {
    button("确认保存", host).click()
    await expect.poll(() => activeMessage().agentToolCalls?.[0]?.status).toBe("done")
  })
  expect(await readFileRaw(saved)).toContain("夜间停航。")
  await act(async () => button("放弃", host).click())
  expect(await realFs.fileExists(denied)).toBe(false)
  expect(activeMessage().agentToolCalls?.map(call => [call.id, call.status])).toEqual([
    ["allowed", "done"], ["denied", "cancelled"],
  ])
})

it("确认已有大纲的写入会显示冲突，并保留磁盘原稿", async () => {
  const path = `${project.path}/wiki/outlines/已有计划.md`
  await writeFileRaw(path, "# 人工稿\n原有安排。")
  await mount([{
    id: "tool-response", role: "assistant", content: "尝试修改渡口安排。", intentPhase: "generation",
    agentToolCalls: [pendingWrite("collision", "已有计划.md")],
  }])
  await act(async () => {
    button("确认保存", host).click()
    await expect.poll(() => activeMessage().agentToolCalls?.[0]?.status).toBe("error")
  })
  expect(activeMessage().agentToolCalls?.[0]?.result).toContain("已存在")
  expect(await readFileRaw(path)).toBe("# 人工稿\n原有安排。")
})

function changeField(label: string, value: string, scope: ParentNode = dialog()!) {
  const field = scope.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!
  const type = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  Object.getOwnPropertyDescriptor(type.prototype, "value")!.set!.call(field, value)
  field.dispatchEvent(new Event("input", { bubbles: true }))
}

function configureOutlineModel(mode: "fast" | "standard") {
  useWikiStore.setState({
    outlineWorkflowMode: mode,
    aiChatModel: "gpt-4o",
    llmConfig: { ...useWikiStore.getState().llmConfig, provider: "openai", apiKey: "fixture-key", model: "gpt-4o" },
    providerConfigs: {
      openai: {
        apiKey: "fixture-key", enabled: true,
        savedModels: [{ id: "gpt-4o", model: "gpt-4o", name: "GPT-4o", createdAt: 1 }],
      },
    },
  })
}

it("分批章纲在下一批返回前保留续跑草稿，合并后才请求保存", async () => {
  configureOutlineModel("fast")
  const secondBatch = createDeferred()
  const finalCheckpoint = createDeferred()
  const finalCheckpointStarted = vi.fn()
  vi.spyOn(fs, "writeFile").mockImplementation(async (path, content) => {
    if (path.endsWith("/章纲草稿.json") && JSON.parse(content).batches.length === 3) {
      finalCheckpointStarted()
      await finalCheckpoint.promise
    }
    await realFs.writeFile(path, content)
  })
  const story = { index: 1, name: "渡河", range: "第 1–2 章", beats: "平紧" }
  const chapters = [
    { n: 1, title: "渡船离港", stage: "起①", beat: "平", digest: "守灯人带旅客离开港口。" },
    { n: 2, title: "过河改道", stage: "起②", beat: "紧", digest: "河水上涨，旅客转入东岸支流。" },
  ]
  const reply = (...indices: number[]) => `\`\`\`json\n${JSON.stringify({
    chapterOutlineBatch: { title: "渡河章纲", story, chapters: indices.map(index => chapters[index]) },
  })}\n\`\`\``
  const generation = vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (_config, _registry, _messages, callbacks) => {
    const call = generation.mock.calls.length
    if (call === 2) await secondBatch.promise
    const finalText = call === 1 ? reply(0) : call === 2 ? reply(1) : reply(0, 1)
    callbacks.onText(finalText)
    callbacks.onDone()
    return { finalText, toolCalls: [], roundsUsed: 1 }
  })
  await mount([])
  const input = host.querySelector<HTMLTextAreaElement>('[aria-label="引用输入框"]')!
  try {
    await act(async () => {
      changeField("引用输入框", "请继续输出《渡河》已有的第 1–2 章章纲。", host)
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })
    await expect.poll(async () => {
      await act(async () => {})
      const draft = await readChapterOutlineDraft(project.path)
      return draft?.batches[0]?.data.chapters.map(chapter => chapter.n)
    }).toEqual([1])
    await expect.poll(async () => {
      await act(async () => {})
      return generation.mock.calls.length
    }).toBe(2)
    expect(dialog()).toBeNull()
    expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)
    const secondPrompt = JSON.stringify(generation.mock.calls[1][2].filter(message => message.role === "user"))
    expect(secondPrompt).toContain("渡船离港")

    await act(async () => secondBatch.resolve())
    await expect.poll(async () => {
      await act(async () => {})
      return finalCheckpointStarted.mock.calls.length
    }).toBe(1)
    expect(dialog()).toBeNull()
    await act(async () => finalCheckpoint.resolve())
    await expect.poll(async () => {
      await act(async () => {})
      return dialog()?.textContent
    }, { timeout: 3000 }).toContain("请确认要保存的章纲文件")
    expect(generation).toHaveBeenCalledTimes(3)
    expect(await realFs.fileExists(`${project.path}/wiki/outlines`)).toBe(false)
    await act(async () => {
      button("确认保存", dialog()!).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toEqual(expect.stringContaining("/wiki/outlines/章纲/"))
    })
    const saved = await readFileRaw(useWikiStore.getState().selectedFile!)
    expect(saved).toContain("渡船离港")
    expect(saved).toContain("过河改道")
    expect(await readChapterOutlineDraft(project.path)).toBeNull()
  } finally {
    secondBatch.resolve()
    finalCheckpoint.resolve()
  }
})

it.each([
  ["卷纲", "volume-outline", "# 卷纲-第01卷\n\n## 卷目标\n渡船恢复航运。"],
  ["章纲", "chapter-outline", "# 章纲-第001章\n\n## 本章目标\n渡船恢复航运。\n\n## 核心事件\n1. 船长收到许可。\n\n## 场景顺序\n1. 东岸。\n\n## 章尾钩子\n水位又一次上涨。"],
] as const)("%s 校验只自动补全一次，仍有问题时保留报告并由用户决定保存", async (folder, type, body) => {
  configureOutlineModel("fast")
  const fileName = `${folder}-渡口.md`
  const repair = createDeferred()
  const generation = vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (_config, _registry, _messages, callbacks) => {
    if (generation.mock.calls.length === 2) await repair.promise
    const finalText = [
      "```json",
      JSON.stringify({ outlineSaveRequest: {
        targetFolder: folder, fileName, fileType: type, writeMode: "create",
        referencedSkills: [], sourceIntent: "续写渡口", content: body,
      } }),
      "```",
    ].join("\n")
    callbacks.onText(finalText)
    callbacks.onDone()
    return { finalText, toolCalls: [], roundsUsed: 1 }
  })
  await mount([])
  try {
    await act(async () => {
      changeField("引用输入框", "接着整理现有的渡船安排。", host)
      host.querySelector<HTMLTextAreaElement>('[aria-label="引用输入框"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })
    await expect.poll(async () => {
      await act(async () => {})
      return generation.mock.calls.length
    }).toBe(2)
    const retryPrompt = JSON.stringify(generation.mock.calls[1][2])
    expect(retryPrompt).toContain(fileName)
    expect(dialog()).toBeNull()
    await act(async () => repair.resolve())
    await expect.poll(async () => {
      await act(async () => {})
      return dialog()?.textContent
    }).toContain("请确认要保存的大纲文件")
    const last = useOutlineChatStore.getState().conversations[0].messages.at(-1)
    expect(last?.outlineSaveReport).toMatchObject({
      fileName, fileType: type, repairAttempted: true, problems: expect.arrayContaining([expect.any(String)]),
    })
    expect(generation).toHaveBeenCalledTimes(2)
    const destination = `${project.path}/wiki/outlines/${folder}/${fileName}`
    expect(await realFs.fileExists(destination)).toBe(false)
    await act(async () => {
      button("确认保存", dialog()!).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(destination)
    })
    expect(await readFileRaw(destination)).toContain("渡船恢复航运。")
  } finally {
    repair.resolve()
  }
})

it.each([
  ["已有正典", true],
  ["新原作素材", false],
] as const)("同人向导基于「%s」生成大纲，并保留正典供后续写作使用", async (_, reuse) => {
  const canonPath = fanficCanonPath(project.path)
  const canonBody = "渡河者只有在月落后才能点亮渡灯。"
  const existing = `---\nsourceName: 渡灯故事\n---\n\n# 原作正典\n\n${canonBody}`
  if (reuse) await writeFileRaw(canonPath, existing)
  configureOutlineModel("fast")
  const compile = vi.mocked(streamChat)
  compile.mockReset().mockImplementation(async (_config, _messages, callbacks) => {
    callbacks.onToken(canonBody)
    callbacks.onDone()
  })
  const generation = vi.spyOn(AgentRunner.prototype, "run")
    .mockImplementation(async (_config, _registry, _messages, callbacks) => {
      const finalText = "# 新渡口\n\n## 故事线\n守灯人临时改乘货船。"
      callbacks.onText(finalText)
      callbacks.onDone()
      return { toolCalls: [], roundsUsed: 1, finalText }
    })
  await mount([])
  await act(async () => button("生成小说大纲", host).click())
  await act(async () => {
    const creation = dialog()!.querySelector<HTMLSelectElement>('[aria-label="创作类型"]')!
    creation.value = "fanfic"
    creation.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await act(async () => {
    changeField("故事灵感/处理要求", "给守灯人设计一条新故事线")
    changeField("原作名称", "渡灯故事")
  })
  await act(async () => button("提交需求", dialog()!).click())
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("请粘贴或导入原作素材")
  expect(generation).not.toHaveBeenCalled()
  if (reuse) {
    await act(async () => {
      await expect.poll(() => dialog()?.querySelector('[aria-label="复用已有正典"]')).toBeTruthy()
      dialog()!.querySelector<HTMLInputElement>('[aria-label="复用已有正典"]')!.click()
    })
  } else {
    await act(async () => changeField("原作素材", "渡灯故事的手稿。守灯人总在月落后出航。"))
  }
  await act(async () => {
    button("提交需求", dialog()!).click()
    await expect.poll(() => useOutlineChatStore.getState().runStates["outline-save"]?.status).toBe("idle")
  })
  const messages = useOutlineChatStore.getState().conversations[0].messages
  const prompt = messages[0].novelGenerationRequest?.modelContent
  expect(prompt).toContain(canonBody)
  expect(prompt).not.toContain("sourceName: 渡灯故事")
  expect(prompt).not.toContain("渡灯故事的手稿")
  expect(messages.at(-1)?.content).toContain("守灯人临时改乘货船")
  expect(generation).toHaveBeenCalledTimes(1)
  expect(compile).toHaveBeenCalledTimes(reuse ? 0 : 1)
  const installed = await readFileRaw(canonPath)
  if (reuse) expect(installed).toBe(existing)
  else expect(installed).toContain(canonBody)
})

it.each([false, true])("从旧人物需求继续生成，按规划合并可用小传（规划为空：%s）", async (emptyPlan) => {
  configureOutlineModel("standard")
  const intent = {
    clarity: "clear", module: "人物小传", analysis: "已经收集角色范围",
    detectedScope: "守灯人与渡船管事", missingItems: [], options: [], question: "",
  }
  const makeReport = (name: string, role: string, text: string) => (
    `## ${name}（${role}）\n\n### 基本信息\n- 姓名：${name}\n\n### 角色定位\n- 故事功能：${text}`
  )
  const first = makeReport("沈灯", "主角", "保护过渡旅客。")
  const second = makeReport("周渡", "盟友", "维护渡河秩序。")
  const fallback = `# 人物小传\n\n${first}`
  const calls: string[] = []
  vi.spyOn(AgentRunner.prototype, "run").mockImplementation(async (_config, _registry, messages, callbacks) => {
    const system = JSON.stringify(messages.find(item => item.role === "system")?.content)
    let finalText: string
    if (system.includes("角色规划专家")) {
      calls.push("规划")
      finalText = JSON.stringify({ characters: emptyPlan ? [] : [
        { name: "沈灯", roleType: "主角" },
        { name: "周渡", roleType: "盟友" },
        { name: "顾潮", roleType: "配角" },
      ] })
    } else if (system.includes("角色小传撰写专家")) {
      const name = system.includes("沈灯（主角）") ? "沈灯" : system.includes("周渡（盟友）") ? "周渡" : "顾潮"
      calls.push(name)
      if (name === "顾潮") throw new Error("测试：该角色缺少资料")
      finalText = name === "沈灯" ? first : second
    } else {
      calls.push("单 Agent")
      finalText = fallback
    }
    callbacks.onText(finalText)
    callbacks.onDone()
    return { toolCalls: [], roundsUsed: 1, finalText }
  })
  await mount([
    { id: "user-intent", role: "user", content: "请生成沈灯和周渡的人物小传。" },
    { id: "old-intent", role: "assistant",
      content: `已确认角色范围。\n<!-- intent_clarity -->\n${JSON.stringify(intent)}\n<!-- /intent_clarity -->` },
  ])
  await act(async () => {
    button("继续生成", host).click()
    await expect.poll(() => useOutlineChatStore.getState().runStates["outline-save"]?.status).toBe("idle")
  })
  const answer = useOutlineChatStore.getState().conversations[0].messages.at(-1)
  expect(calls[0]).toBe("规划")
  expect(answer?.content).toContain("保护过渡旅客")
  if (emptyPlan) {
    expect(calls).toEqual(["规划", "单 Agent"])
    expect(answer?.characterMultiAgentResults).toBeUndefined()
  } else {
    expect(calls.slice(1).sort()).toEqual(["周渡", "沈灯", "顾潮"].sort())
    expect(answer?.characterMultiAgentResults?.map(item => item.plan.characterName)).toEqual(["沈灯", "周渡"])
    expect(answer?.content).toContain("维护渡河秩序")
    expect(answer?.content).not.toContain("该角色缺少资料")
  }

  if (!dialog()) await act(async () => button("保存为大纲", host).click())
  expect(dialog()?.textContent).toContain(`已识别 ${emptyPlan ? 1 : 2} 个角色`)
  const selected = dialog()!.querySelector<HTMLInputElement>('[aria-label="保存 主角 - 沈灯"]')!
  expect(selected.checked).toBe(true)
  if (!emptyPlan) {
    const unselected = dialog()!.querySelector<HTMLInputElement>('[aria-label="保存 盟友 - 周渡"]')!
    expect(unselected.checked).toBe(true)
    await act(async () => unselected.click())
    expect(dialog()?.textContent).toContain("已选择 1 个")
  }
  await act(async () => {
    button("确认保存", dialog()!).click()
    await expect.poll(() => useWikiStore.getState().selectedFile).toEqual(expect.stringMatching(/沈灯.*\.md$/))
  })
  const saved = useWikiStore.getState().selectedFile!
  expect(await readFileRaw(saved)).toContain("保护过渡旅客。")
  expect(await realFs.fileExists(saved.replace("主角", "盟友").replace("沈灯", "周渡"))).toBe(false)
  expect(dialog()).toBeNull()
})
