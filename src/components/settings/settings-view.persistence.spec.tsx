// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { loadProxyConfig, loadUiFontSizeScale } from "@/lib/project-store"
import { useWikiStore } from "@/stores/wiki-store"
import { SettingsView } from "./settings-view"

const storage = vi.hoisted(() => ({ values: new Map<string, unknown>(), save: vi.fn(), invoke: vi.fn() }))
vi.mock("@/lib/web-store", () => ({
  getStore: async () => ({
    get: async (key: string) => storage.values.get(key),
    set: async (key: string, value: unknown) => { storage.values.set(key, value) },
    delete: async (key: string) => storage.values.delete(key),
    save: storage.save,
  }),
}))
vi.mock("@/lib/platform", async (original) => ({ ...await original<typeof import("@/lib/platform")>(), isTauri: () => true }))
vi.mock("@tauri-apps/api/core", async (original) => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: storage.invoke }))
vi.mock("./sections/llm-provider-section", () => ({ LlmProviderSection: () => <div>模型设置</div> }))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  storage.values.clear()
  storage.save.mockReset().mockResolvedValue(undefined)
  storage.invoke.mockReset().mockResolvedValue(undefined)
  useWikiStore.setState(useWikiStore.getInitialState())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function click(selector: string) {
  const target = host.querySelector<HTMLButtonElement>(selector)!
  expect(target).not.toBeNull()
  await act(async () => target.click())
}

it("保存网络代理时去除空格，原生即时更新失败仍保留落盘配置", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
  const nativeError = new Error("模拟原生更新失败")
  storage.invoke.mockRejectedValueOnce(nativeError)
  await act(async () => root.render(<SettingsView />))
  expect(host.querySelector('[data-ui="settings-footer"]')).toBeNull()
  await click('[data-ui-settings-category-button="network"]')
  const url = host.querySelector<HTMLInputElement>("#proxy-url")!
  const editUrl = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(url, value)
    url.dispatchEvent(new Event("input", { bubbles: true }))
  })
  expect(url.disabled).toBe(true)
  await click('[role="switch"][aria-label="启用网络代理"]')
  expect(url.disabled).toBe(false)
  await editUrl("socks5://proxy.example.test:9876")
  expect(url.classList.contains("border-destructive")).toBe(true)
  await editUrl(" https://proxy.example.test:9876 ")
  expect(url.classList.contains("border-destructive")).toBe(false)
  const bypass = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
  if (bypass.checked) await act(async () => bypass.click())

  expect(useWikiStore.getState().proxyConfig.enabled).toBe(false)
  await click('[data-ui="settings-footer"] button')
  const expected = { enabled: true, url: "https://proxy.example.test:9876", bypassLocal: false }
  expect(useWikiStore.getState().proxyConfig).toEqual(expected)
  expect(await loadProxyConfig()).toEqual(expected)
  expect(storage.save).toHaveBeenCalled()
  expect(storage.invoke).toHaveBeenCalledWith("set_proxy_env", { config: expected })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("live network update failed"), nativeError)
  expect(host.querySelector('[data-ui="settings-footer"]')?.textContent).toContain("已保存")
})

it("移动端分类保留未保存的界面字号，点保存后再次打开可读回", async () => {
  await act(async () => root.render(<SettingsView />))
  const category = host.querySelector<HTMLSelectElement>('select[aria-label="设置分类"]')!
  const choose = (control: HTMLSelectElement, value: string) => act(async () => {
    control.value = value
    control.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await choose(category, "interface")
  expect(host.querySelector('[data-ui="interface-settings"]')).not.toBeNull()
  const size = () => host.querySelector<HTMLSelectElement>('select[aria-label="字号预设"]')!
  await choose(size(), "1.25")
  expect(host.textContent).toContain("当前 125%")
  expect(await loadUiFontSizeScale()).toBeNull()
  await choose(category, "network")
  await choose(category, "interface")
  expect(size().value).toBe("1.25")

  await click('[data-ui="settings-footer"] button')
  expect(useWikiStore.getState().uiFontSizeScale).toBe(1.25)
  expect(await loadUiFontSizeScale()).toBe(1.25)
})
