// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@/i18n"
import { useWikiStore } from "@/stores/wiki-store"
import { createDeferred } from "@/test-helpers/deferred"
import { LlmProviderSection } from "./llm-provider-section"

const modelTestMocks = vi.hoisted(() => ({
  testSettingsLlmModel: vi.fn(),
  fetchLlmModelList: vi.fn(),
}))

// 新版模型设置界面（「我的模型配置」）只保留一个入口：预设卡片的「测试模型」
// 会调用 testSettingsLlmModel。旧界面的 testLlmConnection / testLlmFunction
// 两个按钮已随旧界面一并移除，因此这里改为 mock 新的测试入口。
vi.mock("@/lib/settings-model-test", () => ({
  testSettingsLlmModel: modelTestMocks.testSettingsLlmModel,
  normalizeModelTestError: (error: Error) => error,
}))
vi.mock("@/lib/settings-model-list", () => ({ fetchLlmModelList: modelTestMocks.fetchLlmModelList }))
vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: async () => async () => Response.json({ data: [{ id: "composer-2.5-fast" }] }),
}))

let host: HTMLDivElement
let root: Root

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function findButton(label: string, scope: ParentNode = host) {
  const button = Array.from(scope.querySelectorAll("button")).find((node) =>
    node.textContent?.includes(label),
  )
  if (!(button instanceof HTMLButtonElement)) {
    const labels = Array.from(scope.querySelectorAll("button")).map((node) => node.textContent?.trim() || "(icon)")
    throw new Error(`${label} button not found. Available buttons: ${labels.join(", ")}`)
  }
  return button
}

describe("LlmProviderSection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modelTestMocks.fetchLlmModelList.mockReset()
    ;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    useWikiStore.setState({
      llmConfig: {
        provider: "custom",
        apiKey: "sk-test",
        model: "deepseek-ai/DeepSeek-V3",
        ollamaUrl: "http://localhost:11434",
        customEndpoint: "https://api.siliconflow.cn/v1",
        maxContextSize: 131072,
        apiMode: "chat_completions",
        reasoning: { mode: "auto" },
      },
      providerConfigs: {
        deepseek: {
          apiKey: "sk-test",
          model: "deepseek-ai/DeepSeek-V3",
          baseUrl: "https://api.siliconflow.cn/v1",
          apiMode: "chat_completions",
          maxContextSize: 131072,
          reasoning: { mode: "auto" },
        },
      },
      activePresetId: "deepseek",
    })
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    vi.unstubAllGlobals()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  })

  it("tests the configured preset with its fully resolved model config", async () => {
    modelTestMocks.testSettingsLlmModel.mockResolvedValue({
      model: "deepseek-ai/DeepSeek-V3",
      content: "模型测试成功",
    })

    await act(async () => {
      root.render(<LlmProviderSection />)
    })
    await flush()

    const card = host.querySelector<HTMLElement>("[data-model-provider='deepseek']")
    if (!card) {
      throw new Error("deepseek provider card not found")
    }

    await act(async () => {
      findButton("DeepSeek", card).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    })
    await flush()

    await act(async () => {
      findButton("测试模型", card).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      await Promise.resolve()
    })
    await flush()

    // 该期望于 26f80ee 随「新版模型设置界面」变更：预设卡片改为单个「测试模型」，
    // 由 testSettingsLlmModel 发送一次真实对话测试；旧界面的「测试连接 / 测试功能」
    // 两个按钮已随旧界面一并移除（详见 GenxinLOG/20260927-1322-更新日志.md「旧版界面已移除，只保留新版」）。
    expect(modelTestMocks.testSettingsLlmModel).toHaveBeenCalledTimes(1)
    expect(modelTestMocks.testSettingsLlmModel).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: "sk-test",
      customEndpoint: "https://api.siliconflow.cn/v1",
      model: "deepseek-ai/DeepSeek-V3",
      provider: "custom",
    }))
    expect(host.textContent).toContain("测试通过（1/1）。本次测试没有保存配置。")
  })

  it("模型列表失败可重试，逐个测试选中模型并且只重试失败项", async () => {
    const initial = useWikiStore.getState().providerConfigs.deepseek
    modelTestMocks.fetchLlmModelList.mockRejectedValueOnce(new Error("目录暂不可用，凭据 sk-test"))
      .mockResolvedValueOnce({ models: ["fixture-first", "fixture-second"] })
    modelTestMocks.testSettingsLlmModel.mockReset()
      .mockResolvedValueOnce({ model: "fixture-first", content: "成功" })
      .mockRejectedValueOnce(new Error("测试请求失败，凭据 sk-test"))
      .mockResolvedValueOnce({ model: "fixture-second", content: "重试成功" })

    await act(async () => root.render(<LlmProviderSection />))
    const card = host.querySelector<HTMLElement>("[data-model-provider='deepseek']")!
    const click = async (label: string) => act(async () => findButton(label, card).click())
    await click("DeepSeek")
    await click("拉取模型")
    expect(card.textContent).toContain("目录暂不可用")
    expect(card.textContent).not.toContain("sk-test")
    await click("拉取模型")
    expect(card.textContent).toContain("已拉取 2 个模型")
    await click("全选")
    expect(findButton("fixture-first", card).getAttribute("aria-pressed")).toBe("true")
    expect(findButton("fixture-second", card).getAttribute("aria-pressed")).toBe("true")
    await click("fixture-first")
    expect(findButton("fixture-first", card).getAttribute("aria-pressed")).toBe("false")
    await click("fixture-first")

    await click("测试模型")
    expect(modelTestMocks.testSettingsLlmModel.mock.calls.slice(0, 2).map(([config]) => config.model).sort()).toEqual(["fixture-first", "fixture-second"])
    const failed = modelTestMocks.testSettingsLlmModel.mock.calls[1][0].model
    expect(card.textContent).toContain("测试完成，1/2 通过")
    expect(card.textContent).toContain("测试请求失败")
    expect(card.textContent).not.toContain("sk-test")
    await click("重试失败模型")
    expect(modelTestMocks.testSettingsLlmModel).toHaveBeenCalledTimes(3)
    expect(modelTestMocks.testSettingsLlmModel.mock.calls[2][0].model).toBe(failed)
    expect(card.textContent).toContain("测试通过（1/1）")
    expect(useWikiStore.getState().providerConfigs.deepseek).toEqual(initial)
  })

  it("配置变更后忽略旧模型目录，手动加入模型前阻止保存并可放弃草稿", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    const pending = createDeferred<{ models: string[] }>()
    modelTestMocks.fetchLlmModelList.mockImplementationOnce(() => pending.promise)
    try {
      await act(async () => root.render(<LlmProviderSection />))
      const card = host.querySelector<HTMLElement>("[data-model-provider='deepseek']")!
      const click = async (label: string) => act(async () => findButton(label, card).click())
      const edit = async (input: HTMLInputElement, value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
        input.dispatchEvent(new Event("input", { bubbles: true }))
      })
      await click("DeepSeek")
      await click("拉取模型")
      expect(findButton("拉取中", card).disabled).toBe(true)
      const apiKey = card.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!
      expect(apiKey.type).toBe("password")
      await edit(apiKey, "replacement-fixture-key")
      await act(async () => pending.resolve({ models: ["stale-remote-model"] }))
      expect(card.textContent).not.toContain("stale-remote-model")

      const model = card.querySelector<HTMLInputElement>('input[aria-label="模型"]')!
      await edit(model, "fixture-manual-a，fixture-manual-b")
      expect(findButton("保存配置", card).disabled).toBe(true)
      expect(card.textContent).toContain("还有未加入列表的模型 ID")
      await click("添加")
      expect(card.textContent).toContain("fixture-manual-a")
      expect(card.textContent).toContain("fixture-manual-b")
      expect(findButton("保存配置", card).disabled).toBe(false)

      await click("放弃修改")
      expect(card.textContent).not.toContain("fixture-manual-a")
      expect(apiKey.value).toBe("sk-test")
      expect(useWikiStore.getState().providerConfigs.deepseek?.apiKey).toBe("sk-test")
    } finally {
      confirm.mockRestore()
    }
  })

  it("提供方目录可创建未保存的预设和自定义配置，并自动展开对应表单", async () => {
    await act(async () => root.render(<LlmProviderSection />))
    await act(async () => findButton("添加提供方").click())
    const preset = host.querySelector<HTMLButtonElement>('[data-guide="model.preset.openai"]')!
    expect(preset.textContent).toContain("OpenAI")
    await act(async () => preset.click())
    const provider = host.querySelector<HTMLElement>('[data-model-provider="openai"]')!
    expect(provider.querySelector('[aria-label="API 密钥"]')).not.toBeNull()
    expect(host.querySelector('[data-guide="model.preset.openai"]')).toBeNull()
    expect(useWikiStore.getState().providerConfigs.openai).toBeUndefined()

    await act(async () => findButton("添加自定义模型").click())
    expect(host.querySelector('[data-model-provider^="custom-"]')).not.toBeNull()
    expect(provider.querySelector('[aria-label="API 密钥"]')).toBeNull()
    expect(Object.keys(useWikiStore.getState().providerConfigs)).toEqual(["deepseek"])
  })

  it("Cursor 设置区在代理失败后可重试，且更新成功才重新检查状态", async () => {
    const base = "http://127.0.0.1:8976"
    const healthy = { base_url: base, healthy: true, managed: true, error: null }
    const unavailable = { ...healthy, healthy: false, error: "测试代理未启动" }
    const agent = (version: string) => ({ installed: true, version, path: "/fixture/bin/agent", error: null })
    const update = createDeferred<{ ok: boolean; version: string; output: string; error: null }>()
    const detect = vi.fn().mockResolvedValueOnce(agent("1.0"))
      .mockResolvedValueOnce(agent("1.0")).mockResolvedValueOnce(agent("2.0"))
    const ensure = vi.fn().mockResolvedValueOnce(unavailable).mockResolvedValue(healthy)
    const status = vi.fn().mockResolvedValueOnce(unavailable).mockResolvedValue(healthy)
    const about = vi.fn().mockResolvedValueOnce({
      ...agent("1.0"), latest_status: "update_available", latest_version: "2.0",
    }).mockResolvedValueOnce({
      ...agent("2.0"), latest_status: "up_to_date", latest_version: "2.0",
    })
    const updateAgent = vi.fn().mockResolvedValueOnce({ ok: false, error: "already running" })
      .mockReturnValueOnce(update.promise)
    const commands: Record<string, (value?: unknown) => unknown> = {
      cursor_cli_detect: detect,
      cursor_proxy_ensure: ensure,
      cursor_proxy_status: status,
      cursor_cli_about: about,
      cursor_cli_update: updateAgent,
    }
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (command: string, args?: unknown) => commands[command]?.(args) ?? [],
    })
    useWikiStore.setState({ providerConfigs: { "cursor-cli": { enabled: true, model: "composer-2.5-fast" } } })
    await act(async () => root.render(<LlmProviderSection />))
    const card = host.querySelector<HTMLElement>('[data-model-provider="cursor-cli"]')!
    const click = (label: string) => act(async () => findButton(label, card).click())
    await click("Cursor CLI")
    await act(async () => expect.poll(() => card.textContent).toContain("测试代理未启动"))
    await click("重新检查")
    expect(card.textContent).toContain(`cursor-api-proxy 已就绪（${base}）`)
    expect(ensure).toHaveBeenLastCalledWith({ forceRestart: true })

    await click("检查更新")
    expect(card.textContent).toContain("可更新到 2.0")
    await click("更新 Agent")
    expect(card.textContent).toContain("已有更新在进行")
    expect(detect).toHaveBeenCalledTimes(2)
    await click("更新 Agent")
    expect(findButton("更新 Agent", card).disabled).toBe(true)
    expect(card.textContent).toContain("正在更新 Agent")
    await act(async () => update.resolve({ ok: true, version: "2.0", output: "", error: null }))
    expect(card.textContent).toContain("已更新到 2.0")
    expect(card.textContent).toContain("Cursor agent 可用 2.0")
    expect(detect).toHaveBeenCalledTimes(3)
    await click("检查更新")
    expect(card.textContent).toContain("已是最新版")
  })

  it.each([
    ["claude-code-cli", "Claude Code CLI", "claude_cli_detect", "Claude CLI"],
    ["codex-cli", "Codex CLI", "codex_cli_detect", "Codex CLI"],
    ["antigravity-cli", "Antigravity CLI", "antigravity_cli_detect", "Antigravity CLI"],
  ])("%s 显示原生检测失败原因，重试后更新版本和路径", async (id, title, command, readyLabel) => {
    const invokeDetect = vi.fn().mockRejectedValueOnce(new Error("测试命令暂不可用"))
      .mockResolvedValueOnce({
        installed: true,
        version: "2.5.0",
        path: "/fixture/bin/model",
        error: null,
        ...(id === "codex-cli" ? { appServerReady: true, dynamicToolsReady: true } : {}),
        ...(id === "antigravity-cli" ? { models: ["fixture-model"] } : {}),
      })
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: async (name: string) => name === command ? invokeDetect() : [],
    })
    useWikiStore.setState({ providerConfigs: { [id]: { enabled: true } } })
    await act(async () => root.render(<LlmProviderSection />))
    const card = host.querySelector<HTMLElement>(`[data-model-provider="${id}"]`)!
    await act(async () => findButton(title, card).click())
    expect(card.textContent).toContain("测试命令暂不可用")
    await act(async () => findButton("重新检查", card).click())
    expect(card.textContent).toContain(`${readyLabel} 可用 2.5.0`)
    expect(card.textContent).toContain("/fixture/bin/model")
    expect(invokeDetect).toHaveBeenCalledTimes(2)
  })
})
