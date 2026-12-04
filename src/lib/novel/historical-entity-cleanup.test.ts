import { beforeEach, expect, it, vi } from "vitest"
import { invoke } from "@tauri-apps/api/core"
import { registerOpenDocument } from "@/lib/mcp/open-document"
import { changeEntityDirectory, entityDirectoryStatus } from "./historical-entity-cleanup"

const refresh = vi.hoisted(() => vi.fn())
const clear = vi.hoisted(() => vi.fn())
const close = vi.hoisted(() => vi.fn())
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }))
vi.mock("@/lib/project-file-tree-refresh", () => ({ refreshProjectFileTree: refresh }))
vi.mock("@/lib/graph-relevance", () => ({ clearGraphCache: clear }))
vi.mock("@/stores/wiki-store", () => ({ useWikiStore: { getState: () => ({ selectedFile: "/book/QM/entities/旧人.md", setSelectedFile: close }) } }))

beforeEach(() => { vi.clearAllMocks(); registerOpenDocument(null) })

it("读取目录状态只发起一次本地请求", async () => {
  await entityDirectoryStatus("/book")
  expect(invoke).toHaveBeenCalledExactlyOnceWith("entity_directory_status", { projectPath: "/book" })
})

it.each(["QM", "wiki"])("保留 %s 实体目录中的未保存修改", async root => {
  registerOpenDocument({ path: "/book/" + root + "/entities/子目录/编辑.md", isDirty: () => true, applyMarkdown: vi.fn() })
  await expect(changeEntityDirectory("/book", "archive")).rejects.toThrow("未保存")
  expect(invoke).not.toHaveBeenCalled()
})

it("归档和恢复走固定目录命令，文件树和图缓存随之更新", async () => {
  for (const action of ["archive","restore"] as const) await changeEntityDirectory("/book", action)
  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["archive_entity_directory", {projectPath: "/book"}], ["restore_entity_directory", {projectPath: "/book"}],
  ])
  expect(close).toHaveBeenCalledExactlyOnceWith(null)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(clear).toHaveBeenCalledTimes(2)
})
