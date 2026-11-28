// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import i18n from "@/i18n"
import { detectLocalCliConfig } from "@/lib/local-cli-config"
import { loadSearchApiConfig } from "@/lib/project-store"
import { useWikiStore } from "@/stores/wiki-store"
import { WebSearchSection } from "./web-search-section"

const storage = vi.hoisted(() => new Map<string, unknown>())
vi.mock("@/lib/web-store", () => ({
  getStore: async () => ({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => { storage.set(key, value) },
  }),
}))
vi.mock("@/lib/local-cli-config", () => ({ detectLocalCliConfig: vi.fn() }))

let host: HTMLDivElement
let root: Root

const label = (key: string) => i18n.t(`settings.sections.webSearch.${key}`)

function providerCard(name: string) {
  const provider = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim().startsWith(name))
  if (!provider?.parentElement?.parentElement) throw new Error(`缺少搜索服务：${name}`)
  return { provider, card: provider.parentElement.parentElement }
}

async function clickText(card: HTMLElement, text: string) {
  const target = [...card.querySelectorAll("button")].find((item) => item.textContent?.trim() === text)
  if (!target) throw new Error(`缺少搜索设置操作：${text}`)
  await act(async () => target.click())
}

async function edit(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  vi.mocked(detectLocalCliConfig).mockReset()
  storage.clear()
  useWikiStore.setState(useWikiStore.getInitialState())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<WebSearchSection />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("联网搜索服务设置", () => {
  it("保存自建 SearXNG 分类，并可切换到独立配置的 SerpApi", async () => {
    const searx = providerCard("SearXNG")
    await act(async () => searx.provider.click())
    await edit(searx.card.querySelector('input[placeholder="https://search.example.com"]')!, "https://fixture.example.test")
    await clickText(searx.card, "General")
    await clickText(searx.card, "News")
    await clickText(searx.card, "General")
    await act(async () => searx.card.querySelector<HTMLButtonElement>(`button[aria-label="${label("activate")}"]`)?.click())
    expect(await loadSearchApiConfig()).toMatchObject({
      provider: "searxng", searXngUrl: "https://fixture.example.test", searXngCategories: ["news"],
    })
    expect(searx.card.textContent).toContain(label("activeBadge"))
    expect(searx.card.textContent).toContain(label("savedBadge"))
    await act(async () => vi.advanceTimersByTime(1500))
    expect(searx.card.textContent).not.toContain(label("savedBadge"))

    const serp = providerCard("SerpApi")
    await act(async () => serp.provider.click())
    await edit(serp.card.querySelector('input[type="password"]')!, "fixture-key")
    const custom = serp.card.querySelector<HTMLInputElement>(`input[placeholder="${label("customSerpApiPlaceholder")}"]`)!
    await edit(custom, "google_finance")
    expect(serp.card.textContent).toContain(label("customSerpApiHint"))
    await act(async () => serp.card.querySelector<HTMLButtonElement>(`button[aria-label="${label("activate")}"]`)?.click())
    expect(await loadSearchApiConfig()).toMatchObject({
      provider: "serpapi", apiKey: "fixture-key", serpApiEngine: "google_finance",
      providerConfigs: { searxng: { searXngCategories: ["news"] } },
    })
    await act(async () => serp.card.querySelector<HTMLButtonElement>(`button[aria-label="${label("deactivate")}"]`)?.click())
    expect(await loadSearchApiConfig()).toMatchObject({ provider: "none", apiKey: "", providerConfigs: { serpapi: { apiKey: "fixture-key" } } })
  })

  it("本地模型拉取失败可重试，选择模型和超时都会落到反重力搜索配置", async () => {
    const agy = providerCard("反重力 CLI")
    await act(async () => agy.provider.click())
    vi.mocked(detectLocalCliConfig).mockResolvedValueOnce({ installed: true, version: null, path: null, error: "登录尚未完成" })
    await clickText(agy.card, "拉取模型")
    expect(agy.card.textContent).toContain("登录尚未完成")

    vi.mocked(detectLocalCliConfig).mockResolvedValueOnce({
      installed: true, version: "1.5.0", path: "/fixture/agy", error: null, models: ["fixture-model", "fixture-model"],
    })
    await clickText(agy.card, "拉取模型")
    const select = agy.card.querySelector("select")!
    expect([...select.options].filter((option) => option.value === "fixture-model")).toHaveLength(1)
    expect(agy.card.textContent).not.toContain("登录尚未完成")
    await act(async () => {
      select.value = "fixture-model"
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
    const timeout = agy.card.querySelector<HTMLInputElement>("#antigravity-timeout")!
    await edit(timeout, "10")
    await act(async () => timeout.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
    expect(timeout.value).toBe("30")
    expect(await loadSearchApiConfig()).toMatchObject({ providerConfigs: { antigravity: { antigravityModel: "fixture-model", antigravityTimeoutSecs: 30 } } })
  })
})
