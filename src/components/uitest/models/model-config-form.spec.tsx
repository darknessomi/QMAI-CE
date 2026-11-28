// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"
import { useModelConfigForm } from "./model-config-form"

it("开关单独保存时保留未提交字段，检测外部更新并隐藏保存错误中的密钥", async () => {
  type Config = { enabled: boolean; endpoint: string; token: string }
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  let form: ReturnType<typeof useModelConfigForm<Config>>
  const initial = { enabled: false, endpoint: "https://saved.example.test", token: "fixture-value" }
  const remote = { ...initial, enabled: true, endpoint: "https://remote.example.test" }
  const local = "https://draft.example.test"
  const write = vi.fn<(config: Config) => Promise<void>>().mockResolvedValue(undefined)
  const pending = createDeferred()
  function Form({ saved }: { saved: Config }) {
    form = useModelConfigForm("test-model", saved, value => [value.token])
    return <p role="status">{form.status?.text}</p>
  }
  const render = async (saved: Config) => act(async () => root.render(<Form saved={saved} />))
  const status = () => host.querySelector('[role="status"]')?.textContent

  try {
    await render(initial)
    await act(async () => form.update({ endpoint: local }))
    expect(form!.dirty).toBe(true)
    await act(async () => expect(await form.save("请输入有效地址", write)).toBe(false))
    expect(status()).toBe("请输入有效地址")
    expect(write).not.toHaveBeenCalled()

    write.mockReturnValueOnce(pending.promise)
    let toggled: Promise<boolean> | undefined
    await act(async () => { toggled = form.save(null, write, { enabled: true }) })
    expect(form!.saving).toBe(true)
    await act(async () => expect(await form.save(null, write)).toBe(false))
    expect(write).toHaveBeenCalledExactlyOnceWith({ ...initial, enabled: true })
    await act(async () => {
      pending.resolve()
      await expect(toggled).resolves.toBe(true)
    })
    expect(form!.draft).toEqual({ ...initial, enabled: true, endpoint: local })
    expect(form!.dirty).toBe(true)
    expect(status()).toContain("其他未保存输入未提交")

    await render(remote)
    await act(async () => expect(await form.save(null, write)).toBe(false))
    expect(status()).toContain("此配置已在其他位置修改")
    expect(form!.draft.endpoint).toBe(local)
    await act(async () => form.reset())
    expect(form!.draft).toEqual(remote)
    expect(form!.dirty).toBe(false)

    await act(async () => form.update({ endpoint: local, token: "test-only token" }))
    write.mockRejectedValueOnce(new Error("测试失败，token=test-only%20token"))
    await act(async () => expect(await form.save(null, write)).toBe(false))
    expect(status()).toContain("[已隐藏]")
    expect(status()).not.toContain("test-only")
    expect(form!.draft.endpoint).toBe(local)
    expect(form!.dirty).toBe(true)
    await act(async () => expect(await form.save(null, write)).toBe(true))
    expect(form!.dirty).toBe(false)
    expect(status()).toContain("配置已保存")
  } finally {
    pending.resolve()
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
