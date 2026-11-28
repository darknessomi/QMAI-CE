// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DashboardView } from "@/components/dashboard/dashboard-view"
import i18n from "@/i18n"
import { LintView } from "@/components/lint/lint-view"
import { loadDashboardIssueState } from "@/lib/dashboard-issue-actions"
import { streamChat } from "@/lib/llm-client"
import type { ChapterSnapshot } from "@/lib/novel/chapter-ingest"
import { listGenerationHistory } from "@/lib/novel/generation-history"
import { loadRevisionFeedbackForContext } from "@/lib/novel/revision-feedback"
import { listTrashItems } from "@/lib/trash"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, fileExists, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { ReviewView } from "./review-view"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)
vi.mock("@/lib/llm-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/llm-client")>(),
  streamChat: vi.fn(),
}))

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

async function render(node: ReactNode) {
  await act(async () => root.render(node))
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const result = [...scope.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  if (!result) throw new Error(`找不到按钮「${label}」`)
  return result
}

async function waitForButton(label: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return [...document.querySelectorAll("button")].some((item) => item.textContent?.trim() === label)
  }).toBe(true)
  return button(label)
}

function lintCard(detail: string): HTMLElement {
  const heading = [...host.querySelectorAll("p")].find((paragraph) => paragraph.textContent?.includes(detail))
  const card = heading?.closest<HTMLElement>("div.rounded-lg")
  if (!card) throw new Error(`找不到检查结果「${detail}」`)
  return card
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("review-workflow")
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({ project: { id: "review-book", name: "审阅测试", path: project.path }, novelMode: false })
  useReviewStore.setState(useReviewStore.getInitialState())
  vi.mocked(streamChat).mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await project.cleanup()
})

describe("资料库检查和审阅", () => {
  it("发现失效链接后送入待审阅，从审阅中打开原页面并清理已解决项", async () => {
    const path = `${project.path}/wiki/rivers.md`
    await writeFileRaw(path, "河流连接 [[missing-page]]。")
    await render(<LintView />)
    expect(host.textContent).toContain("运行检查以诊断资料库健康状况")

    await act(async () => {
      button("开始检查").click()
      await expect.poll(() => useWikiStore.getState().lintRun?.running).toBe(false)
    })
    expect(lintCard("断链：[[missing-page]]").textContent).toContain("失效链接")

    await act(async () => {
      button("修复", lintCard("断链：[[missing-page]]")).click()
      await expect.poll(() => useWikiStore.getState().lintRun?.results.map(({ type }) => type)).toEqual(["orphan"])
    })
    expect(host.textContent).not.toContain("断链：[[missing-page]]")
    expect(host.textContent).toContain("孤立页面")
    await render(<ReviewView />)
    expect(host.textContent).toContain("修复 rivers.md 中的失效链接")

    await act(async () => {
      button("打开编辑").click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(path)
    })
    expect(useWikiStore.getState().fileContent).toBe("河流连接 [[missing-page]]。")
    expect(host.textContent).toContain("已打开页面：rivers.md")

    await act(async () => button("清除已解决").click())
    expect(host.textContent).toContain("一切正常，无需审阅")
    expect(await readFileRaw(path)).toBe("河流连接 [[missing-page]]。")
  })

  it("修复孤立页面时为索引补链接，已有链接只保留一份", async () => {
    const indexPath = `${project.path}/wiki/index.md`
    await writeFileRaw(indexPath, "# 自定义索引\n\n- [[river]]\n")
    await writeFileRaw(`${project.path}/wiki/river.md`, "河流地理资料。")
    await writeFileRaw(`${project.path}/wiki/lake.md`, "湖泊地理资料。")
    await render(<LintView />)
    await act(async () => {
      button("开始检查").click()
      await expect.poll(() => useWikiStore.getState().lintRun?.results).toHaveLength(4)
    })
    for (const name of ["river.md", "lake.md"]) {
      const card = [...host.querySelectorAll<HTMLElement>("div.rounded-lg")]
        .find((element) => element.textContent?.includes(name) && element.textContent.includes("孤立页面"))
      if (!card) throw new Error(`找不到孤立页面 ${name}`)
      await act(async () => {
        button("修复", card).click()
        await expect.poll(() => useWikiStore.getState().lintRun?.results)
          .not.toContainEqual(expect.objectContaining({ page: name, type: "orphan" }))
      })
    }
    expect(await readFileRaw(indexPath)).toBe("# 自定义索引\n\n- [[river]]\n- [[lake]]\n")
  })

  it("待审阅的交叉引用建议与确认删除的孤立页分别处理", async () => {
    const orphan = `${project.path}/wiki/sandbar.md`
    const linked = `${project.path}/wiki/bay.md`
    await writeFileRaw(orphan, "孤立沙洲。")
    await writeFileRaw(linked, "海湾资料。")
    await render(<LintView />)
    await act(async () => {
      button("开始检查").click()
      await expect.poll(() => useWikiStore.getState().lintRun?.running).toBe(false)
    })

    const card = (name: string, type: string) => [...host.querySelectorAll<HTMLElement>("div.rounded-lg")].find(
      (element) => element.textContent?.includes(name) && element.textContent.includes(type),
    )!
    const noOutlinks = card("bay.md", i18n.t("lint.typeLabels.no-outlinks"))
    await act(async () => button(i18n.t("lint.fix"), noOutlinks).click())
    expect(useReviewStore.getState().items).toHaveLength(1)
    expect(useReviewStore.getState().items[0]).toMatchObject({ type: "suggestion", affectedPages: ["bay.md"] })
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    const remove = button(i18n.t("lint.delete"), card("sandbar.md", i18n.t("lint.typeLabels.orphan")))
    await act(async () => remove.click())
    expect(await fileExists(orphan)).toBe(true)
    await act(async () => {
      remove.click()
      await expect.poll(() => useWikiStore.getState().lintRun?.results).not.toContainEqual(
        expect.objectContaining({ page: "sandbar.md", type: "orphan" }),
      )
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(await fileExists(orphan)).toBe(false)
    expect(await readFileRaw(linked)).toBe("海湾资料。")
  })

  it("语义检查使用当前章节，保存检查历史和修改建议并打开关联资料", async () => {
    const model = "lint-fixture"
    const path = `${project.path}/wiki/chapters/第3章.md`
    const reference = `${project.path}/wiki/limits.md`
    const manuscript = "---\nchapter_number: 3\n---\n# 第三章\n\n潮汐达到三米时渡船启程。"
    await writeFileRaw(path, manuscript)
    await writeFileRaw(reference, "渡船限高两米。")
    useWikiStore.setState({
      novelMode: true, selectedFile: path, fileContent: manuscript,
      defaultLlmModel: `openai/${model}`,
      providerConfigs: { openai: {
        enabled: true, apiKey: "fixture-key", model,
        savedModels: [{ id: model, name: "质检测试模型", model, createdAt: 1 }],
      } },
    })
    const detail = "需解释超过限高时为何仍能启程。"
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      expect(messages[0].content).toContain("潮汐达到三米时渡船启程。")
      callbacks.onToken(`---LINT: contradiction | warning | 核对潮汐---\n${detail}\nPAGES: limits\n---END LINT---`)
      callbacks.onDone()
    })
    await render(<LintView />)
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
    await act(async () => {
      button(i18n.t("novel.lint.runLint")).click()
      await expect.poll(() => useWikiStore.getState().lintRun?.running).toBe(false)
    })
    expect(streamChat).toHaveBeenCalledOnce()
    const semantic = expect.objectContaining({ type: "semantic", page: "核对潮汐", affectedPages: ["limits"] })
    const [history] = await listGenerationHistory(project.path, "lint")
    expect(history).toMatchObject({ chapterNumber: 3, sourcePath: path, results: expect.arrayContaining([semantic]) })
    expect(JSON.stringify(await loadRevisionFeedbackForContext(project.path, 3))).toContain(detail)

    const row = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(history.title))!
    await act(async () => row.click())
    expect(host.textContent?.match(/需解释超过限高时为何仍能启程。/g)).toHaveLength(2)
    await act(async () => {
      button("limits", lintCard(detail)).click()
      await expect.poll(() => useWikiStore.getState().selectedFile).toBe(reference)
    })
    expect(useWikiStore.getState().fileContent).toBe("渡船限高两米。")

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    await act(async () => button(i18n.t("novel.history.delete"), row.parentElement!).click())
    expect(await fileExists(history.filePath)).toBe(true)
    await act(async () => {
      button(i18n.t("novel.history.delete"), row.parentElement!).click()
      await expect.poll(() => fileExists(history.filePath)).toBe(false)
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(await listTrashItems(project.path)).toContainEqual(expect.objectContaining({ originalPath: history.filePath }))
    await act(async () => button(i18n.t("lint.fix"), lintCard(detail)).click())
    expect(useReviewStore.getState().items).toContainEqual(expect.objectContaining({
      type: "confirm", title: `[contradiction] ${detail}`, affectedPages: ["limits"],
    }))
  })

  it("把已审核的查询和概念写入独立页面，并更新对应索引与日志", async () => {
    const query = "# Harbor Schedule\n\n潮汐时间决定停航时间。\n\n<!-- save-worthy:yes -->\n<!-- sources:harbor.md -->"
    const index = `${project.path}/wiki/index.md`
    const log = `${project.path}/wiki/log.md`
    const date = new Date().toISOString().slice(0, 10)
    const queryFile = `harbor-schedule-${date}`
    const conceptFile = `tidal-window-${date}`
    await writeFileRaw(index, "# Wiki Index\n\n## Queries\n- [[queries/previous|已有查询]]\n")
    useReviewStore.getState().addItems([
      { type: "confirm", title: "保存渡船调查", description: "确认调查正文", options: [{ label: "保存查询", action: `save:${btoa(encodeURIComponent(query))}` }] },
      { type: "missing-page", title: "Tidal Window", description: "记录潮汐窗口的定义。", options: [{ label: "创建概念页", action: "__create_page__:concept" }] },
    ])
    await render(<ReviewView />)

    await act(async () => {
      button("保存查询").click()
      await expect.poll(() => useReviewStore.getState().items[0].resolved).toBe(true)
    })
    const queryPage = await readFileRaw(`${project.path}/wiki/queries/${queryFile}.md`)
    expect(queryPage).toContain('type: query\ntitle: "Harbor Schedule"')
    expect(queryPage).toContain("潮汐时间决定停航时间。")
    expect(queryPage).not.toMatch(/save-worthy|<!-- sources:/)
    expect(host.textContent).toContain("已保存到 Wiki")

    const version = useWikiStore.getState().dataVersion
    await act(async () => {
      button("创建概念页").click()
      await expect.poll(() => useReviewStore.getState().items[1].resolved).toBe(true)
    })
    const conceptPage = await readFileRaw(`${project.path}/wiki/concepts/${conceptFile}.md`)
    expect(conceptPage).toContain('type: concept\ntitle: "Tidal Window"')
    expect(conceptPage).toContain("记录潮汐窗口的定义。")
    expect(await readFileRaw(index)).toContain(`## Queries\n- [[queries/${queryFile}|Harbor Schedule]]\n- [[queries/previous|已有查询]]\n\n## Concepts\n- [[concepts/${conceptFile}|Tidal Window]]`)
    expect(await readFileRaw(log)).toContain(`Saved query page \`${queryFile}.md\``)
    expect(await readFileRaw(log)).toContain(`Created concept page \`${conceptFile}.md\` from review`)
    expect(useWikiStore.getState().dataVersion).toBeGreaterThan(version)
  })

  it("审阅跳过项不会创建页面，删除重复项只移除选中的资料", async () => {
    const kept = `${project.path}/wiki/keep.md`
    const duplicate = `${project.path}/wiki/duplicate.md`
    await writeFileRaw(kept, "保留的资料")
    await writeFileRaw(duplicate, "重复资料")
    useReviewStore.getState().addItems([
      { type: "duplicate", title: "重复的资料", description: "只移除重复项", affectedPages: ["duplicate.md"], options: [{ label: "移除重复文件", action: `delete:${duplicate}` }] },
      { type: "suggestion", title: "尚无证据的建议", description: "跳过建议", options: [{ label: "跳过此项", action: "skip" }] },
    ])
    await render(<ReviewView />)
    await act(async () => button("跳过此项").click())
    expect(useReviewStore.getState().items[1].resolved).toBe(true)
    expect(await fileExists(`${project.path}/wiki/queries`)).toBe(false)

    await act(async () => {
      button("移除重复文件").click()
      await expect.poll(() => useReviewStore.getState().items[0].resolved).toBe(true)
    })
    expect(host.textContent).toContain("已删除")
    expect(await fileExists(duplicate)).toBe(false)
    expect(await readFileRaw(kept)).toBe("保留的资料")
  })
})

describe("小说审稿改写", () => {
  const evidence = "守卫在晨钟响起前封锁城门。"
  const revised = "晨钟响起后，守卫才下令封锁城门。"
  const initial = `# 第一章\n\n${evidence}\n\n商队正沿着河岸行进。\n`

  async function openReview() {
    const path = `${project.path}/QM/chapters/第一章.md`
    await writeFileRaw(path, initial)
    useWikiStore.setState({
      novelMode: true,
      selectedFile: path,
      fileContent: initial,
      defaultLlmModel: "openai/fixture-model",
      providerConfigs: { openai: { enabled: true, apiKey: "fixture-key", model: "fixture-model" } },
      reviewRun: {
        runId: "first-review", projectPath: project.path, filePath: path, running: false,
        results: [{
          severity: "error", type: "timeline", message: "封城时间与此前约定不一致。",
          evidence, relatedMemory: "", suggestion: "改成晨钟过后再封城。",
        }],
      },
    })
    await render(<ReviewView />)
    return path
  }

  it("审稿名单选中的章节写入历史，确认删除后可在回收站找回", async () => {
    const open = `${project.path}/wiki/chapters/第1章.md`
    const target = `${project.path}/wiki/chapters/第2章.md`
    const targetBody = "# 第2章 过桥\n\n守桥者在暮色中点起两盏灯。"
    await writeFileRaw(open, initial)
    await writeFileRaw(target, targetBody)
    const model = "fixture-model"
    const reviewResult = {
      severity: "warning", type: "timeline", message: "应核对换岗前后的钟声。",
      evidence: "守桥者在暮色中点起两盏灯。", relatedMemory: "", suggestion: "明确换岗时间。",
    }
    useWikiStore.setState({
      novelMode: true, selectedFile: open, fileContent: initial, selectedReviewFilePath: target,
      defaultLlmModel: `openai/${model}`,
      providerConfigs: { openai: {
        enabled: true, apiKey: "fixture-key", model,
        savedModels: [{ id: model, name: "测试模型", model, createdAt: 1 }],
      } },
    })
    vi.mocked(streamChat).mockImplementation(async (_config, messages, callbacks) => {
      const prompt = messages.map(message => message.content).join("\n")
      expect(prompt).toContain(targetBody)
      expect(prompt).not.toContain(evidence)
      callbacks.onToken(JSON.stringify([reviewResult]))
      callbacks.onDone()
    })
    await render(<ReviewView />)
    await act(async () => {
      button("开始审稿", host).click()
      await expect.poll(() => useWikiStore.getState().reviewRun).toMatchObject({
        running: false, filePath: target, results: [reviewResult],
      })
    })
    expect(vi.mocked(streamChat)).toHaveBeenCalledOnce()
    expect(useWikiStore.getState().selectedFile).toBe(open)
    const [history] = await listGenerationHistory(project.path, "review")
    expect(history).toMatchObject({ title: "第2章审稿", sourcePath: target, results: [reviewResult] })
    const historyRow = [...host.querySelectorAll("button")].find(item => item.textContent?.includes("第2章审稿"))!
    await act(async () => historyRow.click())
    expect(host.textContent).toContain("0 个严重问题，1 个警告")
    expect(host.textContent?.match(/应核对换岗前后的钟声。/g)).toHaveLength(2)

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    const remove = button("删除", historyRow.parentElement!)
    await act(async () => remove.click())
    expect(await fileExists(history.filePath)).toBe(true)
    await act(async () => {
      remove.click()
      await expect.poll(() => fileExists(history.filePath)).toBe(false)
    })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(await listGenerationHistory(project.path, "review")).toEqual([])
    expect(await listTrashItems(project.path)).toContainEqual(expect.objectContaining({ originalPath: history.filePath, kind: "history" }))
    expect(await readFileRaw(target)).toBe(targetBody)
    expect(host.textContent).not.toContain("历史审稿记录")
  })

  it("从预览确认指定片段，能查看改写位置并恢复原文", async () => {
    const path = await openReview()
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken(JSON.stringify([{
        original_text: evidence, replacement_text: revised, note: "保持封城时间一致",
      }]))
      callbacks.onDone()
    })

    await act(async () => button("AI修改").click())
    const apply = await waitForButton("确认修改")
    expect(document.querySelector("[role=dialog]")?.textContent).toContain(evidence)
    expect(document.querySelector("textarea")?.value).toBe(revised)
    expect(await readFileRaw(path)).toBe(initial)

    await act(async () => {
      apply.click()
      await expect.poll(() => useWikiStore.getState().fileContent).toContain(revised)
    })
    expect(await readFileRaw(path)).toBe(initial.replace(evidence, revised))

    const view = await waitForButton("查看修改")
    await act(async () => {
      view.click()
      await expect.poll(() => useWikiStore.getState().pendingEditorHighlight?.text).toBe(revised)
    })
    expect(useWikiStore.getState().selectedFile).toBe(path)

    await act(async () => {
      button("恢复原文").click()
      await expect.poll(() => useWikiStore.getState().fileContent).toBe(initial)
    })
    expect(await readFileRaw(path)).toBe(initial)
    await expect.poll(async () => (await loadDashboardIssueState(project.path)).rewrites).toEqual({})
  })

  it("未配置模型或正文暂时不可用时阻止审稿改写，模型失败后保留原文并可重试", async () => {
    const path = await openReview()
    const configured = useWikiStore.getState().providerConfigs
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const model = vi.mocked(streamChat)
    await act(async () => useWikiStore.setState({ providerConfigs: {} }))
    await act(async () => button("AI修改").click())
    expect(alert).toHaveBeenLastCalledWith(expect.stringContaining("配置可用的 AI 模型"))
    expect(model).not.toHaveBeenCalled()

    await act(async () => useWikiStore.setState({ providerConfigs: configured }))
    await realFs.deleteFile(path)
    const issue = [...host.querySelectorAll("p")].find(item => item.textContent === "封城时间与此前约定不一致。")!
    await act(async () => issue.click())
    await expect.poll(() => errors.mock.calls.some(([message]) => String(message).includes("open AI review item failed"))).toBe(true)
    await act(async () => button("AI修改").click())
    await expect.poll(() => alert.mock.calls.at(-1)?.[0]).toContain("没有找到对应章节")
    expect(model).not.toHaveBeenCalled()

    await writeFileRaw(path, initial)
    model.mockRejectedValueOnce(new Error("测试模型暂不可用"))
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken(JSON.stringify([{ original_text: evidence, replacement_text: revised }]))
        callbacks.onDone()
      })
    await act(async () => button("AI修改").click())
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
    await expect.poll(() => dialog()?.textContent).toContain("测试模型暂不可用")
    expect(await readFileRaw(path)).toBe(initial)
    await act(async () => button("全部重新生成", dialog()).click())
    await expect.poll(() => dialog().querySelector("textarea")?.value).toBe(revised)
    expect(await readFileRaw(path)).toBe(initial)
  })

  it("审核期间目标片段被改动时，确认操作取消写入", async () => {
    const path = await openReview()
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken(JSON.stringify([{ original_text: evidence, replacement_text: revised }]))
      callbacks.onDone()
    })
    await act(async () => button("AI修改").click())
    const apply = await waitForButton("确认修改")
    const manual = initial.replace(evidence, "守卫改变了巡查计划。")
    await writeFileRaw(path, manual)

    await act(async () => apply.click())
    await expect.poll(async () => {
      await act(async () => {})
      return document.querySelector("[role=dialog]")?.textContent
    }).toContain("原文片段没有定位到，已取消写入")
    expect(await readFileRaw(path)).toBe(manual)
    expect((await loadDashboardIssueState(project.path)).rewrites).toEqual({})
  })

  it("预览可全部重试、单条重试和手动改写，确认只写入保留的修改", async () => {
    const path = await openReview()
    const route = "商队正沿着河岸行进。"
    const routeRewrite = "商队改从石桥过河。"
    const generated = "城门在晨钟之后关闭。"
    const chosen = "晨钟响过两次，守卫才关上城门。"
    const model = vi.mocked(streamChat)
    model.mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onDone())
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken(JSON.stringify([
          { original_text: evidence, replacement_text: revised },
          { original_text: route, replacement_text: routeRewrite },
        ]))
        callbacks.onDone()
      })
      .mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onDone())
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken(`\`\`\`markdown\n${generated}\n\`\`\``)
        callbacks.onDone()
      })

    await act(async () => button("AI修改").click())
    const retry = await waitForButton("全部重新生成")
    const dialog = document.querySelector('[role="dialog"]')!
    await expect.poll(async () => {
      await act(async () => {})
      return dialog.textContent
    }).toContain("AI 没有返回可用的修改项")
    await act(async () => retry.click())
    const pending = () => [...dialog.querySelectorAll("textarea")]
    const readReplacements = async () => {
      await act(async () => {})
      return pending().map(item => item.value)
    }
    await expect.poll(readReplacements).toEqual([revised, routeRewrite])

    await act(async () => button("全部忽略", dialog).click())
    expect(pending().every(item => item.disabled)).toBe(true)
    expect(button("确认修改", dialog).disabled).toBe(true)
    await act(async () => button("全部编辑", dialog).click())
    expect(pending().every(item => !item.disabled)).toBe(true)
    const row = (index: number) => pending()[index].parentElement!.parentElement!
    await act(async () => button("忽略不改", row(1)).click())
    expect(button("恢复修改", row(1))).toBeDefined()

    await act(async () => button("重新生成", row(0)).click())
    await expect.poll(async () => {
      await act(async () => {})
      return dialog.textContent
    }).toContain("AI 没有返回可用的单条修改结果")
    await act(async () => button("重新生成", row(0)).click())
    await expect.poll(readReplacements).toEqual([generated, routeRewrite])
    expect(pending()[1].disabled).toBe(true)
    expect(await readFileRaw(path)).toBe(initial)

    await act(async () => {
      const input = pending()[0]
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, chosen)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => {
      button("确认修改", dialog).click()
      await expect.poll(() => readFileRaw(path)).toBe(initial.replace(evidence, chosen))
    })
    expect(model).toHaveBeenCalledTimes(4)
    await expect.poll(async () => Object.values((await loadDashboardIssueState(project.path)).rewrites))
      .toEqual([expect.objectContaining({ replacementText: chosen })])
  })
})

describe("项目仪表盘", () => {
  const evidence = "守卫在晨钟响起前封锁城门。"
  const revised = "晨钟响起后，守卫才下令封锁城门。"
  const body = `---\nchapter_number: 1\n---\n# 第1章 城门\n\n${evidence}\n\n商队仍然等待。\n`

  async function mountDashboard() {
    const path = `${project.path}/wiki/chapters/001-城门.md`
    await writeFileRaw(path, body)
    useWikiStore.setState({
      defaultLlmModel: "openai/fixture-model",
      providerConfigs: { openai: { enabled: true, apiKey: "fixture-key", model: "fixture-model" } },
      reviewRun: {
        runId: "review", projectPath: project.path, filePath: path, running: false,
        results: [{
          severity: "error", type: "timeline", message: "封城时间与前文冲突",
          evidence, suggestion: "改成晨钟过后再封城。", relatedMemory: "",
        }],
      },
      lintRun: {
        runId: "lint", projectPath: project.path, hasRun: true, running: false,
        results: [{ severity: "info", type: "no-outlinks", page: "chapters/001-城门", detail: "暂时缺少交叉引用" }],
      },
    })
    await render(<DashboardView headerActions={<button type="button">检查设置</button>} />)
    return path
  }

  it("按严重程度显示检查结果，从证据跳到正文并持久化忽略状态", async () => {
    const path = await mountDashboard()
    expect(host.textContent).toContain("项目仪表盘")
    expect(button("检查设置")).toBeDefined()
    expect(host.textContent).toContain("封城时间与前文冲突")
    expect(host.textContent).not.toContain("暂时缺少交叉引用")

    await act(async () => button("低1").click())
    expect(host.textContent).toContain("暂时缺少交叉引用")

    await act(async () => {
      button(`「${evidence}」`).click()
      await expect.poll(() => useWikiStore.getState().pendingEditorHighlight?.text).toBe(evidence)
    })
    expect(useWikiStore.getState().selectedFile).toBe(path)
    expect(useWikiStore.getState().fileContent).toBe(body)

    await act(async () => {
      button("低1").click()
      button("忽略").click()
      await expect.poll(async () => Object.values((await loadDashboardIssueState(project.path)).ignored)).toEqual([true])
    })
    expect(host.textContent).not.toContain("封城时间与前文冲突")
    await render(null)
    await render(<DashboardView />)
    await expect.poll(async () => {
      await act(async () => {})
      return host.textContent
    }).not.toContain("封城时间与前文冲突")
  })

  it("确认改写时按最新正文重新定位片段，恢复时保留其他编辑", async () => {
    const path = await mountDashboard()
    vi.mocked(streamChat).mockImplementation(async (_config, _messages, callbacks) => {
      callbacks.onToken(revised)
      callbacks.onDone()
    })
    await act(async () => button("AI修改").click())
    const apply = await waitForButton("确认并替换")
    expect(document.querySelector("[role=dialog]")?.textContent).toContain(evidence)
    expect(await readFileRaw(path)).toBe(body)

    const edited = body.replace(evidence, `城门外已排起长队。\n\n${evidence}`)
    await writeFileRaw(path, edited)
    await act(async () => {
      apply.click()
      await expect.poll(() => readFileRaw(path)).toBe(edited.replace(evidence, revised))
    })

    const view = await waitForButton("查看修改")
    await act(async () => {
      view.click()
      await expect.poll(() => useWikiStore.getState().pendingEditorHighlight?.text).toBe(revised)
    })
    expect(useWikiStore.getState().selectedFile).toBe(path)
    await act(async () => {
      button("恢复原文").click()
      await expect.poll(() => readFileRaw(path)).toBe(edited)
    })
  })

  it("仪表盘保留原文并报告无法定位证据及模型失败", async () => {
    const path = await mountDashboard()
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined)
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const noMatch = body.replace(evidence, "城门一直敞开。")
    await writeFileRaw(path, noMatch)
    await act(async () => button("AI修改").click())
    await expect.poll(() => alert.mock.calls.at(-1)?.[0]).toContain("没有定位到可改写的正文片段")
    expect(streamChat).not.toHaveBeenCalled()
    expect(await readFileRaw(path)).toBe(noMatch)

    await writeFileRaw(path, body)
    vi.mocked(streamChat).mockRejectedValueOnce(new Error("测试连接已关闭"))
      .mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onError(new Error("测试响应中断"))
      })
    await act(async () => button("AI修改").click())
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
    await expect.poll(() => dialog()?.textContent).toContain("测试连接已关闭")
    expect(button("确认并替换", dialog()).disabled).toBe(true)
    await act(async () => button("重新生成", dialog()).click())
    await expect.poll(() => dialog()?.textContent).toContain("测试响应中断")
    expect(await readFileRaw(path)).toBe(body)
    expect((await loadDashboardIssueState(project.path)).rewrites).toEqual({})
  })

  it("事实检查从章号定位正文，严格验证补写落点后才允许写入", async () => {
    const path = `${project.path}/wiki/chapters/第2章-码头.md`
    const anchor = "守卫扶着栏杆下船。"
    const insertion = "夜间遇袭时，守卫替乘客挡了一箭。"
    const content = `---\ntype: chapter\nchapter_number: 2\nchapter_status: final\n---\n\n# 第2章 码头\n\n${anchor}\n\n巡逻队已经离开。\n`
    await writeFileRaw(path, content)
    for (const [chapterNumber, state] of [[1, "健康"], [2, "重伤"]] as const) {
      const chapter: ChapterSnapshot = {
        chapterId: `chapter-${chapterNumber}`, chapterNumber, revision: 1, summary: "",
        characters: ["守卫"], locations: [], organizations: [], items: [], events: [],
        characterStateChanges: [`守卫：${state}`], relationshipChanges: [], knowledgeChanges: [],
        foreshadowingChanges: [], newCanonFacts: [], timelineEvents: [], conflicts: [], endingHook: "",
        graphNodes: [], graphEdges: [],
      }
      await writeFileRaw(`${project.path}/.qmai/novel/snapshots/00${chapterNumber}.snapshot.json`, JSON.stringify(chapter))
    }
    useWikiStore.setState({
      defaultLlmModel: "openai/fixture-model",
      providerConfigs: { openai: { enabled: true, apiKey: "fixture-key", model: "fixture-model" } },
    })
    const model = vi.mocked(streamChat)
    for (const answer of ["无法解析的提议", JSON.stringify({ anchorText: "正文中没有这句。", insertText: insertion }),
      JSON.stringify({ anchorText: anchor, insertText: insertion })]) {
      model.mockImplementationOnce(async (_config, _messages, callbacks) => {
        callbacks.onToken(answer)
        callbacks.onDone()
      })
    }
    await render(<DashboardView />)
    const start = await waitForButton("AI修改")
    expect(host.textContent).toContain("事实检查")
    expect(host.textContent).toContain('状态从"健康"跳变到"重伤"')
    await act(async () => start.click())
    const panel = () => document.querySelector<HTMLElement>('[role="dialog"]')!
    await expect.poll(async () => {
      await act(async () => {})
      return panel()?.textContent
    }).toContain("AI 返回格式不正确")
    expect(button("确认并替换", panel()).disabled).toBe(true)
    await act(async () => button("重新生成", panel()).click())
    await expect.poll(async () => {
      await act(async () => {})
      return panel().textContent
    }).toContain("AI 没有找到可用的补写落点")
    expect(await readFileRaw(path)).toBe(content)
    await act(async () => button("重新生成", panel()).click())
    await expect.poll(async () => {
      await act(async () => {})
      return button("确认并替换", panel()).disabled
    }).toBe(false)
    expect(JSON.stringify(model.mock.calls[2][1])).toContain("巡逻队已经离开。")

    await act(async () => {
      button("确认并替换", panel()).click()
      await expect.poll(() => readFileRaw(path)).toContain(`${insertion}\n${anchor}`)
    })
    expect(await readFileRaw(path)).toContain("巡逻队已经离开。")
    await expect.poll(async () => Object.values((await loadDashboardIssueState(project.path)).rewrites))
      .toContainEqual(expect.objectContaining({ originalText: anchor, replacementText: `${insertion}\n${anchor}` }))
  })
})
