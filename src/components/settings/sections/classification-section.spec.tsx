// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "@/i18n"
import { DEFAULT_CLASSIFICATION_CONFIG, loadProjectClassification, serializeClassificationToMarkdown } from "@/lib/novel/classification"
import { createTempProject, readFileRaw, writeFileRaw } from "@/test-helpers/fs-temp"
import { ClassificationSection } from "./classification-section"

const disk = vi.hoisted(() => ({ failWrites: false, pending: new Set<Promise<unknown>>() }))
vi.mock("@/commands/fs", async () => {
  const { realFs } = await import("@/test-helpers/fs-temp")
  function track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => undefined, () => undefined)
    disk.pending.add(settled)
    void settled.then(() => disk.pending.delete(settled))
    return operation
  }
  return {
    ...realFs,
    fileExists: (path: string) => track(realFs.fileExists(path)),
    readFile: (path: string) => track(realFs.readFile(path)),
    writeFileAtomic: async (path: string, content: string) => {
      if (disk.failWrites) throw new Error("项目目录不可写")
      return track(realFs.writeFileAtomic(path, content))
    },
  }
})

let host: HTMLDivElement
let root: Root
let project: Awaited<ReturnType<typeof createTempProject>>
let configFile: string

async function settleDiskOperations() {
  while (disk.pending.size > 0) await Promise.all(disk.pending)
}

async function render(projectPath?: string) {
  await act(async () => root.render(<ClassificationSection projectPath={projectPath} />))
  await act(settleDiskOperations)
}

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  if (!button) throw new Error(`找不到分类配置按钮：${label}`)
  await act(async () => {
    button.click()
    await settleDiskOperations()
  })
}

async function waitForText(text: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(text)
}

async function edit(content: string) {
  const textarea = host.querySelector("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, content)
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  disk.failWrites = false
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  project = await createTempProject("classification-settings")
  configFile = `${project.path}/classification/classification.md`
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
  await project.cleanup()
})

describe("意图路由配置", () => {
  it("无项目时提示打开项目，有项目时可重试创建默认配置", async () => {
    await render()
    expect(host.textContent).toContain("请先打开一个项目")
    expect(host.querySelector("textarea")).toBeNull()

    await render(project.path)
    await waitForText("未找到 classification.md")
    disk.failWrites = true
    await click("创建默认配置")
    await waitForText("创建失败")
    expect(await loadProjectClassification(project.path)).toBeNull()

    disk.failWrites = false
    await click("创建默认配置")
    await waitForText("已创建默认 classification.md")
    expect(await loadProjectClassification(project.path)).toEqual(DEFAULT_CLASSIFICATION_CONFIG)
    expect(host.querySelector("textarea")?.value).toBe(serializeClassificationToMarkdown(DEFAULT_CLASSIFICATION_CONFIG))
  })

  it("拦截无法解析的 Markdown，保存失败时保留输入供重试", async () => {
    const original = serializeClassificationToMarkdown(DEFAULT_CLASSIFICATION_CONFIG)
    await writeFileRaw(configFile, original)
    await render(project.path)
    await waitForText("classification.md 配置有效")
    await edit("# 仅有标题")
    await click("保存")
    await waitForText("格式错误")
    expect(await readFileRaw(configFile)).toBe(original)

    const custom = { ...DEFAULT_CLASSIFICATION_CONFIG, routes: DEFAULT_CLASSIFICATION_CONFIG.routes.slice(0, 1) }
    const edited = serializeClassificationToMarkdown(custom)
    await edit(edited)
    disk.failWrites = true
    await click("保存")
    await waitForText("保存失败")
    expect(host.querySelector("textarea")?.value).toBe(edited)
    expect(await readFileRaw(configFile)).toBe(original)

    disk.failWrites = false
    await click("保存")
    await waitForText("已保存 classification.md")
    expect(await loadProjectClassification(project.path)).toEqual(custom)
  })

  it("升级补齐缺失路由并保留自定义规则，经确认后可恢复默认", async () => {
    const customRoute = { ...DEFAULT_CLASSIFICATION_CONFIG.routes[0], optional: [] }
    const oldConfig = { version: "0.1.0", routes: [customRoute] }
    await writeFileRaw(configFile, serializeClassificationToMarkdown(oldConfig))
    await render(project.path)
    await waitForText("配置版本较旧")
    disk.failWrites = true
    await click("升级配置版本")
    await waitForText("升级失败")
    expect(await loadProjectClassification(project.path)).toEqual(oldConfig)

    disk.failWrites = false
    await click("升级配置版本")
    await waitForText("已升级到最新版本")
    const upgraded = { version: DEFAULT_CLASSIFICATION_CONFIG.version, routes: [customRoute, ...DEFAULT_CLASSIFICATION_CONFIG.routes.slice(1)] }
    expect(await loadProjectClassification(project.path)).toEqual(upgraded)

    await click("恢复默认")
    expect(host.textContent).toContain("确认恢复 classification.md")
    await click("左右对比")
    expect(host.textContent).toContain("当前配置")
    expect(host.textContent).toContain("默认配置")
    await click("取消")
    expect(await loadProjectClassification(project.path)).toEqual(upgraded)

    disk.failWrites = true
    await click("恢复默认")
    await click("确认保存")
    await waitForText("恢复失败")
    expect(await loadProjectClassification(project.path)).toEqual(upgraded)

    disk.failWrites = false
    await click("恢复默认")
    await click("确认保存")
    await waitForText("已恢复默认 classification.md")
    expect(await loadProjectClassification(project.path)).toEqual(DEFAULT_CLASSIFICATION_CONFIG)
  })

  it("重新检查可以读取外部修复的配置", async () => {
    await writeFileRaw(configFile, "无法解析的配置")
    await render(project.path)
    await waitForText("加载失败")
    expect(host.querySelector("textarea")).toBeNull()
    const restored = serializeClassificationToMarkdown(DEFAULT_CLASSIFICATION_CONFIG)
    await writeFileRaw(configFile, restored)
    await click("重新检查")
    await waitForText("classification.md 配置有效")
    expect(host.querySelector("textarea")?.value).toBe(restored)
  })
})
