// @vitest-environment jsdom
import { invoke } from "@tauri-apps/api/core"
import { expect, it, vi } from "vitest"
import { HELP_LINKS } from "@/config/help-links"
import { useWikiStore } from "@/stores/wiki-store"
import { JevModelSettings } from "./jev-model"
import { changeInput, click, mountModel } from "./model-test-utils"

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))

it("推荐两种模型并打开各自的官方文档，服务地址和模型 ID 留给用户填写", async () => {
  useWikiStore.setState({ jevConfig: null })
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  const panel = await mountModel(<JevModelSettings />)
  try {
    const recommendations = panel.host.querySelector('[aria-label="推荐模型"]')!
    const examples = [...recommendations.querySelectorAll("dl > div")].map(row =>
      [...row.querySelectorAll("code")].map(code => code.textContent),
    )
    expect(examples).toEqual([
      ["jev-latest", "https://api.typesafe.ai/v1/systemone"],
      ["openjev-latest", "http://127.0.0.1:8080/v1/systemone"],
    ])
    const links = [...recommendations.querySelectorAll("a")]
    expect(links.map(link => link.href)).toEqual([HELP_LINKS.typeSafeJev, HELP_LINKS.openJev])
    for (const link of links) {
      link.click()
      expect(open).toHaveBeenLastCalledWith(link.href, "_blank", "noopener,noreferrer")
    }
    for (const label of ["服务地址", "模型 ID"]) {
      expect(panel.host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.value).toBe("")
    }
  } finally {
    open.mockRestore()
    await panel.unmount()
  }
})

it("测试连接后仍需保存才能启用 SAG2，重新打开可读回配置并清空停用", async () => {
  useWikiStore.setState({ jevConfig: null })
  const expected = { endpoint: "https://example.test/api/v1/decisions", model: "provider/identity-v2", apiKey: "fixture-key" }
  const panel = await mountModel(<JevModelSettings />)
  try {
    expect(panel.host.querySelector('section[aria-label="决策模型"] h3')?.textContent).toBe("决策模型")
    expect(panel.host.querySelector("header p")?.textContent).toMatch(/SAG2 原文检索.*决策模型.*保存配置/)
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
