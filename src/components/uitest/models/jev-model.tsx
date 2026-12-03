import { useEffect, useState } from "react"
import { ResourceLink } from "@/components/settings/resource-link"
import { HELP_LINKS } from "@/config/help-links"
import { useWikiStore, type JevConfig } from "@/stores/wiki-store"
import { saveJevConfig, testJevConfig } from "@/lib/jev-config"
import { ModelSecretInput } from "./model-secret-input"
import { useModelDraftGuard } from "./model-draft-guard"
import "./model-settings.css"

const blank: JevConfig = { endpoint: "", model: "" }

export function JevModelSettings() {
  const saved = useWikiStore(state => state.jevConfig)
  const loadError = useWikiStore(state => state.jevConfigLoadError)
  const [draft, setDraft] = useState<JevConfig>(saved ?? blank)
  const [changed, setChanged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null)
  useEffect(() => { if (!changed) setDraft(saved ?? blank) }, [saved, changed])

  const update = (patch: Partial<JevConfig>) => {
    setDraft(current => ({ ...current, ...patch }))
    setChanged(true)
    setFeedback(null)
  }
  const save = async () => {
    setBusy(true)
    try {
      const empty = !draft.endpoint.trim() && !draft.model.trim() && !draft.apiKey?.trim()
      await saveJevConfig(empty ? null : draft)
      setChanged(false)
      setFeedback({
        text: empty
          ? "SAG2 原文检索已停用，已恢复基础检索和大语言模型判断。"
          : "决策模型配置已保存，书内原文检索将使用 SAG2。",
      })
      return true
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : "决策模型配置保存失败。", error: true })
      return false
    } finally { setBusy(false) }
  }
  useModelDraftGuard("jev", "决策模型", changed, busy, save, () => setChanged(false))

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
        <p className="model-note"><strong className="text-foreground">启用 SAG2 原文检索需先配置决策模型并点击「保存配置」。</strong>支持跨章追溯原句与出处，并辅助意图识别、人物查重及联网核实判断。</p>
        <p className="model-note">未配置不影响写作，默认使用基础检索与大语言模型；清空所有字段并保存即可停用。</p>
      </div>
    </header>
    <section className="px-5 pb-5" aria-label="推荐模型">
      <h4 className="text-sm font-medium">推荐模型</h4>
      <p className="model-note">支持兼容 JEV 协议的服务，按服务商文档填写接口地址与完整模型 ID。</p>
      <dl className="mt-3 grid gap-4 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="text-sm font-medium">TypeSafe Jev · 商业托管</dt>
          <dd className="model-note">免部署即用，模型 ID：<code className="select-text">jev-latest</code></dd>
          <dd className="model-note">官方接口：<code className="select-text break-all">https://api.typesafe.ai/v1/systemone</code></dd>
          <dd className="mt-2"><ResourceLink href={HELP_LINKS.typeSafeJev}>TypeSafe 官方文档</ResourceLink></dd>
        </div>
        <div className="min-w-0">
          <dt className="text-sm font-medium">OpenJev · 开源自部署</dt>
          <dd className="model-note">本地运行，模型 ID：<code className="select-text">openjev-latest</code></dd>
          <dd className="model-note">接口示例：<code className="select-text break-all">http://127.0.0.1:8080/v1/systemone</code></dd>
          <dd className="mt-2"><ResourceLink href={HELP_LINKS.openJev}>OpenJev 部署文档</ResourceLink></dd>
        </div>
      </dl>
    </section>
    <fieldset className="model-form" disabled={busy}>
      <div className="model-fields">
        <label className="model-field full">
          <span>服务地址</span>
          <input aria-label="服务地址" placeholder="填写服务商或自部署的完整接口地址" value={draft.endpoint} onChange={e => update({ endpoint: e.target.value })} spellCheck={false} />
        </label>
        <label className="model-field">
          <span>模型 ID</span>
          <input aria-label="模型 ID" value={draft.model} onChange={e => update({ model: e.target.value })} spellCheck={false} />
        </label>
        <div className="model-field">
          <label htmlFor="jev-api-key">访问密钥（可选）</label>
          <ModelSecretInput id="jev-api-key" value={draft.apiKey ?? ""} onChange={apiKey => update({ apiKey })} />
        </div>
      </div>
    </fieldset>
    <footer className="model-save-footer">
      <p role="status" className={status?.error ? "model-feedback error" : "model-feedback"}>
        {status?.text ?? (changed ? "有未保存的修改。" : "")}
      </p>
      <div className="model-actions">
        <button type="button" className="model-button" onClick={() => void test()} disabled={busy || !draft.endpoint.trim() || !draft.model.trim()}>测试连接</button>
        <button type="button" className="model-button primary" onClick={() => void save()} disabled={busy || !changed}>保存配置</button>
      </div>
    </footer>
  </section>
}
