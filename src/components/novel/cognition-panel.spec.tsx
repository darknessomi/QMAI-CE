// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import * as fs from "@/commands/fs"
import i18n from "@/i18n"
import { saveCognitionState } from "@/lib/novel/character-cognition"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject } from "@/test-helpers/fs-temp"
import { CognitionPanel } from "./cognition-panel"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

it("按项目加载角色和读者的认知，刷新失败提示后可以重新加载", async () => {
  const project = await createTempProject("cognition-panel")
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const initialVersion = useWikiStore.getState().dataVersion
  const close = vi.fn()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const waitFor = async (text: string) => expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(text)

  try {
    await act(async () => root.render(<CognitionPanel projectPath={project.path} onClose={close} />))
    await waitFor(i18n.t("novel.cognition.noData"))
    await saveCognitionState(project.path, {
      characters: [{ character: "守灯人", knows: ["白天有渡船"], doesNotKnow: ["港口将要关闭"] }],
      readerKnows: ["东岸有一枚旧灯标"], lastUpdatedChapter: 4,
    })
    await act(async () => useWikiStore.getState().bumpDataVersion())
    await waitFor("守灯人")
    expect(host.textContent).toContain(i18n.t("novel.cognition.lastUpdated", { chapter: 4 }))
    expect([...host.querySelectorAll("li")].map(item => item.textContent)).toEqual([
      "白天有渡船", "港口将要关闭", "东岸有一枚旧灯标",
    ])

    const refresh = host.querySelector<HTMLButtonElement>(`button[title="${i18n.t("novel.cognition.refresh")}"]`)!
    vi.spyOn(fs, "fileExists").mockRejectedValueOnce(new Error("快照路径暂不可用"))
    await act(async () => refresh.click())
    await waitFor(i18n.t("novel.cognition.noData"))
    await act(async () => refresh.click())
    await waitFor("东岸有一枚旧灯标")
    await act(async () => host.querySelector<HTMLButtonElement>("button:not([title])")!.click())
    expect(close).toHaveBeenCalledOnce()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    useWikiStore.setState({ dataVersion: initialVersion })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await project.cleanup()
  }
})
