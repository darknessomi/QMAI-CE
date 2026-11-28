// @vitest-environment jsdom

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { isBuiltinPluginEnabled, setBuiltinPluginEnabled } from "@/lib/plugins/builtin-state"

vi.mock("./writing-workspace", () => ({ WritingWorkspace: () => <div data-testid="stub-writing-workspace" /> }))
vi.mock("@/components/chat/ai-chat-tab-container", () => ({
  AIChatTabContainer: () => <div data-testid="stub-ai-chat-tab" />,
}))
vi.mock("@/components/skill-library/unified-skill-library-view", () => ({
  UnifiedSkillLibraryView: () => <div data-testid="stub-unified-skill-library" />,
}))
vi.mock("@/components/skill-library/persona-skill-view", () => ({
  PersonaSkillView: () => <div data-testid="stub-persona-skill-view" />,
}));
vi.mock("@/components/settings/settings-view", () => ({ SettingsView: () => <h1>应用设置</h1> }))
vi.mock("@/components/sources/sources-view", () => ({ SourcesView: () => <h1>大纲工作区</h1> }))
vi.mock("@/components/lint/lint-view", () => ({ LintView: () => <h1>维基资料检查</h1> }))
vi.mock("@/components/novel/memory-center-view", () => ({ MemoryCenterView: () => <h1>小说记忆中心</h1> }))
vi.mock("@/components/search/search-view", () => ({ SearchView: () => <h1>搜索书内素材</h1> }))
vi.mock("@/components/review/review-center-view", () => ({ ReviewCenterView: () => <h1>小说审查中心</h1> }))
vi.mock("@/components/settings/sections/maintenance-section", () => ({ MaintenanceSection: () => <h1>应用维护</h1> }))
vi.mock("@/components/plugins/plugin-center-view", () => ({ PluginCenterView: () => <h1>内置和已安装插件</h1> }))

import { ContentArea } from "./content-area"

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/**
 * 去掉注释后的源码副本（同仓内其余 `stripComments` 的写法）。
 * 凡是「文件里有没有这个标识符」这类断言，都必须先去掉注释再查 ——
 * 否则一句**讨论**该标识符的注释就能让断言变绿（本仓已栽过多次）。
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
}

async function renderWithView(activeView: WikiState["activeView"]) {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    useWikiStore.getState().setActiveView(activeView)
    root.render(<ContentArea />)
  })
  // lazy() 的 dynamic import 需要多轮微任务才能落地
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
  return { container, root }
}

function cleanup(root: Root, container: HTMLElement) {
  act(() => root.unmount())
  document.body.removeChild(container)
}

describe("ContentArea 技能库视图路由", () => {
  beforeEach(() => {
    useWikiStore.getState().setActiveView("skillLibrary")
  })

  /*
   * 行为测试，不是源码文本断言：内容区的 switch 若漏掉新视图，
   * 它会掉进 `default:` —— 而 default 渲染的是 **AIChatTabContainer**（不是白屏），
   * 于是「技能库」位置上出现 AI 会话，`tsc` 不会有任何意见。
   */
  it("renders the unified skill library for the 文风 view", async () => {
    const { container, root } = await renderWithView("writingStyleLibrary")

    expect(container.querySelector('[data-testid="stub-unified-skill-library"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stub-ai-chat-tab"]')).toBeNull()

    cleanup(root, container)
  })

  it("renders the unified skill library for the existing writing-skill view", async () => {
    const { container, root } = await renderWithView("writingSkillLibrary")

    expect(container.querySelector('[data-testid="stub-unified-skill-library"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stub-ai-chat-tab"]')).toBeNull()

    cleanup(root, container)
  })

  /*
   * 人物 Skill 已从技能库移出，必须**直接**渲染人物页。
   * 走 UnifiedSkillLibraryView 会在它内部 resolveActiveTab 抛错
   * （「技能库视图收到了非技能库的 activeView」）—— 这是用户实测崩过的路径，
   * 所以这里必须盯住「不再走技能库组件」而不是只盯「渲染出了点什么」。
   */
  it("renders the persona view directly for the 人物 Skill view", async () => {
    const { container, root } = await renderWithView("personaSkillLibrary")

    expect(container.querySelector('[data-testid="stub-persona-skill-view"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stub-unified-skill-library"]')).toBeNull()
    expect(container.querySelector('[data-testid="stub-ai-chat-tab"]')).toBeNull()

    cleanup(root, container)
  })

  it("renders the unified skill library for the 收藏 view", async () => {
    const { container, root } = await renderWithView("skillFavorites")

    expect(container.querySelector('[data-testid="stub-unified-skill-library"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="stub-ai-chat-tab"]')).toBeNull()

    cleanup(root, container)
  })

  /*
   * ⚠️ 这条守卫来自一次真实的**静默死代码**事故，不是预防性洁癖。
   *
   * `feature/character-skill` 的 `a5b5edd3` 在给技能库加「人物 Skill」时，
   * 除了加 `case "personaSkillLibrary":` 标签，还**多贴了一整份**
   * `content = (<Suspense>…<UnifiedSkillLibraryView />…</Suspense>); break;`。
   * 由于它落在**前一个 `break;` 之后**，那是一段**不可达代码**：
   *   - `tsc` 默认不报不可达代码 ⇒ `npm run typecheck` exit 0；
   *   - 行为与只有一份时**完全相同** ⇒ 全套 764 文件 / 7877 用例照绿；
   *   - 于是它一路合并进了 `main`，没人发现。
   *
   * 它今天仍然只是「冗余」，但这类形状再多几轮就会变成「改了一个渲染点、
   * 另一个还在生效」那种真正难查的问题。所以钉住**渲染点恰好一个**：
   * 源码里 `<UnifiedSkillLibraryView />` 出现 2 次以上就直接红。
   * ⚠️ 先 `stripComments` —— 本文件上下文中「讨论」该组件的注释不算命中。
   */
  it("技能库在内容区只有一个渲染点（防不可达的重复块）", () => {
    const source = stripComments(readFileSync(resolve(__dirname, "content-area.tsx"), "utf8"))
    const renderPoints = source.match(/<UnifiedSkillLibraryView\s*\/>/g) ?? []
    expect(renderPoints).toHaveLength(1)

    // 保留各个受支持的技能库和人物管理路由。
    for (const view of [
      "skillLibrary",
      "writingSkillLibrary",
      "writingStyleLibrary",
      "personaSkillLibrary",
      "skillFavorites",
    ]) {
      expect(source).toContain(`case "${view}":`)
    }
  })
})

describe("社区版旧视图兼容", () => {
  it.each(["soul", "bookAnalysis", "storySimulation"] as const)("恢复旧视图 %s 时进入章节", async (view) => {
    const { container, root } = await renderWithView(view)
    expect(useWikiStore.getState().activeView).toBe("wiki")
    expect(container.querySelector('[data-testid="stub-writing-workspace"]')).not.toBeNull()
    cleanup(root, container)
  })
})

describe("工作区主视图", () => {
  it.each([
    ["settings", "应用设置"],
    ["sources", "大纲工作区"],
    ["search", "搜索书内素材"],
    ["reviewCenter", "小说审查中心"],
    ["maintenance", "应用维护"],
    ["plugins", "内置和已安装插件"],
  ] as const)("选择 %s 时挂载指定工作区", async (view, heading) => {
    const { container, root } = await renderWithView(view)
    try {
      await expect.poll(async () => {
        await act(async () => {})
        return container.querySelector("h1")?.textContent
      }).toBe(heading)
      expect(container.querySelector('[data-testid="stub-ai-chat-tab"]')).toBeNull()
    } finally {
      cleanup(root, container)
    }
  })

  it("同一个检查入口随小说模式切换记忆中心和资料检查", async () => {
    const before = useWikiStore.getState().novelMode
    useWikiStore.setState({ novelMode: true })
    const { container, root } = await renderWithView("lint")
    const heading = () => container.querySelector("h1")?.textContent
    try {
      await expect.poll(heading).toBe("小说记忆中心")
      await act(async () => useWikiStore.getState().setNovelMode(false))
      await expect.poll(heading).toBe("维基资料检查")
    } finally {
      cleanup(root, container)
      useWikiStore.setState({ novelMode: before })
    }
  })

  it.each([
    ["search", "plot-search", "剧情搜索"],
    ["reviewCenter", "review-center", "审查中心"],
  ] as const)("恢复到已停用的 %s 视图时提供插件页入口", async (view, plugin, title) => {
    const wasEnabled = isBuiltinPluginEnabled(plugin)
    setBuiltinPluginEnabled(plugin, false)
    const { container, root } = await renderWithView(view)
    try {
      expect(container.querySelector('[data-ui-page="builtin-disabled"] h2')?.textContent).toBe(`「${title}」已关闭`)
      const open = [...container.querySelectorAll("button")].find((item) => item.textContent === "打开插件页")!
      await act(async () => open.click())
      expect(useWikiStore.getState().activeView).toBe("plugins")
      await expect.poll(() => container.querySelector("h1")?.textContent).toBe("内置和已安装插件")
    } finally {
      cleanup(root, container)
      setBuiltinPluginEnabled(plugin, wasEnabled)
    }
  })
})
