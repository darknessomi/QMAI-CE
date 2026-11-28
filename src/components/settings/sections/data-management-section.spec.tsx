// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDeferred } from "@/test-helpers/deferred"
import type { BackupProgressPayload, ImportResult } from "@/lib/backup/types"

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { exportMock, importMock, registryMock, readManifestMock, selectBackupMock } = vi.hoisted(() => ({
  exportMock: vi.fn(),
  importMock: vi.fn(),
  registryMock: vi.fn(),
  readManifestMock: vi.fn(),
  selectBackupMock: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}))
vi.mock("@/lib/backup/export", () => ({ exportBackup: exportMock }))
vi.mock("@/lib/project-identity", () => ({ loadRegistry: registryMock, upsertProjectInfo: vi.fn() }))
vi.mock("@/lib/backup/import", () => ({
  importBackup: importMock,
  readBackupManifest: readManifestMock,
  selectBackupFile: selectBackupMock,
}))

import { DataManagementSection } from "./data-management-section"

describe("数据管理备份导出入口", () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(async () => {
    host = document.createElement("div")
    document.body.appendChild(host)
    root = createRoot(host)
    exportMock.mockResolvedValue({ success: true, warnings: [], fileCount: 1, totalSize: 32, error: null })
    registryMock.mockResolvedValue({
      p1: { id: "p1", name: "长安夜雨", path: "C:/Novel", lastOpened: 2 },
    })
    selectBackupMock.mockResolvedValue("C:/backup/global-only.zip")
    readManifestMock.mockResolvedValue({
      backupVersion: 2,
      contents: { globalConfig: true, uiPreferences: false, credentials: false },
      projects: [],
    })
    await act(async () => root.render(<DataManagementSection />))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.resetAllMocks()
  })

  it("用户确认选择后才开始导出", async () => {
    const exportButton = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "导出备份")!

    await act(async () => exportButton.click())

    expect(document.body.textContent).toContain("选择备份内容")
    expect(exportMock).not.toHaveBeenCalled()

    await act(async () => (document.querySelector('[aria-label="自定义备份"]') as HTMLInputElement).click())
    const confirm = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "开始导出")!
    await act(async () => confirm.click())

    expect(exportMock).toHaveBeenCalledWith({
      includeGlobalConfig: true,
      includeUiPreferences: true,
      includeCredentials: false,
      projects: [{
        id: "p1",
        name: "长安夜雨",
        path: "C:/Novel",
        sections: ["content", "memory", "analysis", "indexes", "trash"],
      }],
    }, expect.any(Function))
  })

  it("明确说明备份可以选择内容且凭据不是固定导出", () => {
    expect(document.body.textContent).toContain("可选择全局配置、项目和数据类别")
    expect(document.body.textContent).toContain("只有勾选 API Key 和其他凭据时")
    expect(document.body.textContent).toContain("恢复备份中包含的全部内容")
  })

  it("选择性导入不含项目的备份时显示中文错误", async () => {
    await act(async () => (document.querySelector('input[value="selective"]') as HTMLInputElement).click())
    const importButton = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "导入备份")!
    await act(async () => importButton.click())

    expect(document.body.textContent).toContain("该备份不包含可恢复的项目数据")
  })

  /*
   * 含凭据的备份会产生一条"ZIP 未加密"的警告。后端已经会把它放进 warnings，
   * 这条用例守的是**显示层**：警告必须真的渲染到界面上。
   * 后端产出而界面吞掉，等于没有提示 —— 用户以为安全，实际把密钥发出去了。
   */
  it("导出的警告会显示在结果区", async () => {
    exportMock.mockResolvedValue({
      success: true,
      warnings: ["此备份包含 API Key 等凭据，且 ZIP 未加密，请勿分享或上传到网盘共享目录"],
      fileCount: 3,
      totalSize: 64,
      error: null,
    })

    const exportButton = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "导出备份")!
    await act(async () => exportButton.click())
    await act(async () => (document.querySelector('[aria-label="自定义备份"]') as HTMLInputElement).click())
    const confirm = [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "开始导出")!
    await act(async () => confirm.click())

    expect(document.body.textContent).toContain("ZIP 未加密")
    expect(document.body.textContent).toContain("请勿分享")
  })

  function button(label: string): HTMLButtonElement {
    const match = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label)
    if (!match) throw new Error(`未找到「${label}」按钮`)
    return match
  }

  it("选择性恢复支持取消和修改选择，只提交所选项目并显示逐项结果", async () => {
    const zip = "C:/backup/selected.zip"
    selectBackupMock.mockResolvedValue(zip)
    readManifestMock.mockResolvedValue({
      backupVersion: 2,
      projects: [
        { id: "one", name: "渡口", path: "C:/Books/One" },
        { id: "two", name: "灯塔", path: "C:/Books/Two" },
        { id: "three", name: "夜航", path: "C:/Books/Three" },
      ],
    })
    const pending = createDeferred<ImportResult>()
    importMock.mockImplementationOnce((_strategy, _projects, notify: (progress: BackupProgressPayload) => void) => {
      notify({ operation: "import", stage: "restoring", message: "正在恢复渡口", current: 1, total: 2 })
      return pending.promise
    })
    await act(async () => host.querySelector<HTMLInputElement>('input[value="selective"]')!.click())
    await act(async () => button("导入备份").click())
    expect(host.textContent).toContain("已选择 3 / 3 个项目")
    await act(async () => button("取消").click())
    expect(host.textContent).not.toContain("选择要恢复的项目")
    expect(importMock).not.toHaveBeenCalled()

    await act(async () => button("导入备份").click())
    await act(async () => button("取消全选").click())
    expect(button("开始恢复").disabled).toBe(true)
    await act(async () => button("全选").click())
    const options = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    await act(async () => options[2].click())
    expect(host.textContent).toContain("已选择 2 / 3 个项目")
    await act(async () => button("开始恢复").click())
    expect(importMock).toHaveBeenCalledExactlyOnceWith("selective", [
      { id: "one", targetPath: "C:/Books/One" },
      { id: "two", targetPath: "C:/Books/Two" },
    ], expect.any(Function), zip)
    expect(host.textContent).toContain("正在恢复渡口")
    expect(button("导入中...").disabled).toBe(true)
    await act(async () => pending.resolve({
      success: true, appState: null, localStorageData: null, error: null,
      warnings: ["部分项目需要手动合并"],
      projects: [
        { id: "one", name: "渡口", path: "C:/Books/One", success: true, error: null },
        { id: "two", name: "灯塔", path: "C:/Books/Two", success: false, error: "目录只读" },
      ],
    }))
    expect(host.textContent).toContain("导入成功")
    expect(host.textContent).toContain("目录只读")
    expect(host.textContent).toContain("部分项目需要手动合并")
    expect(host.textContent).not.toContain("正在恢复渡口")
  })

  it("备份预览读取失败时可选择全量恢复，底层失败会显示原因并恢复按钮", async () => {
    readManifestMock.mockRejectedValueOnce(new Error("坏归档"))
    importMock.mockRejectedValueOnce(new Error("写入目录失败"))
    await act(async () => host.querySelector<HTMLInputElement>('input[value="selective"]')!.click())
    await act(async () => button("导入备份").click())
    expect(host.textContent).toContain("读取备份文件失败")
    expect(importMock).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLInputElement>('input[value="full"]')!.click())
    await act(async () => button("导入备份").click())
    expect(importMock).toHaveBeenCalledExactlyOnceWith("full", undefined, expect.any(Function))
    expect(host.textContent).toContain("写入目录失败")
    expect(button("导入备份").disabled).toBe(false)
  })
})
