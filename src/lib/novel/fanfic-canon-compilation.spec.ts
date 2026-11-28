import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useWikiStore } from "@/stores/wiki-store"
import { streamChat } from "@/lib/llm-client"
import { createTempProject, fileExists, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import {
  clearFanficCanon, compileFanficCanon, fanficCanonPath, FanficCanonNotReadyError,
  FANFIC_CANON_CHUNK_CHARS, FANFIC_SOURCE_MATERIAL_MAX_CHARS, loadFanficCanonBody, parseFanficCanonMeta,
} from "./fanfic-canon"

vi.mock("@/commands/fs", () => realFs)
vi.mock("@/lib/llm-client", () => ({ streamChat: vi.fn() }))

const model = vi.mocked(streamChat)
let project: Awaited<ReturnType<typeof createTempProject>>
let source: Parameters<typeof compileFanficCanon>[0]

beforeEach(async () => {
  project = await createTempProject("canon-compile")
  source = { projectPath: project.path, sourceMaterial: " 港口两岸各有一座渡口。 ", sourceName: " 渡口志 ", mode: " au " }
  model.mockReset()
  useWikiStore.setState(useWikiStore.getInitialState())
  useWikiStore.setState({
    defaultLlmModel: "openai/canon-fixture",
    providerConfigs: {
      openai: { enabled: true, apiKey: "fixture", model: "canon-fixture", savedModels: [{ id: "canon-fixture", model: "canon-fixture", name: "正典测试", createdAt: 0 }] },
    },
  })
})

afterEach(async () => project.cleanup())

function reply(text: string): void {
  model.mockImplementationOnce(async (_config, _messages, callbacks) => {
    callbacks.onToken(text)
    callbacks.onDone()
  })
}

it("短素材只调一次模型，写入正典并支持限长读取和切换回原创", async () => {
  const onProgress = vi.fn()
  reply("## 渡口\n港口两岸各有一座渡口，南岸保留货运。")
  const result = await compileFanficCanon({ ...source, allowedDeviations: [" 允许沿岸迁居 ", " "], onProgress })
  expect(result).toMatchObject({ path: fanficCanonPath(project.path), compiled: false, chunkCount: 1, sourceChars: source.sourceMaterial.trim().length })
  expect(model).toHaveBeenCalledOnce()
  expect(model.mock.calls[0][1][1].content).toContain("港口两岸各有一座渡口")
  expect(onProgress).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("编译原作正典"), 0, 1)
  expect(await readFileRaw(result.path)).toBe(result.document)
  const metadata = parseFanficCanonMeta(result.document)
  expect(metadata).toMatchObject({ mode: "au", sourceName: "渡口志", allowedDeviations: ["允许沿岸迁居"], chunkCount: 1 })
  expect(await loadFanficCanonBody(project.path, 20)).toContain("正典内容已按上下文预算截断")
  expect(await loadFanficCanonBody(project.path)).toContain("南岸保留货运")

  await clearFanficCanon(project.path)
  await clearFanficCanon(project.path)
  expect(await fileExists(result.path)).toBe(false)
  expect(await loadFanficCanonBody(project.path)).toBe("")
})

it("长素材逐片保留证据，空响应跳过，最后一次合并才更新正典", async () => {
  const onProgress = vi.fn()
  const signal = new AbortController().signal
  const padding = "沿岸防汛资料。".repeat(Math.floor(FANFIC_CANON_CHUNK_CHARS / 7) - 30)
  const sourceMaterial = ["第一段钥匙。", "第二段时刻。", "第三段旧信。"].map(marker => marker + padding).join("\n\n")
  reply("锁在北岸")
  reply("   ")
  reply("旧信来自南岸")
  reply("## 证据\n- 北岸的锁由南岸信使保管。")
  const result = await compileFanficCanon({ ...source, sourceMaterial, signal, onProgress, allowedDeviations: [" 取消渡船班次 "] })
  expect(result).toMatchObject({ compiled: true, chunkCount: 3, sourceChars: sourceMaterial.length })
  expect(model).toHaveBeenCalledTimes(4)
  expect(model.mock.calls.map(args => args[3])).toEqual([signal, signal, signal, signal])
  expect(model.mock.calls[2][1][1].content).toContain("第三段旧信")
  const merger = model.mock.calls[3][1][1].content
  expect(merger).toContain("片段 1/3")
  expect(merger).toContain("旧信来自南岸")
  expect(merger).toContain("取消渡船班次")
  expect(merger).not.toContain("片段 2/3")
  expect(onProgress.mock.calls.map(([, index, total]) => [index, total])).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]])
  expect(await readFileRaw(result.path)).toContain("北岸的锁由南岸信使保管")
})

it.each([
  ["空素材", { sourceMaterial: "   " }, "素材为空"],
  ["空原作名称", { sourceName: "   " }, "原作名称"],
  ["空模式", { mode: "   " }, "同人模式"],
  ["超长素材", { sourceMaterial: "文".repeat(FANFIC_SOURCE_MATERIAL_MAX_CHARS + 1) }, "素材过长"],
] as const)("拒绝无效编译输入（%s）", async (_label, patch, error) => {
  await expect(compileFanficCanon({ ...source, ...patch })).rejects.toThrow(error)
  expect(model).not.toHaveBeenCalled()
  expect(await fileExists(fanficCanonPath(project.path))).toBe(false)
})

it("模型缺失、模型明确失败或只有空片段时保留原正典", async () => {
  const path = fanficCanonPath(project.path)
  await writeFileRaw(path, "# 旧正典\n\n作者确认过的证据。")
  const providers = useWikiStore.getState().providerConfigs
  useWikiStore.setState({ providerConfigs: {} })
  await expect(compileFanficCanon(source)).rejects.toThrow(FanficCanonNotReadyError)
  expect(model).not.toHaveBeenCalled()
  useWikiStore.setState({ providerConfigs: providers })

  model.mockImplementationOnce(async (_config, _messages, callbacks) => callbacks.onError(new Error("模型暂时离线")))
  await expect(compileFanficCanon(source)).rejects.toThrow("模型暂时离线")
  reply(" ")
  reply("")
  await expect(compileFanficCanon({ ...source, sourceMaterial: "文".repeat(FANFIC_CANON_CHUNK_CHARS + 1) })).rejects.toThrow("编译未返回任何内容")
  expect(model).toHaveBeenCalledTimes(3)
  expect(await readFileRaw(path)).toContain("作者确认过的证据")
})
