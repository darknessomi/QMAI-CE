import { beforeEach, describe, expect, it, vi } from "vitest"

const invokeMock = vi.hoisted(() => vi.fn())
const listenMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }))

import {
  CodexAppServerClient,
  type CodexAppServerEnvelope,
} from "./codex-app-server-client"

type EventHandler = (event: { payload: unknown }) => void

describe("CodexAppServerClient", () => {
  let handlers: Map<string, EventHandler>
  let writes: CodexAppServerEnvelope[]
  let generation: number
  let handshake: {
    initialize?: Pick<CodexAppServerEnvelope, "result" | "error">
    probe?: Pick<CodexAppServerEnvelope, "result" | "error">
    writeError?: unknown
  }

  const emitLine = (envelope: CodexAppServerEnvelope) => {
    handlers.get("codex-app-server:event")?.({
      payload: { generation, line: JSON.stringify(envelope) },
    })
  }

  beforeEach(() => {
    handlers = new Map()
    writes = []
    generation = 1
    handshake = {}
    listenMock.mockReset()
    listenMock.mockImplementation(async (name: string, handler: EventHandler) => {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    })
    invokeMock.mockReset()
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "codex_app_server_start") {
        return { generation, cwd: "/tmp/qmai-codex/workspace" }
      }
      if (command === "codex_app_server_stop") return undefined
      if (command === "codex_app_server_write") {
        const envelope = JSON.parse(String(args?.data)) as CodexAppServerEnvelope
        writes.push(envelope)
        if (envelope.method === "initialize") {
          queueMicrotask(() => emitLine({ id: envelope.id, ...handshake.initialize ?? { result: { userAgent: "codex-test" } } }))
        } else if (
          envelope.method === "thread/start" &&
          Array.isArray((envelope.params as Record<string, unknown> | undefined)?.dynamicTools)
        ) {
          queueMicrotask(() => emitLine({
            id: envelope.id,
            ...handshake.probe ?? { result: { thread: { id: "probe-thread" }, instructionSources: [] } },
          }))
        } else if (envelope.method === "test/write-error") {
          throw handshake.writeError
        }
        return undefined
      }
      throw new Error(`unexpected command: ${command}`)
    })
  })

  it("initializes once and correlates concurrent JSON-RPC responses by id", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()

    const alpha = client.call<string>("test/alpha")
    const beta = client.call<string>("test/beta")
    await Promise.resolve()
    const alphaRequest = writes.find((item) => item.method === "test/alpha")!
    const betaRequest = writes.find((item) => item.method === "test/beta")!
    emitLine({ id: betaRequest.id, result: "B" })
    emitLine({ id: alphaRequest.id, result: "A" })

    await expect(alpha).resolves.toBe("A")
    await expect(beta).resolves.toBe("B")
    expect(writes.filter((item) => item.method === "initialize")).toHaveLength(1)
    expect(writes.some((item) => item.method === "initialized")).toBe(true)
  })

  it("routes item/tool/call to the registered thread and writes DynamicToolCallResponse", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    const onDynamicToolCall = vi.fn(async () => ({
      contentItems: [{ type: "inputText" as const, text: "tool-result" }],
      success: true,
    }))
    client.registerThread("thread-1", { onDynamicToolCall })

    emitLine({
      id: 99,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: null,
        tool: "read_outline",
        arguments: { path: "QM/outlines/总纲.md" },
      },
    })
    await vi.waitFor(() => {
      expect(writes.some((item) => item.id === 99 && item.result)).toBe(true)
    })

    expect(onDynamicToolCall).toHaveBeenCalledWith(expect.objectContaining({
      tool: "read_outline",
      arguments: { path: "QM/outlines/总纲.md" },
    }))
    expect(writes.find((item) => item.id === 99)?.result).toEqual({
      contentItems: [{ type: "inputText", text: "tool-result" }],
      success: true,
    })
  })

  it("rejects all pending requests on process exit and starts a new generation only later", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    const pending = client.call("test/slow")
    await Promise.resolve()

    handlers.get("codex-app-server:exit")?.({ payload: { generation } })
    await expect(pending).rejects.toThrow("本轮请求不会自动重放")

    generation = 2
    await client.ensureStarted()
    expect(invokeMock.mock.calls.filter(([command]) => command === "codex_app_server_start")).toHaveLength(2)
    expect(writes.filter((item) => item.method === "initialize")).toHaveLength(2)
  })

  it("rejects forbidden native server requests instead of dispatching them", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    client.registerThread("thread-1", {})

    emitLine({
      id: 100,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1" },
    })
    await vi.waitFor(() => {
      expect(writes.some((item) => item.id === 100 && item.error)).toBe(true)
    })
    expect(writes.find((item) => item.id === 100)?.error?.message).toContain("禁止 Codex 原生能力")
  })

  it("times out an individual RPC without stopping or replaying the process", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    vi.useFakeTimers()
    try {
      const pending = client.call("test/timeout", undefined, 25)
      const assertion = expect(pending).rejects.toThrow("Codex app-server 调用超时：test/timeout")
      await vi.advanceTimersByTimeAsync(25)
      await assertion
      expect(invokeMock.mock.calls.filter(([command]) => command === "codex_app_server_start")).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    [{ initialize: { result: null } }, "initialize 返回无效"],
    [{ probe: { error: { message: "unknown field dynamicTools" } } }, "请升级 Codex CLI"],
    [{ probe: { result: { instructionSources: ["fixture-rules.md"] } } }, "fixture-rules.md"],
  ] as const)("握手失败会关闭该次进程，共享启动随后可重试", async (fault, expectedError) => {
    const client = new CodexAppServerClient()
    handshake = fault
    const first = client.ensureStarted()
    const second = client.ensureStarted()
    await Promise.all([
      expect(first).rejects.toThrow(expectedError),
      expect(second).rejects.toThrow(expectedError),
    ])
    expect(client.isolatedCwd).toBe("")
    expect(invokeMock.mock.calls.filter(([command]) => command === "codex_app_server_start")).toHaveLength(1)
    expect(invokeMock.mock.calls.filter(([command]) => command === "codex_app_server_stop")).toHaveLength(1)
    handshake = {}
    generation = 2
    await client.ensureStarted()
    expect(client.isolatedCwd).toBe("/tmp/qmai-codex/workspace")
    expect(writes.filter((item) => item.method === "initialize")).toHaveLength(2)
    await client.stop()
  })

  it("忽略旧进程事件和非 JSON 行，工具失败只回该次调用", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    const onEnvelope = vi.fn()
    const onDynamicToolCall = vi.fn(async () => { throw new Error("选中的资料已经移动") })
    const removeOld = client.registerThread("thread-1", { onEnvelope: vi.fn() })
    const unregister = client.registerThread("thread-1", { onEnvelope, onDynamicToolCall })
    removeOld()
    const sendRaw = handlers.get("codex-app-server:event")!
    sendRaw({ payload: { generation, line: "CLI 启动日志" } })
    sendRaw({ payload: { generation: generation - 1, line: JSON.stringify({ method: "thread/progress", params: { threadId: "thread-1" } }) } })
    handlers.get("codex-app-server:exit")!({ payload: { generation: generation - 1 } })
    expect(onEnvelope).not.toHaveBeenCalled()
    expect(client.isolatedCwd).not.toBe("")

    const request = { id: 70, method: "item/tool/call", params: { threadId: "thread-1", tool: "read_outline" } }
    emitLine(request)
    await expect.poll(() => writes.find((item) => item.id === 70)?.result).toEqual({
      contentItems: [{ type: "inputText", text: "选中的资料已经移动" }],
      success: false,
    })
    expect(onEnvelope).toHaveBeenCalledExactlyOnceWith(request)
    unregister()
    emitLine({ ...request, id: 71 })
    expect(writes.find((item) => item.id === 71)?.error?.code).toBe(-32601)
    expect(onDynamicToolCall).toHaveBeenCalledOnce()

    const notified = vi.fn()
    client.registerThread("thread-2", { onEnvelope: notified })
    handlers.get("codex-app-server:exit")!({ payload: { generation } })
    expect(notified).toHaveBeenCalledWith(expect.objectContaining({ method: "qmai/app-server-exit" }))
    expect(client.isolatedCwd).toBe("")
  })

  it("IPC 写入失败只终止该请求，主动关闭拒绝尚未完成的调用", async () => {
    const client = new CodexAppServerClient()
    await client.ensureStarted()
    handshake.writeError = { unsupportedError: true }
    await expect(client.call("test/write-error")).rejects.toThrow("写入失败：test/write-error")
    handshake.writeError = "标准输入已关闭"
    await expect(client.call("test/write-error")).rejects.toThrow("标准输入已关闭")
    await client.notify("thread/ready", { threadId: "thread-1" })
    expect(writes).toContainEqual({ jsonrpc: "2.0", method: "thread/ready", params: { threadId: "thread-1" } })
    const interrupt = client.interrupt("thread-1", "turn-1")
    await expect.poll(() => writes.find((item) => item.method === "turn/interrupt")).toMatchObject({
      params: { threadId: "thread-1", turnId: "turn-1" },
    })
    emitLine({ id: writes.find((item) => item.method === "turn/interrupt")!.id, error: { message: "已经取消" } })
    await expect(interrupt).resolves.toBeUndefined()

    const pending = client.call("test/still-running")
    const rejection = expect(pending).rejects.toThrow("本轮请求不会自动重放")
    await expect.poll(() => writes.some((item) => item.method === "test/still-running")).toBe(true)
    await client.stop()
    await rejection
    expect(client.isolatedCwd).toBe("")
  })
})
