// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"
import { ConfigForm } from "./ConfigForm"

const invoke = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}))

const schema = {
  type: "object",
  required: ["name", "apiKey"],
  properties: {
    name: { type: "string", title: "显示名称", default: "默认名称" },
    quantity: { type: "integer", title: "结果数量", minimum: 1, maximum: 8, default: 3 },
    apiKey: { type: "string", title: "访问密钥", format: "password" },
  },
}

let root: Root
let host: HTMLDivElement
const plugin = "fixture-plugin"
const onSaved = vi.fn()

function render(configSchema: unknown = schema, pluginId = plugin) {
  return act(async () => root.render(<ConfigForm pluginId={pluginId} pluginName="配置测试" configSchema={configSchema} onSaved={onSaved} />))
}

function input(field: string) {
  const node = host.querySelector<HTMLInputElement>(`#schema-field-${field}`)
  if (!node) throw new Error(`缺少插件配置输入框：${field}`)
  return node
}

async function edit(field: string, value: string) {
  await act(async () => {
    const element = input(field)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

async function save() {
  await act(async () => host.querySelector("button")!.click())
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  onSaved.mockReset()
  invoke.mockReset()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe("插件配置表单的读取和保存", () => {
  it("编辑普通字段时保留已有密钥，输入框不回显原值", async () => {
    const loading = createDeferred<{ name: string; apiKey: string }>()
    invoke.mockImplementation(async (command: string) => {
      if (command === "plugins_config_get") return loading.promise
      if (command === "plugins_config_secret_has") return true
    })
    await render()
    expect(host.querySelector('[role="status"]')?.textContent).toContain("正在读取配置")
    await act(async () => loading.resolve({ name: "保存过的名称", apiKey: "fixture-should-not-appear" }))
    expect(input("name").value).toBe("保存过的名称")
    expect(input("apiKey").value).toBe("")
    expect(host.textContent).toContain("访问密钥（已设置）")
    await edit("quantity", "6")
    await save()
    expect(invoke).toHaveBeenCalledWith("plugins_config_set", { pluginId: plugin, value: { name: "保存过的名称", quantity: 6 } })
    expect(invoke).not.toHaveBeenCalledWith("plugins_config_secret_set", expect.anything())
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it("先验证普通字段和密钥，再分别提交并清空成功写入的密钥", async () => {
    invoke.mockImplementation(async (command: string) => command === "plugins_config_secret_has" ? false : {})
    await render()
    await edit("name", "")
    await save()
    expect(host.textContent).toContain("请填写显示名称")
    await edit("name", "试用配置")
    await save()
    expect(host.textContent).toContain("请填写访问密钥")
    expect(invoke).not.toHaveBeenCalledWith("plugins_config_set", expect.anything())

    await edit("apiKey", "fixture-input")
    await save()
    expect(invoke.mock.calls.slice(-2)).toEqual([
      ["plugins_config_set", { pluginId: plugin, value: { name: "试用配置", quantity: 3 } }],
      ["plugins_config_secret_set", { pluginId: plugin, field: "apiKey", value: "fixture-input" }],
    ])
    expect(input("apiKey").value).toBe("")
    expect(host.textContent).toContain("访问密钥（已设置）")
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it("展示宿主错误，保留输入以便重试，等待保存期间禁用操作", async () => {
    const pending = createDeferred<void>()
    let failSecret = true
    invoke.mockImplementation(async (command: string) => {
      if (command === "plugins_config_get") return {}
      if (command === "plugins_config_secret_has") return false
      if (command === "plugins_config_set") return pending.promise
      if (command === "plugins_config_secret_set" && failSecret) throw new Error("插件密钥存储暂不可用")
    })
    await render()
    await edit("apiKey", "fixture-input")
    await save()
    expect(host.querySelector("button")?.disabled).toBe(true)
    expect(host.querySelector("button")?.textContent).toContain("保存中")
    await act(async () => pending.resolve(undefined))
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("插件密钥存储暂不可用")
    expect(input("apiKey").value).toBe("fixture-input")
    expect(onSaved).not.toHaveBeenCalled()
    failSecret = false
    await save()
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(onSaved).toHaveBeenCalledOnce()
  })

  it("切换插件时忽略旧插件延迟返回的配置", async () => {
    const stale = createDeferred<Record<string, unknown>>()
    invoke.mockImplementation(async (command: string, options?: { pluginId: string }) => {
      if (command === "plugins_config_get") return options?.pluginId === plugin ? stale.promise : { name: "新插件" }
      if (command === "plugins_config_secret_has") return options?.pluginId !== plugin
    })
    await render()
    await render(schema, "second-plugin")
    expect(input("name").value).toBe("新插件")
    await act(async () => stale.resolve({ name: "旧插件延迟返回" }))
    expect(input("name").value).toBe("新插件")
  })
})
