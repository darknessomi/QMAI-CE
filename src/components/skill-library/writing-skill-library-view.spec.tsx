// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { WritingSkillLibrarySidebarPanel, WritingSkillLibraryView } from "./writing-skill-library-view"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const readFileMock = vi.hoisted(() => vi.fn())
const writeFileAtomicMock = vi.hoisted(() => vi.fn())
const writeFile = vi.hoisted(() => vi.fn())
const dialog = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn() }))
const joinMock = vi.hoisted(() => vi.fn(async (...parts: string[]) => parts.join("/")))
let savedConfigContent = ""

vi.mock("@/commands/fs", () => ({
  readFile: readFileMock,
  writeFileAtomic: writeFileAtomicMock,
  writeFile,
}))
vi.mock("@tauri-apps/plugin-dialog", () => dialog)

vi.mock("@tauri-apps/api/path", () => ({
  join: joinMock,
}))

async function renderLibrary() {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <>
        <WritingSkillLibrarySidebarPanel />
        <WritingSkillLibraryView />
      </>,
    )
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
  })
}

async function setInputValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    valueSetter?.call(input, value)
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }))
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

async function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
    valueSetter?.call(textarea, value)
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }))
    textarea.dispatchEvent(new Event("change", { bubbles: true }))
  })
}

async function click(button: HTMLElement | null) {
  if (!button) throw new Error("button not found")
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await flushEffects()
}

describe("WritingSkillLibraryView", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    dialog.open.mockReset().mockResolvedValue(null)
    dialog.save.mockReset().mockResolvedValue(null)
    writeFile.mockReset().mockResolvedValue(undefined)
    savedConfigContent = ""
    readFileMock.mockImplementation(async () => {
      if (savedConfigContent) return savedConfigContent
      throw new Error("missing")
    })
    writeFileAtomicMock.mockImplementation(async (_path: string, content: string) => {
      savedConfigContent = content
    })
    useWikiStore.getState().setProject({
      id: "p1",
      name: "测试项目",
      path: "C:/project",
    })
    ;(useWikiStore.getState() as any).setWritingSkillLibraryDraftDirty?.(false)
    ;(useWikiStore.getState() as any).setSelectedWritingSkillLibrarySkillId?.(null)
  })

  it("shows one import action in the writing skill sidebar", async () => {
    const { container, root } = await renderLibrary()
    const sidebarButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .map((button) => button.textContent?.trim())

    expect(sidebarButtons).toContain("导入")
    expect(sidebarButtons).toContain("新建 Skill")
    expect(sidebarButtons).not.toContain("导入文件")
    expect(sidebarButtons).not.toContain("导入文件夹")
    expect(container.textContent).not.toContain("导出当前")

    cleanup(root, container)
  })

  it("creates and saves a classified writing skill", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1234)
    const { container, root } = await renderLibrary()

    expect(container.querySelector('[data-testid="writing-skill-library-view"]')).not.toBeNull()
    expect(container.textContent).toContain("写作 Skill")

    const createButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.includes("新建 Skill"))
    await click(createButton ?? null)

    await setInputValue(container.querySelector('[data-testid="writing-skill-name-input"]')!, "三翻四抖")
    await setInputValue(container.querySelector('[data-testid="writing-skill-description-input"]')!, "三次转折，四次震惊。")
    await setTextareaValue(
      container.querySelector('[data-testid="writing-skill-content-input"]')!,
      "每章设置三次局势变化和四次信息冲击。",
    )
    await click(container.querySelector('[data-testid="writing-skill-kind-review"]'))
    await click(container.querySelector('[data-testid="writing-skill-stage-review"]'))
    await click(container.querySelector('[data-testid="writing-skill-mode-autonomous"]'))

    await click(container.querySelector('[data-testid="writing-skill-save-button"]'))

    const saved = JSON.parse(savedConfigContent)
    expect(saved.skills[0]).toMatchObject({
      id: "skill:1234",
      name: "三翻四抖",
      description: "三次转折，四次震惊。",
      kind: ["structure", "planning", "review"],
      stages: ["planning", "drafting", "review"],
      modes: ["standard", "strict", "autonomous"],
      content: "每章设置三次局势变化和四次信息冲击。",
      source: "uploaded",
    })

    nowSpy.mockRestore()
    cleanup(root, container)
  })

  it("disables and deletes writing skills from the separate library", async () => {
    savedConfigContent = JSON.stringify({
      version: 1,
      selectedSkillId: "skill:three",
      disabledSkillIds: [],
      skills: [{
        id: "skill:three",
        name: "三翻四抖",
        description: "三次转折，四次震惊。",
        kind: ["structure", "planning"],
        stages: ["planning", "drafting"],
        modes: ["standard", "strict"],
        content: "每章设置三次局势变化和四次信息冲击。",
        source: "uploaded",
      }],
    })
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    const { container, root } = await renderLibrary()

    const enabled = container.querySelector<HTMLInputElement>('[data-testid="writing-skill-enabled-checkbox"]')
    expect(enabled?.checked).toBe(true)
    await click(enabled)
    expect(JSON.parse(savedConfigContent).disabledSkillIds).toEqual(["skill:three"])

    await click(container.querySelector('[data-testid="writing-skill-delete-button"]'))
    const saved = JSON.parse(savedConfigContent)
    expect(saved.skills.length).toBeGreaterThanOrEqual(10)
    expect(saved.skills.find((s: any) => s.id === "skill:three")).toBeUndefined()
    expect(saved.skills[0].source).toBe("built-in")
    expect(saved.selectedSkillId).toBe(saved.skills[0].id)

    confirmSpy.mockRestore()
    cleanup(root, container)
  })

  it("拒绝损坏的导入文件，导入 Markdown 后可导出完整配置", async () => {
    const { container, root } = await renderLibrary()
    const action = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label) ?? null
    try {
      dialog.open.mockResolvedValueOnce("C:/fixtures/损坏.json")
      readFileMock.mockResolvedValueOnce("{")
      await click(action("导入"))
      expect(container.textContent).toContain("JSON 文件格式不正确")
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      dialog.open.mockResolvedValueOnce("C:/fixtures/渡口节奏.md")
      readFileMock.mockResolvedValueOnce("每个场景交接前安排一个悬念。")
      await click(action("导入"))
      const imported = JSON.parse(savedConfigContent)
      expect(imported.skills.find((item: { id: string }) => item.id === imported.selectedSkillId)).toMatchObject({
        name: "渡口节奏", content: "每个场景交接前安排一个悬念。", source: "uploaded",
      })
      dialog.save.mockResolvedValueOnce("C:/fixtures/导出的规则.json")
      await click(action("导出"))
      expect(dialog.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "渡口节奏.json" }))
      expect(writeFile).toHaveBeenCalledWith("C:/fixtures/导出的规则.json", expect.stringContaining("每个场景交接前安排一个悬念。"))
      expect(container.textContent).toContain("导出成功")
    } finally {
      cleanup(root, container)
    }
  })

  it("在指定分类导入 JSON，重命名并删除分类后保留导入的技能", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    const { container, root } = await renderLibrary()
    const sidebar = container.querySelector('[data-testid="writing-skill-library-sidebar"]')!
    const action = (label: string, scope: ParentNode = sidebar) => [...scope.querySelectorAll("button")]
      .find(item => item.title === label || item.textContent?.trim() === label) ?? null
    const row = (label: string) => [...sidebar.querySelectorAll<HTMLElement>('[role="button"]')]
      .find(item => item.querySelector("span")?.textContent === label) ?? null
    const press = (element: HTMLElement, key: string) => act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }))
    })
    try {
      await click(action("+ 新建分类"))
      let editor = sidebar.querySelector<HTMLInputElement>('input[placeholder="输入分类名称"]')!
      await press(editor, "Enter")
      expect(writeFileAtomicMock).not.toHaveBeenCalled()
      await click(action("+ 新建分类"))
      editor = sidebar.querySelector<HTMLInputElement>('input[placeholder="输入分类名称"]')!
      await setInputValue(editor, " 渡口资料 ")
      await press(editor, "Enter")
      const category = JSON.parse(savedConfigContent).categories.find((item: { name: string }) => item.name === "渡口资料")
      expect(category).toMatchObject({ id: expect.any(String), name: "渡口资料" })

      await press(row("渡口资料")!, " ")
      expect(sidebar.textContent).toContain("还没有写作 Skill")
      dialog.open.mockResolvedValueOnce("C:\\fixtures\\渡河路线.JSON")
      readFileMock.mockResolvedValueOnce(JSON.stringify({ name: "渡河路线", content: "由东岸上船。", tags: ["航运"] }))
      await click(action("导入"))
      const imported = JSON.parse(savedConfigContent)
      const skillId = imported.selectedSkillId
      expect(imported.skills.find((item: { id: string }) => item.id === skillId)).toMatchObject({
        name: "渡河路线", content: "由东岸上船。", tags: ["航运"], categoryId: category.id,
      })
      await click(action("重命名", row("渡口资料")!))
      const rename = sidebar.querySelector<HTMLInputElement>('input[type="text"]')!
      await setInputValue(rename, "港口资料")
      await press(rename, "Enter")
      expect(JSON.parse(savedConfigContent).categories).toContainEqual(expect.objectContaining({ id: category.id, name: "港口资料" }))

      await click(action("删除", row("港口资料")!))
      expect(row("港口资料")).not.toBeNull()
      await click(action("删除", row("港口资料")!))
      expect(row("港口资料")).toBeNull()
      const afterDelete = JSON.parse(savedConfigContent)
      expect(afterDelete.categories).not.toContainEqual(expect.objectContaining({ id: category.id }))
      expect(afterDelete.skills.find((item: { id: string }) => item.id === skillId)).toMatchObject({
        content: "由东岸上船。", categoryId: "",
      })
      await press(row("未分类")!, "Enter")
      expect(row("渡河路线")).not.toBeNull()
      await press(row("最近使用")!, "Enter")
      expect(row("渡河路线")).not.toBeNull()
      await press(row("渡河路线")!, "Enter")
      expect(useWikiStore.getState().selectedWritingSkillLibrarySkillId).toBe(skillId)
    } finally {
      confirm.mockRestore()
      cleanup(root, container)
    }
  })

  it("导入取消、文件读取失败或配置保存失败时保留原技能", async () => {
    const { container, root } = await renderLibrary()
    const action = [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === "导入")!
    const previous = useWikiStore.getState().selectedWritingSkillLibrarySkillId
    try {
      await click(action)
      expect(writeFileAtomicMock).not.toHaveBeenCalled()
      dialog.open.mockResolvedValueOnce("C:/fixtures/读不到.md")
      readFileMock.mockRejectedValueOnce(new Error("读取失败"))
      await click(action)
      expect(container.textContent).toContain("导入失败")
      expect(writeFileAtomicMock).not.toHaveBeenCalled()

      dialog.open.mockResolvedValueOnce("C:/fixtures/待保存.md")
      readFileMock.mockResolvedValueOnce("从东岸绕行。")
      writeFileAtomicMock.mockRejectedValueOnce(new Error("配置目录不可写"))
      await click(action)
      expect(container.textContent).toContain("写作 Skill 保存失败")
      expect(useWikiStore.getState().selectedWritingSkillLibrarySkillId).toBe(previous)
      expect(savedConfigContent).toBe("")
    } finally {
      cleanup(root, container)
    }
  })

  it("链接技能可刷新只读正文，标签支持去重与移除后保存", async () => {
    const linkedPath = "C:/fixtures/城门.md"
    let linkedBody = "初始外部规则"
    savedConfigContent = JSON.stringify({
      version: 1, selectedSkillId: "linked-castle",
      skills: [{
        id: "linked-castle", name: "城门规则", description: "沿用原始外部规则", source: "linked", linkedPath,
        tags: ["保留项", "移除项"], kind: ["structure"], stages: ["drafting"], modes: ["standard"],
      }],
    })
    readFileMock.mockImplementation(async (path: string) => path === linkedPath ? linkedBody : savedConfigContent)
    const { container, root } = await renderLibrary()
    try {
      const body = container.querySelector<HTMLTextAreaElement>("textarea[readonly]")!
      expect(body.value).toBe("初始外部规则")
      linkedBody = "外部规则已更新"
      const reload = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === "重新读取")!
      await click(reload)
      expect(body.value).toBe("外部规则已更新")

      const tag = container.querySelector<HTMLInputElement>('input[placeholder="输入标签后按回车添加"]')!
      for (const value of ["新标签", "保留项"]) {
        await setInputValue(tag, value)
        await act(async () => tag.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
      }
      const remove = [...container.querySelectorAll("button")].find((item) => item.parentElement?.textContent?.trim() === "移除项×")!
      await click(remove)
      await click(container.querySelector('[data-testid="writing-skill-save-button"]'))
      const saved = JSON.parse(savedConfigContent).skills.find((item: { id: string }) => item.id === "linked-castle")
      expect(saved).toMatchObject({ source: "linked", linkedPath, tags: ["保留项", "新标签"] })
    } finally {
      cleanup(root, container)
    }
  })
})
