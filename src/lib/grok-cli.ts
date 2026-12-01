import { invoke } from "@tauri-apps/api/core"
import { isTauri } from "./platform"
import type { LlmConfig } from "@/stores/wiki-store"

export async function grokRuntimeConfig(config: LlmConfig): Promise<LlmConfig> {
  if (!isTauri()) throw new Error("Grok Build CLI 仅在桌面应用中可用。")
  const proxy = await invoke<{ baseUrl: string; token: string }>("grok_agent_proxy_ensure")
  const model = config.model.trim()
  return {
    ...config,
    customEndpoint: proxy.baseUrl,
    apiKey: proxy.token,
    apiMode: "chat_completions",
    model: !model || model === "auto" ? "default" : model,
  }
}

export async function cancelGrokToolCalls(toolCallIds: string[]): Promise<void> {
  if (toolCallIds.length) await invoke("grok_agent_cancel", { toolCallIds }).catch(() => {})
}
