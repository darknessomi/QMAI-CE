import { describe, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { modelSupportsTools } from "@/lib/agent/config"
import { getProviderConfig } from "@/lib/llm-providers"
import type { LlmConfig } from "@/stores/wiki-store"
import { grokRuntimeConfig } from "@/lib/grok-cli"
import { normalizeProviderConfigs } from "@/lib/llm-context-size"
import { resolveModelConfig } from "@/lib/novel/model-resolver"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/lib/platform", () => ({ isTauri: () => true }))

const base: LlmConfig = {
  provider: "cursor-cli",
  apiKey: "",
  model: "composer-2-fast",
  ollamaUrl: "http://localhost:11434",
  customEndpoint: "http://127.0.0.1:8765/v1",
  maxContextSize: 200000,
  apiMode: "chat_completions",
  reasoning: { mode: "auto" },
}

describe("Grok Build CLI", () => {
  it("is usable when the preset is enabled without an API key", () => {
    expect(hasUsableLlm(base, {})).toBe(false)
    expect(hasUsableLlm(base, { "cursor-cli": { enabled: true } })).toBe(true)
  })

  it("supports native agent tools over the proxy", () => {
    expect(modelSupportsTools("composer-2-fast", "cursor-cli")).toBe(true)
    expect(modelSupportsTools("gpt-4o", "openai")).toBe(true)
  })

  it("uses only the application's active loopback endpoint and token, including for old settings", async () => {
    vi.mocked(invoke).mockResolvedValue({ baseUrl: "http://127.0.0.1:9123/v1", token: "session-token" })
    const runtime = await grokRuntimeConfig({ ...base, apiKey: "obsolete", model: "auto" })
    const cfg = getProviderConfig(runtime)
    expect(invoke).toHaveBeenCalledWith("grok_agent_proxy_ensure")
    expect(cfg.url).toBe("http://127.0.0.1:9123/v1/chat/completions")
    expect(cfg.headers.Authorization).toBe("Bearer session-token")
    expect(runtime.model).toBe("default")
    expect((await grokRuntimeConfig({ ...base, model: "grok-4.7" })).model).toBe("grok-4.7")
  })

  it("writes the saved effort and speed to the proxy, preserving xhigh and model defaults", () => {
    const modelKey = "cursor-cli/grok-4.7"
    const messages = [{ role: "user" as const, content: "你好" }]
    const build = (mode: "auto" | "xhigh", grokFastMode: boolean) => {
      const configs = normalizeProviderConfigs({ "cursor-cli": { reasoning: { mode }, grokFastMode } })
      const config = resolveModelConfig(modelKey, base, configs)
      return getProviderConfig({ ...config, customEndpoint: base.customEndpoint }).buildBody
    }
    const fast = build("xhigh", true)
    expect(fast(messages)).toMatchObject({ model: "grok-4.7", reasoning_effort: "xhigh", grok_fast: true })
    expect(fast(messages, { reasoning: { mode: "off" } })).toMatchObject({ reasoning_effort: "none" })
    const defaults = build("auto", false)(messages)
    expect(defaults).toMatchObject({ grok_fast: false })
    expect(defaults).not.toHaveProperty("reasoning_effort")
  })
})
