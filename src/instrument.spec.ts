// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import type { init } from "@sentry/react"

const sentry = vi.hoisted(() => ({
  init: vi.fn<typeof init>(),
  browserTracingIntegration: vi.fn(),
  feedbackIntegration: vi.fn(),
  captureException: vi.fn(),
}))

vi.mock("@sentry/react", () => sentry)

async function loadInstrumentation(production: boolean) {
  vi.stubEnv("MODE", production ? "production" : "development")
  vi.stubEnv("PROD", production)
  vi.stubEnv("VITE_SENTRY_DSN", "https://public-key@fixture.invalid/1")
  await import("./instrument")
  return sentry.init.mock.calls[0][0]!
}

afterEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe("桌面错误上报", () => {
  it("生产初始化启用抽样，发送前隐藏凭据并过滤失效的原生资源", async () => {
    const addListener = vi.spyOn(window, "addEventListener").mockImplementation(() => {})
    const options = await loadInstrumentation(true)
    expect(options).toMatchObject({
      environment: "production",
      tracesSampleRate: 0.2,
      tracePropagationTargets: [],
      dataCollection: { userInfo: false, genAI: { inputs: false, outputs: false } },
    })
    const beforeSend = options.beforeSend!
    const expected = "https://fixture.invalid/api?api_key=REDACTED&chapter=2"
    expect(beforeSend({
      type: undefined,
      request: { url: "https://fixture-user:fixture-password@fixture.invalid/api?api_key=fixture-token&chapter=2" },
    }, {})).toMatchObject({ request: { url: expected } })
    const invalidResource = "The resource id 42 is invalid"
    expect(beforeSend({ type: undefined, message: invalidResource }, {})).toBeNull()
    expect(beforeSend({ type: undefined }, { originalException: { value: invalidResource } })).toBeNull()
    expect(beforeSend({ type: undefined, exception: { values: [{ value: invalidResource }] } }, {})).toBeNull()

    const listener = addListener.mock.calls.find(([type]) => type === "unhandledrejection")![1] as EventListener
    const rejection = (reason: unknown) => Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason })
    const invalid = rejection(invalidResource)
    const realError = rejection(new Error("真实错误"))
    listener(invalid)
    listener(realError)
    expect(invalid.defaultPrevented).toBe(true)
    expect(realError.defaultPrevented).toBe(false)
  })

  it("面包屑压缩长文本并只保留可公开的 URL 参数", async () => {
    vi.spyOn(window, "addEventListener").mockImplementation(() => {})
    const options = await loadInstrumentation(false)
    expect(options.environment).toBe("development")
    expect(options.tracesSampleRate).toBe(1)
    const beforeBreadcrumb = options.beforeBreadcrumb!
    const breadcrumb = beforeBreadcrumb({
      message: "渡".repeat(350),
      data: {
        url: "https://fixture.invalid/api?Auth=fake&signature=fixture&country=CN",
        from: "/book?access_token=fixture&chapter=4#start",
        to: "/next?chapter=5",
      },
    })
    expect(breadcrumb?.message).toBe("渡".repeat(200) + "…")
    expect(breadcrumb?.data).toEqual({
      url: "https://fixture.invalid/api?Auth=REDACTED&signature=REDACTED&country=CN",
      from: "/book?access_token=REDACTED&chapter=4#start",
      to: "/next?chapter=5",
    })
    expect(beforeBreadcrumb({ data: { url: "https://[invalid/?token=fixture&page=1" } })?.data)
      .toEqual({ url: "https://[invalid/?token=REDACTED&page=1" })
    expect(beforeBreadcrumb({ message: "短消息" })).toEqual({ message: "短消息" })
  })

  it("测试模式跳过自动初始化，手工上报仍把异常交给 SDK", async () => {
    const { captureAppException } = await import("./instrument")
    expect(sentry.init).not.toHaveBeenCalled()
    const error = new Error("手工反馈测试")
    captureAppException(error)
    expect(sentry.captureException).toHaveBeenCalledExactlyOnceWith(error)
  })
})
