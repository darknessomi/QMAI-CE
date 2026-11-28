// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"
import type { DraftReviewResult } from "@/lib/agent/skills/draft-review-skill"
import { useDraftReviewStore } from "@/stores/draft-review-store"
import { AIChatTabContainer } from "./ai-chat-tab-container"

vi.mock("./chat-panel", () => ({ ChatPanel: () => <div data-testid="writing-dialog" /> }))

const original = "陆秋把信交给了城门守卫。"
const revised = "陆秋把信藏进袖中。"
const result: DraftReviewResult = {
  deviations: [{
    id: "d1", type: "cognition", location: "首段", severity: "high",
    originalText: original, expected: "陆秋应独自保管信件", memoryEvidence: "第2章约定信件不得交给守卫",
    repairAction: "保留信件，延后交接",
  }],
  revisedDraft: revised, repairSummary: "已修正信件交接时间。", retryRound: 1, truncated: false,
}

let host: HTMLDivElement
let root: Root
const review = useDraftReviewStore.getState
const label = (key: string) => i18n.t(`novel.draftReview.${key}`)

function button(key: string) {
  const target = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label(key))
  if (!target) throw new Error(`找不到审稿操作：${key}`)
  return target
}

async function click(key: string) {
  await act(async () => button(key).click())
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  review().reset()
  await act(async () => root.render(<AIChatTabContainer />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe("写作区校验与修订", () => {
  it("校验期间锁定对话页，展示重校进度和失败原因", async () => {
    expect(host.querySelector('[data-testid="writing-dialog"]')).not.toBeNull()
    await act(async () => review().startReview(original))
    expect(button("dialogTab").disabled).toBe(true)
    expect(host.textContent).toContain("正在加载记忆中心数据")
    await act(async () => review().nextRound())
    expect(host.textContent).toContain("第 1 轮重校中")
    expect(host.querySelector('[style*="40%"]')).not.toBeNull()
    await click("dialogTab")
    expect(review().active).toBe(true)

    await act(async () => review().setPhase({ stage: "error", description: "记忆暂不可用" }))
    expect(host.textContent).toContain("记忆暂不可用")
    expect(host.querySelector('[style*="40%"]')).toBeNull()
  })

  it("展开偏差依据、比较修订并接受，再返回对话", async () => {
    await act(async () => {
      review().startReview(original)
      review().setResult(result)
    })
    expect(host.textContent).toContain("正在自动修复")
    await act(async () => review().setPhase({ stage: "done", description: "修复已就绪", progress: 100 }))
    expect(host.textContent).toContain("已修正信件交接时间")
    expect(host.textContent).not.toContain("第2章约定信件不得交给守卫")
    await act(async () => host.querySelector<HTMLElement>("tbody tr")?.click())
    expect(host.textContent).toContain("第2章约定信件不得交给守卫")
    expect(host.textContent).toContain("保留信件，延后交接")
    expect(host.textContent).toContain(revised)
    await click("revisionCompare")
    expect(host.textContent).not.toContain(revised)
    await click("revisionCompare")
    expect(host.textContent).toContain(revised)

    await click("acceptRevision")
    expect(review()).toMatchObject({ acceptedRevisedDraft: revised, decisionMade: true, dialogTabLocked: false })
    expect(review().history).toMatchObject([{ accepted: true, originalDraft: original }])
    expect(host.textContent).toContain(label("decisionMade"))
    await click("dialogTab")
    expect(host.querySelector('[data-testid="writing-dialog"]')).not.toBeNull()
    expect(review().phase.stage).toBe("idle")
  })

  it("报告截断时仍可拒绝修订，零偏差时禁用没有修改的修订", async () => {
    await act(async () => {
      review().startReview(original)
      review().setResult({ ...result, truncated: true })
      review().setPhase({ stage: "done", description: "", progress: 100 })
    })
    expect(host.textContent).toContain(label("truncated"))
    await click("rejectRevision")
    expect(review()).toMatchObject({ originalDraft: original, acceptedRevisedDraft: null, decisionMade: true })

    await act(async () => {
      review().startReview(original)
      review().setResult({ ...result, deviations: [], revisedDraft: original, repairSummary: "" })
    })
    expect(host.textContent).toContain(label("noDeviations"))
    expect(button("acceptRevision").disabled).toBe(true)
    await click("reset")
    expect(host.querySelector('[data-testid="writing-dialog"]')).not.toBeNull()
  })
})
