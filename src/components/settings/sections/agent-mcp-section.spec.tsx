// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { AgentMcpSection } from "./agent-mcp-section"

const boundary = vi.hoisted(() => ({
  invoke: vi.fn(), pickDirectory: vi.fn(), openDoc: vi.fn(), openPath: vi.fn(),
  store: { get: vi.fn(), set: vi.fn() }, clipboard: vi.fn(), readFile: vi.fn(),
}))
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: boundary.invoke,
}))
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: boundary.openPath }))
vi.mock("@/lib/open-external-url", () => ({ openExternalUrl: boundary.openDoc }))
vi.mock("@/lib/platform", async (original) => ({
  ...await original<typeof import("@/lib/platform")>(), pickDirectory: boundary.pickDirectory,
}))
vi.mock("@/lib/web-store", () => ({ getStore: async () => boundary.store }))
vi.mock("@/commands/fs", async (original) => ({
  ...await original<typeof import("@/commands/fs")>(),
  ...(await import("@/test-helpers/fs-temp")).realFs,
  readFile: boundary.readFile,
}))

let files: Awaited<ReturnType<typeof createTempProject>>
let skillDir: string
let root: Root
let host: HTMLDivElement
const skill = "---\nname: qmai-mcp\nversion: 1.2.3\n---\n# 写作工具\n"
const enabledFlag = "mcpEnabled"
const data = new Map<string, unknown>()
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")

function findButton(label: string) {
  return [...host.querySelectorAll("button")].find((item) => item.ariaLabel === label || item.textContent?.trim() === label)
}

async function click(label: string) {
  const button = findButton(label)
  if (!button) throw new Error(`未找到外部 Agent 设置操作：${label}`)
  await act(async () => button.click())
}

async function mount() {
  await act(async () => root.render(<AgentMcpSection />))
}

async function waitForText(value: string) {
  await expect.poll(async () => {
    await act(async () => {})
    return host.textContent
  }).toContain(value)
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.clearAllMocks()
  files = await createTempProject("mcp-settings")
  skillDir = `${files.path}/bundle/skills/qmai-mcp`
  await writeFileRaw(`${skillDir}/SKILL.md`, skill)
  boundary.readFile.mockReset().mockImplementation(realFs.readFile)
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  data.clear()
  boundary.store.get.mockReset().mockImplementation(async (key: string) => data.get(key))
  boundary.store.set.mockReset().mockImplementation(async (key: string, value: unknown) => { data.set(key, value) })
  boundary.clipboard.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: boundary.clipboard } })
  boundary.pickDirectory.mockReset().mockResolvedValue(null)
  boundary.invoke.mockReset().mockImplementation(async (command: string, args?: { enabled: boolean }) => {
    if (command === "resolve_qmai_mcp_skill_dir") return skillDir
    if (command === "mcp_stdio_executable") return `${files.path}/bundle/qmai`
    if (command === "mcp_status") return { enabled: data.get(enabledFlag), port: 4141 }
    if (command === "mcp_set_enabled") return args?.enabled
    throw new Error(`意外的原生命令：${command}`)
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await files.cleanup()
  if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor)
  else Reflect.deleteProperty(navigator, "clipboard")
  vi.unstubAllGlobals()
})

describe("外部 Agent 服务设置", () => {
  it("加载已启用的端口，关闭后保存开关并收起端口信息", async () => {
    data.set(enabledFlag, true)
    await mount()
    await waitForText("端口号：4141")
    await click("关闭服务端口")
    expect(boundary.invoke).toHaveBeenCalledWith("mcp_set_enabled", { enabled: false })
    expect(data.get(enabledFlag)).toBe(false)
    expect(host.textContent).not.toContain("端口号")
    await click("开启服务端口")
    expect(boundary.invoke).toHaveBeenCalledWith("mcp_set_enabled", { enabled: true })
    expect(data.get(enabledFlag)).toBe(true)
    expect(host.textContent).toContain("端口号：4141")
  })

  it("设置写入失败时还原开关并显示原因", async () => {
    boundary.store.set.mockRejectedValueOnce(new Error("配置存储不可用"))
    await mount()
    await click("开启服务端口")
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false")
    expect(host.textContent).toContain("配置存储不可用")
    expect(boundary.invoke).not.toHaveBeenCalledWith("mcp_set_enabled", expect.anything())
  })

  it.each(["/", "\\"])("安装路径使用 %s 分隔时，文档按钮优先打开本地 README", async separator => {
    const readme = `${files.path}/bundle/README.md`
    await writeFileRaw(readme, "## MCP")
    skillDir = skillDir.replaceAll("/", separator)
    await mount()
    await expect.poll(async () => {
      await act(async () => {})
      return findButton("复制")?.disabled
    }).toBe(false)
    await click("文档")
    await expect.poll(() => boundary.openPath.mock.calls).toEqual([[readme]])
    expect(boundary.openDoc).not.toHaveBeenCalled()
  })

  it("缺少本地 README 时定位到在线 MCP 接入说明", async () => {
    await mount()
    await click("文档")
    await expect.poll(() => boundary.openDoc.mock.calls).toEqual([
      ["https://github.com/darknessomi/QMAI-CE/blob/main/README.md#mcp"],
    ])
    expect(boundary.openPath).not.toHaveBeenCalled()
  })

  it("能从 Windows 安装目录读取 Skill 并启用三个按钮", async () => {
    skillDir = String.raw`\\?\C:\QMaiWrite CE\_up_\skills\qmai-mcp`
    boundary.readFile.mockImplementation(async (path: string) => {
      if (path === "//?/C:/QMaiWrite CE/_up_/skills/qmai-mcp/SKILL.md") return skill
      throw new Error(`Windows 路径无效：${path}`)
    })

    await mount()
    await expect.poll(async () => {
      await act(async () => {})
      return ["复制", "导出 Skill", "复制 Skill 安装提示词"].map((label) => findButton(label)?.disabled)
    }).toEqual([false, false, false])
    await click("复制 Skill 安装提示词")
    expect(boundary.clipboard).toHaveBeenCalledWith(expect.stringContaining(skillDir))
  })

  it("从随包文件读取版本，生成复制内容并导出到选中的临时目录", async () => {
    await mount()
    await expect.poll(async () => {
      await act(async () => {})
      return findButton("复制")?.disabled
    }).toBe(false)

    await click("复制")
    expect(JSON.parse(boundary.clipboard.mock.calls[0][0])).toEqual({
      mcpServers: { qmai: { command: `${files.path}/bundle/qmai`, args: ["--mcp-stdio"] } },
    })
    expect(host.textContent).toContain("已复制")
    await click("复制 Skill 安装提示词")
    expect(boundary.clipboard).toHaveBeenLastCalledWith(expect.stringContaining("qmai-mcp 1.2.3"))

    await click("导出 Skill")
    expect(host.textContent).not.toContain("已导出")
    const destination = `${files.path}/export`
    boundary.pickDirectory.mockResolvedValue(destination)
    await writeFileRaw(`${destination}/qmai-mcp/legacy.md`, "旧版本文件")
    await act(async () => {
      findButton("导出 Skill")?.click()
      await expect.poll(() => realFs.fileExists(`${destination}/qmai-mcp/SKILL.md`)).toBe(true)
    })
    await waitForText(`已导出到 ${destination}/qmai-mcp`)
    expect(await readFileRaw(`${destination}/qmai-mcp/SKILL.md`)).toBe(skill)
    expect(await realFs.fileExists(`${destination}/qmai-mcp/legacy.md`)).toBe(false)
  })
})
