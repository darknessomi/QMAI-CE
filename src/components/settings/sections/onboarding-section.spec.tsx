// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { GUIDE_RESTART_EVENT } from "@/lib/guide/guide-events"
import { GUIDE_STORAGE_KEY, readGuideSnapshot, useGuideStore, writeGuideSnapshot } from "@/lib/guide/guide-store"
import { GUIDE_CHAPTERS, GUIDE_STEPS, getChapterStartIndex } from "@/lib/guide/guide-steps"
import { OnboardingSection } from "./onboarding-section"

it("从保存的进度重播指定阶段，结束后保持关闭并可重新开始", async () => {
  const previous = useGuideStore.getState()
  const stored = localStorage.getItem(GUIDE_STORAGE_KEY)
  const outline = GUIDE_CHAPTERS.find(chapter => chapter.id === "outline")!
  writeGuideSnapshot({ status: "done", stepIndex: GUIDE_STEPS.length - 1, skippedChapters: [outline.id], finishedAt: 1_700_000_000_000 })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const restart = vi.fn()
  window.addEventListener(GUIDE_RESTART_EVENT, restart)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const button = (label: string, scope: ParentNode = host) => [...scope.querySelectorAll("button")]
    .find(item => item.textContent?.trim() === label)!

  try {
    await act(async () => root.render(<OnboardingSection />))
    expect(host.textContent).toContain("已完成")
    const headings = [...host.querySelectorAll("span")]
    const chapter = headings.find(item => item.textContent?.trim().endsWith(outline.title))!.parentElement!.parentElement!.parentElement!
    expect(chapter.textContent).toContain("曾跳过")
    await act(async () => button("从这里开始", chapter).click())
    expect(restart).toHaveBeenCalledTimes(1)
    expect(readGuideSnapshot()).toMatchObject({ status: "running", stepIndex: getChapterStartIndex(outline.id), skippedChapters: [] })
    expect(host.textContent).toContain(`第 ${getChapterStartIndex(outline.id) + 1} /`)

    await act(async () => button("结束当前引导").click())
    expect(readGuideSnapshot().status).toBe("off")
    expect(host.textContent).toContain("已关闭，不会自动弹出")

    await act(async () => button("重新开始完整引导").click())
    expect(restart).toHaveBeenCalledTimes(2)
    expect(readGuideSnapshot()).toMatchObject({ status: "running", stepIndex: 0 })
    await act(async () => button("关闭自动引导").click())
    expect(readGuideSnapshot().status).toBe("off")
  } finally {
    await act(async () => root.unmount())
    host.remove()
    window.removeEventListener(GUIDE_RESTART_EVENT, restart)
    useGuideStore.setState(previous)
    if (stored === null) localStorage.removeItem(GUIDE_STORAGE_KEY)
    else localStorage.setItem(GUIDE_STORAGE_KEY, stored)
    vi.unstubAllGlobals()
  }
})
