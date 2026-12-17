import { useState } from "react"
import { ResourceLink } from "@/components/settings/resource-link"
import { HELP_LINKS } from "@/config/help-links"
import { useWikiStore, type JevConfig } from "@/stores/wiki-store"
import { GEMINI_DECISION, TYPESAFE_JEV, jevProvider, saveJevConfig, testJevConfig } from "@/lib/jev-config"
import { ModelSecretInput } from "./model-secret-input"
import { useModelDraftGuard } from "./model-draft-guard"
import "./model-settings.css"

const providers = [
  { id: "google", name: "Google Gemini Decision 2", hint: GEMINI_DECISION.model, url: HELP_LINKS.geminiDecision, link: "Google 官方文档" },
  { id: "typesafe", name: "TypeSafe Jev", hint: TYPESAFE_JEV.model, url: HELP_LINKS.typeSafeJev, link: "TypeSafe 官方文档" },
  { id: "custom", name: "自定义", hint: "中转服务或本地部署", url: HELP_LINKS.openJev, link: "OpenJev 部署文档" },
] as const
type Provider = ReturnType<typeof jevProvider>

function initialForm(saved: JevConfig | null, inactive: JevConfig[]) {
  const configs: Record<Provider, JevConfig> = {
    google: GEMINI_DECISION, typesafe: TYPESAFE_JEV, custom: { endpoint: "", model: "" },
  }
  for (const item of inactive) configs[jevProvider(item)] = item
  if (saved) configs[jevProvider(saved)] = saved
  const current = saved ?? inactive[0]
  const selected: Provider = current ? jevProvider(current) : "google"
  return { configs, selected, enabled: Boolean(saved) }
}

function hasValues(config: JevConfig, id: Provider) {
  return Boolean(config.apiKey?.trim() || (id === "custom" && (config.endpoint.trim() || config.model.trim())))
}

export function JevModelSettings() {
  const saved = useWikiStore(state => state.jevConfig)
  const inactive = useWikiStore(state => state.jevInactiveConfigs)
  const loadError = useWikiStore(state => state.jevConfigLoadError)
  const [edits, setEdits] = useState<ReturnType<typeof initialForm> | null>(null)
  const form = edits ?? initialForm(saved, inactive)
  const { configs, selected, enabled } = form
  const draft = configs[selected]
  const provider = providers.find(item => item.id === selected)!
  const custom = selected === "custom"
  const changed = edits !== null
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null)

  const change = (patch: Partial<typeof form>) => {
    setEdits({ ...form, ...patch })
    setFeedback(null)
  }
  const update = (patch: Partial<JevConfig>) => {
    const next = { ...draft, ...patch }
    if (draft.endpoint.trim() && next.endpoint.trim() !== draft.endpoint.trim()) next.apiKey = ""
    change({ configs: { ...configs, [selected]: next }, enabled: hasValues(next, selected) })
  }
  const save = async () => {
    setBusy(true)
    try {
      const others = providers
        .filter(({ id }) => id !== selected && hasValues(configs[id], id))
        .map(({ id }) => configs[id])
      if (enabled) {
        await saveJevConfig(draft, others)
      } else {
        if (hasValues(draft, selected)) others.unshift(draft)
        await saveJevConfig(null, others)
      }
      setEdits(null)
      setFeedback({
        text: !enabled
          ? "SAG2 原文检索已停用，已恢复基础检索和大语言模型判断。"
          : "决策模型配置已保存，书内原文检索将使用 SAG2。",
      })
      return true
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "决策模型配置保存失败。", error: true })
      return false
    } finally { setBusy(false) }
  }
  useModelDraftGuard("jev", "决策模型", changed, busy, save, () => { setEdits(null); setFeedback(null) })

  const test = async () => {
    setBusy(true)
    setFeedback({ text: "正在测试连接…" })
    try {
      await testJevConfig(draft)
      setFeedback({ text: "测试通过，服务返回了有效判断。" })
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "决策服务测试失败。", error: true })
    } finally { setBusy(false) }
  }

  const status = feedback ?? (loadError ? { text: loadError, error: true } : null)
  return <section className="model-provider-card" aria-label="决策模型">
    <header>
      <div className="model-provider-main">
        <h3 className="model-provider-name">决策模型</h3>
        <p className="model-note">启用 SAG2 原文检索，请选择决策模型并点击「保存配置」。模型还会辅助意图识别、人物查重和联网核实判断。</p>
      </div>
      <button type="button" role="switch" aria-label="启用决策模型" aria-checked={enabled} className="model-switch"
        disabled={busy} onClick={() => change({ enabled: !enabled })}><span /></button>
    </header>
    <fieldset className="model-form" disabled={busy}>
      <div className="model-fields">
        <div className="model-field full">
          <div className="jev-providers" role="radiogroup" aria-label="服务提供方">
            {providers.map(({ id, name, hint }) => (
              <label key={id}>
                <input type="radio" name="jev-provider" aria-label={name} checked={selected === id}
                  onChange={() => change({ selected: id, enabled: true })} />
                <span>{name}<small>{hint}</small></span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            {custom
              ? <small>填写兼容 JEV 协议的完整接口地址和模型 ID。修改地址后请重新填写密钥。</small>
              : <small className="select-text break-all">{draft.endpoint}</small>}
            <ResourceLink href={provider.url}>{provider.link}</ResourceLink>
          </div>
        </div>
        {custom && <>
          <label className="model-field full">
            <span>服务地址</span>
            <input aria-label="服务地址" placeholder="例如 http://127.0.0.1:8080/v1/systemone" value={draft.endpoint} onChange={e => update({ endpoint: e.target.value })} spellCheck={false} />
          </label>
          <label className="model-field">
            <span>模型 ID</span>
            <input aria-label="模型 ID" placeholder="例如 openjev-latest" value={draft.model} onChange={e => update({ model: e.target.value })} spellCheck={false} />
          </label>
        </>}
        <div className={custom ? "model-field" : "model-field full"}>
          <label htmlFor="jev-api-key">{custom ? "访问密钥（可选）" : selected === "google" ? "Google API 密钥（必填）" : "TypeSafe API 密钥（必填）"}</label>
          <ModelSecretInput key={selected} id="jev-api-key" value={draft.apiKey ?? ""} onChange={apiKey => update({ apiKey })} />
        </div>
      </div>
      <p className="model-note">三项配置分别保存在本机，只有选中项会生效。关闭开关并保存即可停用，已填配置会保留。</p>
    </fieldset>
    <footer className="model-save-footer">
      <p role="status" className={status?.error ? "model-feedback error" : "model-feedback"}>
        {status?.text ?? (changed ? (enabled ? "有未保存的修改。" : "保存后将停用决策模型。") : (saved ? `当前使用${provider.name}` : "未启用，使用基础检索与大语言模型判断。"))}
      </p>
      <div className="model-actions">
        <button type="button" className="model-button" onClick={() => void test()} disabled={busy || !draft.endpoint.trim() || !draft.model.trim()}>测试连接</button>
        <button type="button" className="model-button primary" onClick={() => void save()} disabled={busy || !changed}>保存配置</button>
      </div>
    </footer>
  </section>
}
