// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as fs from "@/commands/fs"
import i18n from "@/i18n"
import { listSnapshotHistory, loadSnapshot, type ChapterSnapshot } from "@/lib/novel/chapter-ingest"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, writeFileRaw } from "@/test-helpers/fs-temp"
import { SnapshotViewer } from "./snapshot-viewer"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>

const snapshot: ChapterSnapshot = {
  chapterId: "chapter-4", chapterNumber: 4, revision: 1, summary: "守卫在水位回落后调查旧桥。",
  characters: ["守卫"], locations: ["旧桥"], organizations: [], items: [], events: [],
  characterStateChanges: [], relationshipChanges: [], knowledgeChanges: [],
  foreshadowingChanges: [], newCanonFacts: [], timelineEvents: ["水位回落"],
  conflicts: [], endingHook: "", graphNodes: [], graphEdges: [],
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  useWikiStore.setState(useWikiStore.getInitialState())
  host = document.createElement("div")
  document.body.appendChild(host)
  root = createRoot(host)
  project = await createTempProject("snapshot-viewer")
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await project.cleanup()
})

function findButton(label: string) {
  return [...host.querySelectorAll("button")].find(button => button.textContent?.includes(label))
}

async function click(label: string) {
  const button = findButton(label)
  expect(button, `未找到「${label}」`).toBeDefined()
  await act(async () => button!.click())
}

async function waitForText(text: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(text)
}

function changeTextArea(label: string, value: string) {
  const header = [...host.querySelectorAll("h4")].find(item => item.textContent === label)
  const input = header?.parentElement?.querySelector("textarea")
  expect(input, `未找到「${label}」编辑框`).toBeDefined()
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value)
  input!.dispatchEvent(new Event("input", { bubbles: true }))
}

it("查看章节快照时可直接看到未核验的记忆数量", async () => {
  const message = "已跳过 2 条无法核验原文的记忆。"
  await writeFileRaw(`${project.path}/.qmai/novel/snapshots/004.snapshot.json`, JSON.stringify({
    ...snapshot, formatVersion: 2, memories: [], validationWarnings: [{ type: "unverified_quote", message }],
  }))
  await act(async () => root.render(<SnapshotViewer projectPath={project.path} chapterNumber={4} onClose={vi.fn()} />))
  await waitForText(message)
})

it("编辑快照时可取消，保存后同步记忆并可从历史版本恢复", async () => {
  await writeFileRaw(`${project.path}/.qmai/novel/snapshots/004.snapshot.json`, JSON.stringify(snapshot))
  await act(async () => root.render(<SnapshotViewer projectPath={project.path} chapterNumber={4} onClose={vi.fn()} />))
  await waitForText(snapshot.summary)
  expect(host.textContent).toContain("尚未同步到小说记忆")
  await click("历史版本")
  expect(host.textContent).toContain("暂无历史版本")
  await click("编辑")
  await act(async () => changeTextArea("摘要", "取消本次编辑"))
  await click("取消")
  expect(host.textContent).toContain(snapshot.summary)
  expect((await loadSnapshot(project.path, 4))?.summary).toBe(snapshot.summary)
  expect(await listSnapshotHistory(project.path, 4)).toEqual([])
  await click("编辑")
  await act(async () => {
    changeTextArea("摘要", "守卫发现旧桥可以通行。")
    changeTextArea("时间线事件", " 发现旧桥可以通行  \n\n 通知船队 ")
  })
  await click("JSON 详情")
  expect(host.querySelector("pre")?.textContent).toContain("通知船队")
  await click("保存")
  await waitForText("已同步到小说记忆")
  expect(await loadSnapshot(project.path, 4)).toMatchObject({
    summary: "守卫发现旧桥可以通行。",
    timelineEvents: ["发现旧桥可以通行", "通知船队"],
    memorySyncedAt: expect.any(String),
  })
  expect(await listSnapshotHistory(project.path, 4)).toHaveLength(1)

  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true)
  await click("恢复")
  expect((await loadSnapshot(project.path, 4))?.summary).toBe("守卫发现旧桥可以通行。")
  await click("恢复")
  await waitForText("已恢复历史快照")
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(await loadSnapshot(project.path, 4)).toMatchObject({
    summary: snapshot.summary, timelineEvents: snapshot.timelineEvents,
  })
})

it("没有快照时显示明确提示，点击遮罩关闭", async () => {
  const close = vi.fn()
  await act(async () => root.render(<SnapshotViewer projectPath={project.path} chapterNumber={12} onClose={close} />))
  await waitForText("暂无可查看的快照")
  expect(findButton("编辑")).toBeUndefined()
  await act(async () => (host.firstElementChild as HTMLElement).click())
  expect(close).toHaveBeenCalledOnce()
})

it("分别编辑快照各栏，写入失败时保留表单并可重新保存", async () => {
  const path = `${project.path}/.qmai/novel/snapshots/004.snapshot.json`
  await writeFileRaw(path, JSON.stringify(snapshot))
  await act(async () => root.render(<SnapshotViewer projectPath={project.path} chapterNumber={4} onClose={vi.fn()} />))
  await waitForText(snapshot.summary)
  await click("编辑")
  const fields = {
    characters: "守卫", locations: "南岸", organizations: "渡船工会", items: "旧地图", events: "工会开放渡船",
    characterStateChanges: "守卫：调到南岸", relationshipChanges: "船长向守卫交接", knowledgeChanges: "船长得知近路",
    foreshadowingChanges: "废弃码头还有灯", newCanonFacts: "渡船只在白天开放", conflicts: "地图未标注旧码头",
  }
  await act(async () => {
    for (const [field, value] of Object.entries(fields)) changeTextArea(i18n.t(`novel.snapshot.${field}`), `\n ${value} \n`)
    changeTextArea(i18n.t("novel.snapshot.endingHook"), "没有人知道地图的出处。")
  })

  const write = fs.writeFileAtomic
  vi.spyOn(fs, "writeFileAtomic").mockImplementation(async (target, value) => {
    if (target !== path) return write(target, value)
    throw new Error("快照目录不可写")
  })
  await click("保存")
  await waitForText("保存失败：快照目录不可写")
  expect((await loadSnapshot(project.path, 4))?.summary).toBe(snapshot.summary)
  expect(host.querySelectorAll("textarea").length).toBeGreaterThan(10)
  vi.mocked(fs.writeFileAtomic).mockRestore()

  await click("保存")
  await waitForText("已同步到小说记忆")
  expect(await loadSnapshot(project.path, 4)).toMatchObject({
    ...Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, [value]])),
    endingHook: "没有人知道地图的出处。",
  })
})
