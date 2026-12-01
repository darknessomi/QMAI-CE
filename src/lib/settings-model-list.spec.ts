import { afterEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { invoke } from "@tauri-apps/api/core"

const fetchMock = vi.fn()

vi.mock("@/lib/tauri-fetch", () => ({
  getHttpFetch: async () => fetchMock,
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => true,
}))

function customConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "custom",
    apiKey: "sk-test",
    model: "gpt-4o",
    ollamaUrl: "http://localhost:11434",
    customEndpoint: "https://models.example.invalid/v1",
    maxContextSize: 128000,
    apiMode: "chat_completions",
    reasoning: { mode: "off" },
    ...overrides,
  }
}

afterEach(() => {
  fetchMock.mockReset()
  vi.mocked(invoke).mockReset()
})

describe("settings model list", () => {
  it("fetches custom OpenAI-compatible models from the normalized /models endpoint", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: "gpt-test" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    )

    const { fetchLlmModelList } = await import("./settings-model-list")
    const result = await fetchLlmModelList(customConfig())

    expect(fetchMock).toHaveBeenCalledWith("https://models.example.invalid/v1/models", {
      method: "GET",
      headers: {
        Authorization: "Bearer sk-test",
        Origin: "",
      },
    })
    expect(result.models).toEqual(["gpt-test"])
  })

  it("retries model list 403 responses with browser-compatible OpenAI headers", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: "example-model" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )

    const { fetchLlmModelList } = await import("./settings-model-list")
    const result = await fetchLlmModelList(customConfig())

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]).toEqual([
      "https://models.example.invalid/v1/models",
      {
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer sk-test",
          Accept: "application/json",
          "User-Agent": expect.stringContaining("Mozilla/5.0"),
        }),
      },
    ])
    expect(result.models).toEqual(["example-model"])
  })

  it("keeps the original 403 diagnostic when the compatibility retry cannot be sent", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockRejectedValueOnce(new TypeError("Refused to set unsafe header"))

    const { fetchLlmModelList } = await import("./settings-model-list")

    await expect(fetchLlmModelList(customConfig())).rejects.toThrow(
      "模型列表拉取失败：HTTP 403 forbidden",
    )
  })

  it("reads the configured local Claude CLI model from Tauri detection", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "2.1.169 (Claude Code)",
      path: "C:/Users/Administrator/AppData/Roaming/npm/claude.cmd",
      model: "haiku",
      error: null,
    })

    const { fetchLlmModelList } = await import("./settings-model-list")
    const result = await fetchLlmModelList(customConfig({
      provider: "claude-code",
      apiKey: "",
      model: "",
    }))

    expect(invoke).toHaveBeenCalledWith("claude_cli_detect")
    expect(result.models).toEqual(["haiku"])
  })

  it("reads the configured local Codex CLI model from Tauri detection", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "codex-cli 0.146.1",
      path: "C:/Users/Administrator/AppData/Roaming/npm/codex.cmd",
      model: "gpt-5.6-terra",
      appServerReady: true,
      dynamicToolsReady: true,
      models: ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"],
      error: null,
    })

    const { fetchLlmModelList } = await import("./settings-model-list")
    const result = await fetchLlmModelList(customConfig({
      provider: "codex-cli",
      apiKey: "",
      model: "",
    }))

    expect(invoke).toHaveBeenCalledWith("codex_cli_detect")
    expect(result.models).toEqual(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"])
  })

  it("reads the Antigravity model catalog detected by ACP", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "1.5.0",
      path: "/opt/homebrew/bin/agy",
      model: "gemini-3.8-flash-high",
      models: ["gemini-3.8-flash-high", "claude-sonnet-5-5-high", "gpt-oss-120b-medium"],
      error: null,
    })

    const { fetchLlmModelList } = await import("./settings-model-list")
    const result = await fetchLlmModelList(customConfig({
      provider: "antigravity-cli",
      apiKey: "",
      model: "",
    }))

    expect(invoke).toHaveBeenCalledWith("antigravity_cli_detect")
    expect(result.models).toEqual([
      "claude-sonnet-5-5-high",
      "gemini-3.8-flash-high",
      "gpt-oss-120b-medium",
    ])
  })

  it("lists the models advertised by the Grok session without an HTTP model request", async () => {
    vi.mocked(invoke).mockResolvedValue(["grok-4.7", "composer-2.5", "grok-4.7"])
    const { fetchLlmModelList } = await import("./settings-model-list")
    expect(await fetchLlmModelList(customConfig({ provider: "cursor-cli" }))).toEqual({
      models: ["composer-2.5", "grok-4.7"],
    })
    expect(invoke).toHaveBeenCalledWith("grok_cli_models")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects a Codex CLI without app-server dynamic tools", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      installed: true,
      version: "codex-cli 0.120.0",
      path: "/usr/local/bin/codex",
      appServerReady: false,
      dynamicToolsReady: false,
      models: [],
      error: "当前 Codex CLI 不支持 QMAI 主 Agent，请升级 Codex CLI。",
    })

    const { fetchLlmModelList } = await import("./settings-model-list")
    await expect(fetchLlmModelList(customConfig({
      provider: "codex-cli",
      apiKey: "",
      model: "",
    }))).rejects.toThrow("请升级 Codex CLI")
  })
})
