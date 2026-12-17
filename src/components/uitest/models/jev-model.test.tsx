// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core"
import { act } from "react"
import { beforeEach, expect, it, vi } from "vitest"
import { HELP_LINKS } from "@/config/help-links"
import { useWikiStore } from "@/stores/wiki-store"
import { getJevConfig, loadJevConfig } from "@/lib/jev-config"
import { JevModelSettings } from "./jev-model"
import { changeInput, click, mountModel } from "./model-test-utils"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

const google = "Google Gemini Decision 2"
const typeSafe = "TypeSafe Jev"
const proxy = { endpoint: "https://router.shengsuanyun.com/api/v1/decisions", model: "typesafe/jev-latest", apiKey: "proxy-fixture" }
const select = async (host: HTMLElement, name: string) => {
  await act(async () => host.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${name}"]`)!.click())
}
const secret = (host: HTMLElement) => host.querySelector<HTMLInputElement>('[aria-label="API 密钥"]')!

beforeEach(() => {
  vi.resetAllMocks()
  useWikiStore.setState({ jevConfig: null, jevInactiveConfigs: [], jevConfigLoadError: null })
})

it("两项原厂预设只需密钥，自定义支持手填，分别显示对应文档", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  const panel = await mountModel(<JevModelSettings />)
  try {
    const { host } = panel
    expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(3)
    for (const [name, url] of [[google, HELP_LINKS.geminiDecision], [typeSafe, HELP_LINKS.typeSafeJev], ["自定义", HELP_LINKS.openJev]]) {
      await select(host, name)
      expect(host.querySelector('[aria-label="服务地址"]') !== null).toBe(name === "自定义")
      expect(host.querySelector('[aria-label="模型 ID"]') !== null).toBe(name === "自定义")
      host.querySelector("a")!.click()
      expect(open).toHaveBeenLastCalledWith(url, "_blank", "noopener,noreferrer")
    }
  } finally {
    open.mockRestore()
    await panel.unmount()
  }
})

it("原有中转配置归入自定义，切换服务隔离密钥，测试不影响当前模型，保存重启后可切回", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(JSON.stringify(proxy))
  await loadJevConfig()
  const panel = await mountModel(<JevModelSettings />)
  const { host } = panel
  try {
    expect(host.querySelector<HTMLInputElement>('input:checked')?.ariaLabel).toBe("自定义")
    expect(secret(host).value).toBe(proxy.apiKey)
    await click(host, "显示密钥")
    await select(host, google)
    expect(secret(host).type).toBe("password")
    expect(secret(host).value).toBe("")
    await click(host, "测试连接")
    expect(host.textContent).toContain("请填写 Google API 密钥")
    await changeInput(host, "API 密钥", "google-fixture")
    await click(host, "测试连接")
    expect(invoke).toHaveBeenLastCalledWith("sag_test_jev", { config: {
      endpoint: "https://generativelanguage.googleapis.com/v1beta/decisions",
      model: "gemini-decision-2", apiKey: "google-fixture",
    } })
    await select(host, typeSafe)
    expect(secret(host).value).toBe("")
    await click(host, "保存配置")
    expect(host.textContent).toContain("请填写 TypeSafe API 密钥")
    await changeInput(host, "API 密钥", "typesafe-fixture")
    await click(host, "测试连接")
    const official = { endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", apiKey: "typesafe-fixture" }
    expect(invoke).toHaveBeenLastCalledWith("sag_test_jev", { config: official })
    expect(getJevConfig()).toEqual(proxy)
    await click(host, "保存配置")
    expect(getJevConfig()).toEqual(official)
    const stored = vi.mocked(invoke).mock.calls.at(-1)![1] as { contents: string }
    vi.mocked(invoke).mockResolvedValueOnce(stored.contents)
    await act(async () => {
      useWikiStore.setState({ jevConfig: null, jevInactiveConfigs: [] })
      await loadJevConfig()
    })
    expect(getJevConfig()).toEqual(official)
    expect(secret(host).value).toBe("typesafe-fixture")
    await select(host, google)
    expect(secret(host).value).toBe("google-fixture")
    await select(host, "自定义")
    expect(secret(host).value).toBe(proxy.apiKey)
    await click(host, "保存配置")
    expect(getJevConfig()).toEqual(proxy)
    await click(host, "启用决策模型")
    await click(host, "保存配置")
    expect(getJevConfig()).toBeNull()
    expect(useWikiStore.getState().jevInactiveConfigs).toHaveLength(3)
    await select(host, typeSafe)
    expect(secret(host).value).toBe("typesafe-fixture")
    await click(host, "保存配置")
    expect(getJevConfig()).toEqual(official)
  } finally {
    await panel.unmount()
  }
})

it("修改自定义地址时清除原密钥，切回原厂预设仍使用该预设的密钥", async () => {
  const previous = { endpoint: "https://api.typesafe.ai/v1/systemone", model: "jev-latest", apiKey: "original-fixture" }
  useWikiStore.setState({ jevConfig: proxy, jevInactiveConfigs: [previous] })
  const { host, unmount } = await mountModel(<JevModelSettings />)
  try {
    await changeInput(host, "服务地址", "https://other.example.test/v1")
    expect(secret(host).value).toBe("")
    await click(host, "测试连接")
    expect(invoke).toHaveBeenLastCalledWith("sag_test_jev", { config: { endpoint: "https://other.example.test/v1", model: proxy.model } })
    await select(host, typeSafe)
    expect(secret(host).value).toBe(previous.apiKey)
    expect(getJevConfig()).toEqual(proxy)
  } finally { await unmount() }
})

it("测试连接后仍需保存才能启用 SAG2，重新打开可读回配置并清空停用", async () => {
  useWikiStore.setState({ jevConfig: null })
  const expected = { endpoint: "https://example.test/api/v1/decisions", model: "provider/identity-v2", apiKey: "fixture-key" }
  const panel = await mountModel(<JevModelSettings />)
  try {
    expect(panel.host.querySelector('section[aria-label="决策模型"] h3')?.textContent).toBe("决策模型")
    expect(panel.host.querySelector("header p")?.textContent).toMatch(/SAG2 原文检索.*决策模型.*保存配置/)
    await select(panel.host, "自定义")
    await changeInput(panel.host, "服务地址", expected.endpoint)
    await changeInput(panel.host, "模型 ID", expected.model)
    await changeInput(panel.host, "API 密钥", expected.apiKey)
    vi.mocked(invoke).mockRejectedValueOnce("Jev 服务返回 HTTP 403")
    await click(panel.host, "测试连接")
    expect(panel.host.textContent).toContain("鉴权失败")
    expect(panel.host.textContent).not.toContain(expected.apiKey)
    await click(panel.host, "测试连接")
    expect(invoke).toHaveBeenCalledWith("sag_test_jev", { config: expected })
    expect(useWikiStore.getState().jevConfig).toBeNull()
    await click(panel.host, "保存配置")
    expect(useWikiStore.getState().jevConfig).toEqual(expected)
    expect(panel.host.querySelector('[role="status"]')?.textContent).toContain("将使用 SAG2")
  } finally {
    await panel.unmount()
  }
  const reopened = await mountModel(<JevModelSettings />)
  try {
    expect(reopened.host.querySelector<HTMLInputElement>('[aria-label="服务地址"]')?.value).toBe(expected.endpoint)
    expect(reopened.host.querySelector<HTMLInputElement>('[aria-label="API 密钥"]')?.type).toBe("password")
    for (const label of ["服务地址", "模型 ID", "API 密钥"]) {
      await changeInput(reopened.host, label, "")
    }
    await click(reopened.host, "保存配置")
    expect(useWikiStore.getState().jevConfig).toBeNull()
    expect(reopened.host.querySelector('[role="status"]')?.textContent).toMatch(/SAG2 原文检索已停用.*基础检索/)
  } finally {
    await reopened.unmount()
  }
})
