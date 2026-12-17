import { invoke } from "@tauri-apps/api/core"
import { useWikiStore, type JevConfig } from "@/stores/wiki-store"

export type { JevConfig } from "@/stores/wiki-store"

export const GEMINI_DECISION = {
  endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
  model: "gemini-decision-2",
} as const

export const TYPESAFE_JEV = {
  endpoint: "https://api.typesafe.ai/v1/systemone",
  model: "jev-latest",
} as const

export function jevProvider(config: JevConfig): "google" | "typesafe" | "custom" {
  const endpoint = config.endpoint.trim().replace(/\/+$/, "")
  const model = config.model.trim()
  if (endpoint === GEMINI_DECISION.endpoint && model === GEMINI_DECISION.model) return "google"
  if ((endpoint === TYPESAFE_JEV.endpoint || endpoint === "https://api.typesafe.ai/v1") && model === TYPESAFE_JEV.model) return "typesafe"
  return "custom"
}

export function getJevConfigState(): { config: JevConfig | null; error: string | null } {
  const { jevConfig: config, jevConfigLoadError: error } = useWikiStore.getState()
  return { config, error }
}

export function getJevConfig(): JevConfig | null {
  const { config, error } = getJevConfigState()
  if (error) throw new Error(error)
  return config
}

export function normalizeJevConfig(config: JevConfig, requireKey = true): JevConfig {
  const endpoint = config.endpoint.trim()
  const model = config.model.trim()
  let url: URL
  try { url = new URL(endpoint) } catch { throw new Error("请输入有效的决策模型服务地址。") }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("决策模型服务地址须为 HTTP 或 HTTPS 地址，密钥请填写在专用输入框。")
  }
  if (!model) throw new Error("请填写模型 ID。")
  const google = url.href.replace(/\/+$/, "") === GEMINI_DECISION.endpoint
  if (google || model === GEMINI_DECISION.model) {
    if (!google) throw new Error(`Gemini Decision 2 请使用 Google 官方接口 ${GEMINI_DECISION.endpoint}`)
    if (model !== GEMINI_DECISION.model) throw new Error(`Google 决策模型 ID 请填写 ${GEMINI_DECISION.model}。`)
    if (requireKey && !config.apiKey?.trim()) throw new Error("请填写 Google API 密钥。")
    return { ...GEMINI_DECISION, apiKey: config.apiKey?.trim() }
  }
  if (jevProvider(config) === "typesafe") {
    if (requireKey && !config.apiKey?.trim()) throw new Error("请填写 TypeSafe API 密钥。")
    return { ...TYPESAFE_JEV, apiKey: config.apiKey?.trim() }
  }
  return { endpoint, model, ...(config.apiKey?.trim() ? { apiKey: config.apiKey.trim() } : {}) }
}

let savedRevision = 0

// 顶层保留原有的单份配置格式。运行时只把启用项交给检索和写作判定。
function configState(selected: JevConfig | null, others: JevConfig[], disabled: boolean) {
  const all = selected ? [selected, ...others] : others
  if (new Set(all.map(jevProvider)).size !== all.length) throw new Error("决策模型配置重复，请检查自定义服务地址和模型 ID。")
  return {
    jevConfig: disabled ? null : selected,
    jevInactiveConfigs: disabled ? all : others,
    jevConfigLoadError: null,
  }
}

export async function loadJevConfig(): Promise<void> {
  const revision = savedRevision
  try {
    const raw = await invoke<string | null>("jev_config_load")
    const value = raw === null ? null : JSON.parse(raw)
    const config = value === null ? null : normalizeJevConfig(value, false)
    const others = (value?.otherConfigs ?? []).map((item: JevConfig) => normalizeJevConfig(item, false))
    // 不含凭据的备份可以回填预设，但补齐密钥前不能启用。
    const missingKey = config && jevProvider(config) !== "custom" && !config.apiKey
    const state = configState(config, others, value?.disabled === true || Boolean(missingKey))
    if (savedRevision === revision) useWikiStore.setState(state)
  } catch {
    if (savedRevision === revision) useWikiStore.setState({
      jevConfig: null,
      jevInactiveConfigs: [],
      jevConfigLoadError: "无法读取已保存的决策配置。请检查本机凭据文件，或重新填写后保存。",
    })
  }
}

export async function saveJevConfig(value: JevConfig | null, otherConfigs: JevConfig[] = []): Promise<void> {
  const config = value && normalizeJevConfig(value)
  const others = otherConfigs.map(item => {
    try { return normalizeJevConfig(item, false) }
    catch (error) {
      if (error instanceof Error) throw new Error(`请检查「自定义」配置。${error.message}`)
      throw error
    }
  })
  const state = configState(config, others, !config)
  const selected = config ?? others[0]
  const remaining = config ? others : others.slice(1)
  const stored = selected ? {
    ...selected,
    ...(!config && { disabled: true }),
    ...(remaining.length > 0 && { otherConfigs: remaining }),
  } : null
  try {
    await invoke("jev_config_save", { contents: JSON.stringify(stored) })
  } catch {
    throw new Error("决策配置未保存。请确认已打开新版桌面应用，并检查本机凭据目录的写入权限。")
  }
  savedRevision++
  useWikiStore.setState(state)
}

export async function testJevConfig(config: JevConfig): Promise<void> {
  const normalized = normalizeJevConfig(config)
  try {
    await invoke("sag_test_jev", { config: normalized })
  } catch (error) {
    throw jevServiceError(error)
  }
}

export function jevServiceError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (/(?:资料|原文|禁读状态).*(?:已变化|已删除|已移动)/.test(message)) {
    return new Error("项目原文或禁读状态已变化，请重新扫描。")
  }
  const status = message.match(/HTTP\s+(\d{3})/i)?.[1]
  if (status === "401" || status === "403") return new Error(`鉴权失败（HTTP ${status}），请检查访问密钥和模型权限。`)
  if (status === "404") return new Error("找不到决策接口（HTTP 404），请检查服务地址和模型 ID。")
  if (status === "429") return new Error("服务请求过于频繁（HTTP 429），请稍后重试。")
  if (status) return new Error(`决策服务返回 HTTP ${status}，请检查模型配置和服务状态。`)
  if (/超时|timed out/i.test(message)) return new Error("决策服务请求超时，请检查网络或稍后重试。")
  if (/连接|connect|network/i.test(message)) return new Error("无法连接决策服务，请检查地址、网络和代理设置。")
  if (/概率|评分|数量|JSON|响应|判定|answers|decisions/i.test(message)) return new Error("决策服务返回了无效响应，请确认接口与模型匹配并返回有效概率。")
  return new Error("决策服务不可用，请检查配置和服务状态。")
}
