// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type * as Sentry from "@sentry/react"
import "@/i18n"
import i18n from "@/i18n"
import { createDeferred } from "@/test-helpers/deferred"
import { FeedbackSection } from "./feedback-section"

type Feedback = NonNullable<ReturnType<typeof Sentry.getFeedback>>
type FormOptions = Parameters<Feedback["createForm"]>[0]

const sentry = vi.hoisted(() => ({ getFeedback: vi.fn() }))
vi.mock("@sentry/react", () => sentry)

let host: HTMLDivElement
let root: Root | undefined

function createFormFixture(withShadow = true) {
  const widget = document.createElement("div")
  widget.id = "sentry-feedback"
  if (withShadow) widget.attachShadow({ mode: "open" })
  const form = {
    appendToDom: vi.fn(() => document.body.append(widget)),
    open: vi.fn(() => { document.body.style.overflow = "hidden" }),
    close: vi.fn(),
    removeFromDom: vi.fn(() => widget.remove()),
  }
  return { form, widget }
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  sentry.getFeedback.mockReset()
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root?.unmount())
  host.remove()
  document.getElementById("sentry-feedback")?.remove()
  document.documentElement.classList.remove("dark")
  document.documentElement.removeAttribute("style")
  document.body.style.overflow = ""
  vi.unstubAllGlobals()
})

describe("反馈设置表单", () => {
  it("嵌入官方表单、同步应用主题，并在关闭或提交后恢复页面滚动", async () => {
    const { form, widget } = createFormFixture()
    const createForm = vi.fn(async (_options: FormOptions) => form)
    const setTheme = vi.fn()
    sentry.getFeedback.mockReturnValue({ createForm, setTheme })
    document.documentElement.style.setProperty("--background", "#edf1ef")
    document.documentElement.style.setProperty("--foreground", "#020202")
    document.documentElement.style.setProperty("--border", "#909090")
    await act(async () => root?.render(<FeedbackSection />))

    expect(host.contains(widget)).toBe(true)
    expect(widget.style.getPropertyValue("--dialog-background")).toBe("#edf1ef")
    expect(widget.style.getPropertyValue("--input-border")).toBe("1px solid #909090")
    expect(widget.style.getPropertyValue("--dialog-border-radius")).toBe("0.5rem")
    expect(widget.shadowRoot?.querySelector("style[data-qmai-embed]")?.textContent).toContain(".form__input--textarea")
    expect(setTheme).toHaveBeenLastCalledWith("light")
    expect(document.body.style.overflow).toBe("")
    const options = createForm.mock.calls[0][0]!
    expect(options.formTitle).toBe(i18n.t("settings.sections.feedback.formTitle"))
    expect(options.tags).toEqual({ source: "settings" })

    await act(async () => {
      document.documentElement.style.setProperty("--card", "#353535")
      document.documentElement.classList.add("dark")
    })
    expect(setTheme).toHaveBeenLastCalledWith("dark")
    expect(widget.style.getPropertyValue("--dialog-background")).toBe("#353535")
    options.onFormClose?.()
    options.onFormSubmitted?.()
    expect(form.open).toHaveBeenCalledTimes(3)
    expect(document.body.style.overflow).toBe("")
    expect(widget.shadowRoot?.querySelectorAll("style[data-qmai-embed]")).toHaveLength(1)
    await act(async () => root?.unmount())
    root = undefined
    expect(form.close).toHaveBeenCalledOnce()
    expect(widget.isConnected).toBe(false)
  })

  it("反馈服务未启用时显示不可用提示", async () => {
    await act(async () => root?.render(<FeedbackSection />))
    expect(host.textContent).toContain(i18n.t("settings.sections.feedback.unavailable"))
    expect(document.getElementById("sentry-feedback")).toBeNull()
  })

  it("离开设置后丢弃延迟返回的表单", async () => {
    const { form, widget } = createFormFixture(false)
    const deferred = createDeferred<typeof form>()
    sentry.getFeedback.mockReturnValue({ createForm: vi.fn(() => deferred.promise) })
    await act(async () => root?.render(<FeedbackSection />))
    await act(async () => root?.unmount())
    root = undefined
    await act(async () => deferred.resolve(form))
    expect(form.removeFromDom).toHaveBeenCalledOnce()
    expect(form.open).not.toHaveBeenCalled()
    expect(widget.isConnected).toBe(false)
  })
})
