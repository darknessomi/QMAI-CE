// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, expect, it, vi } from "vitest"
import App from "./App"
import { NovelMigrationDialog } from "@/components/project/novel-migration-dialog"
import type { MigrationView } from "@/lib/novel-migration"
import { useChatStore } from "@/stores/chat-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { useReviewStore } from "@/stores/review-store"
import { useWikiStore } from "@/stores/wiki-store"
import { createTempProject, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import type { WikiProject } from "@/types/wiki"

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), settings: new Map<string, unknown>(), appData: "" }))

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(),
  invoke: mocks.invoke,
}))
vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tauri-apps/api/event")>(),
  listen: async () => () => undefined,
}))
vi.mock("@tauri-apps/api/path", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/path")>(),
  appDataDir: async () => mocks.appData,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => undefined, setTitle: async () => undefined }),
}))
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/platform")>(),
  isTauri: () => true,
}))
vi.mock("@/lib/web-store", () => ({
  getStore: async () => ({
    get: async (key: string) => mocks.settings.get(key),
    set: async (key: string, value: unknown) => { mocks.settings.set(key, value) },
    delete: async (key: string) => mocks.settings.delete(key),
    save: async () => undefined,
  }),
  flushAppState: async () => undefined,
}))
vi.mock("@/lib/migration-reader-flush", () => ({ flushMigrationReaders: async () => undefined }))
vi.mock("@/lib/reset-project-state", () => ({ resetProjectState: async () => undefined }))
vi.mock("@/components/uitest/ui-test-shell", () => ({
  UiTestShell: ({ project, onSwitchProject }: { project?: WikiProject | null; onSwitchProject: () => void }) => (
    <main>{project ? <><span>{project.name}</span><button onClick={onSwitchProject}>返回书架</button></> : "书架"}</main>
  ),
}))

beforeEach(() => {
  mocks.settings.clear()
  mocks.invoke.mockReset()
  mocks.appData = ""
  useWikiStore.setState(useWikiStore.getInitialState())
  useChatStore.setState(useChatStore.getInitialState())
  useReviewStore.setState(useReviewStore.getInitialState())
  useOutlineChatStore.setState(useOutlineChatStore.getInitialState())
})

it("启动时迁移失败并返回书架后加载全局配置，且不自动重新打开项目", async () => {
  const preparing: MigrationView = {
    path: "/books/old", phase: "preparing", stage: "正在准备迁移", detail: "",
    completed: 0, total: 0, canLeave: false,
  }
  let view: MigrationView | null = preparing
  const migrationError = "旧 cognition-state.json 有无法从正文快照复现的认知内容"
  mocks.invoke.mockImplementation(async (command: string, args?: { detail: string }) => {
    switch (command) {
      case "novel_migration_status":
      case "inspect_novel_migration":
        return view
      case "run_novel_migration":
        view = { ...preparing, phase: "failed", stage: "迁移未完成", detail: migrationError, canLeave: true }
        throw new Error(migrationError)
      case "fail_novel_migration_preparation":
        view = { ...preparing, phase: "failed", stage: "迁移未完成", detail: args?.detail ?? "", canLeave: true }
        return
      case "leave_novel_migration":
        view = null
    }
  })

  const savedModel = { ...useWikiStore.getState().llmConfig, model: "saved-global-model" }
  const previousBook = { id: "recent", name: "上次打开的小说", path: "/books/recent" }
  mocks.settings.set("llmConfig", savedModel)
  mocks.settings.set("theme__uiTest", "dark")
  mocks.settings.set("lastProject", previousBook)

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false } },
  })
  const host = document.createElement("div")
  document.body.appendChild(host)
  const root = createRoot(host)
  const returnButton = () => [...host.querySelectorAll("button")].find((button) => button.textContent === "返回书架")

  try {
    await act(async () => root.render(<><App /><NovelMigrationDialog /></>))
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(returnButton()).toBeDefined()
    })
    expect(host.querySelector("[role=alert]")?.textContent).toBe(migrationError)
    await act(async () => returnButton()?.click())
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(host.querySelector("main")?.textContent).toBe("书架")
    })

    expect(useWikiStore.getState().llmConfig.model).toBe(savedModel.model)
    expect(useWikiStore.getState().theme).toBe("dark")
    expect(useWikiStore.getState().project).toBeNull()
    expect(mocks.settings.get("llmConfig")).toMatchObject({ model: savedModel.model })
    expect(mocks.settings.get("lastProject")).toEqual(previousBook)
    expect(mocks.invoke).toHaveBeenCalledWith("leave_novel_migration")
    const inspections = mocks.invoke.mock.calls.filter(([command]) => command === "inspect_novel_migration")
    expect(inspections).toEqual([["inspect_novel_migration", { path: "/books/old" }]])
  } finally {
    act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal")
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close")
    vi.unstubAllGlobals()
  }
})

it("恢复上一次项目的章节、聊天和审查项，回到书架时释放项目与插件宿主", async () => {
  const fixture = await createTempProject("app-workspace")
  const project = { id: "dock-novel", name: "渡口旧事", path: fixture.path }
  mocks.appData = `${fixture.path}/app-data`
  const chapterPath = `${fixture.path}/wiki/chapters/第2章.md`
  const chatConversations = [
    { id: "old", title: "旧会话", createdAt: 1, updatedAt: 2, deAiMode: false },
    { id: "current", title: "渡口讨论", createdAt: 2, updatedAt: 7, deAiMode: false },
  ]
  const chatMessages = [{ id: "m1", conversationId: "current", role: "user", content: "保留渡船时间表", timestamp: 6 }]
  const reviews = [{ id: "r1", type: "confirm", title: "核对潮位", description: "第二章", options: [], resolved: false, createdAt: 1 }]
  const outlines = [{ id: "outline", title: "渡口设定", messages: [], createdAt: 1, updatedAt: 2 }]
  await Promise.all([
    writeFileRaw(chapterPath, "# 第2章\n\n守卫换岗。"),
    writeFileRaw(`${fixture.path}/.qmai/project.json`, JSON.stringify({ id: project.id, createdAt: 1 })),
    writeFileRaw(`${fixture.path}/.qmai/conversations.json`, JSON.stringify({
      conversations: chatConversations, runStates: { current: { status: "running", updatedAt: 7 } },
    })),
    writeFileRaw(`${fixture.path}/.qmai/chats/current.json`, JSON.stringify(chatMessages)),
    writeFileRaw(`${fixture.path}/.qmai/review.json`, JSON.stringify(reviews)),
    writeFileRaw(`${fixture.path}/.qmai/outline-chats.json`, JSON.stringify({ conversations: outlines, activeConversationId: "outline" })),
  ])
  mocks.settings.set("lastProject", project)
  mocks.settings.set("projectLastReadChapters", { [project.id]: chapterPath })
  mocks.settings.set("uiBodyFontPx", 23)
  mocks.settings.set("outlineWorkflowMode", "fast")
  mocks.settings.set("aiChatModel", "deepseek/fixture-model")
  mocks.settings.set("aiWorkflowMode", "discuss")
  mocks.settings.set("aiWorkflowModeBeforeDiscuss", "fast")
  mocks.settings.set("defaultLlmModel", "deepseek/fixture-model")
  mocks.settings.set("activePresetId", "deepseek")
  mocks.settings.set("providerConfigs", {
    deepseek: {
      enabled: true, apiKey: "fixture-key", model: "fixture-model", baseUrl: "https://fixture.invalid/v1",
      savedModels: [{ id: "fixture-model", name: "测试模型", model: "fixture-model", createdAt: 1 }],
    },
  })
  mocks.settings.set("llmConfig", { ...useWikiStore.getState().llmConfig, model: "stale-model" })
  const searchApiConfig = { provider: "none", apiKey: "", searXngUrl: "http://localhost:7080" }
  const proxyConfig = { enabled: false, url: "http://localhost:8080", bypassLocal: true }
  mocks.settings.set("searchApiConfig", searchApiConfig)
  mocks.settings.set("proxyConfig", proxyConfig)
  mocks.settings.set("novelMode", false)
  mocks.settings.set("maxHistoryMessages", 14)
  mocks.settings.set("projectNovelConfigs", { [project.id]: { chapterTargetChars: 4200 } })
  mocks.invoke.mockImplementation(async (command: string, args?: { path: string; contents: string }) => {
    const path = args?.path ?? ""
    switch (command) {
      case "open_project":
        expect(path).toBe(fixture.path)
        return { name: project.name, path }
      case "read_file":
        return realFs.readFile(path)
      case "read_markdown_batch":
        return []
      case "file_exists":
        return realFs.fileExists(path)
      case "list_directory":
        return realFs.listDirectory(path)
      case "create_directory":
        return realFs.createDirectory(path)
      case "write_file":
      case "write_file_atomic":
        return realFs.writeFileAtomic(path, args!.contents)
      case "plugins_tools":
      case "plugins_providers":
      case "plugins_hooks":
        return []
      default:
        return null
    }
  })
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(<App />))
    await act(async () => {
      await vi.waitFor(() => {
        expect(useWikiStore.getState().selectedFile).toBe(chapterPath)
        expect(useChatStore.getState().activeConversationId).toBe("current")
        expect(useReviewStore.getState().items).toEqual(reviews)
        expect(useOutlineChatStore.getState().conversations.map(item => item.title)).toEqual(["渡口设定"])
      })
    })
    expect(useWikiStore.getState()).toMatchObject({
      project, novelMode: true, chatExpanded: true, uiBodyFontPx: 23, outlineWorkflowMode: "fast",
      aiChatModel: "deepseek/fixture-model", aiWorkflowMode: "discuss", aiWorkflowModeBeforeDiscuss: "autonomous",
      defaultLlmModel: "deepseek/fixture-model", activePresetId: "deepseek", searchApiConfig, proxyConfig,
      llmConfig: { model: "fixture-model", customEndpoint: "https://fixture.invalid/v1" },
      novelConfig: { chapterTargetChars: 4200 },
    })
    expect(mocks.settings.get("llmConfig")).toMatchObject({ model: "fixture-model" })
    expect(useChatStore.getState().maxHistoryMessages).toBe(14)
    expect(useChatStore.getState().messages).toMatchObject(chatMessages)
    expect(useChatStore.getState().runStates.current).toMatchObject({ status: "interrupted" })
    expect(mocks.invoke).toHaveBeenCalledWith("plugins_set_project", { root: project.path })
    expect(host.querySelector("main")?.textContent).toContain(project.name)

    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click())
    expect(useWikiStore.getState().project).toBeNull()
    expect(useWikiStore.getState().selectedFile).toBeNull()
    expect(host.querySelector("main")?.textContent).toBe("书架")
    expect(mocks.invoke).toHaveBeenCalledWith("release_project_session")
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "plugins_set_project")).toEqual([
      ["plugins_set_project", { root: project.path }],
      ["plugins_set_project", { root: null }],
    ])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    await fixture.cleanup()
  }
})
