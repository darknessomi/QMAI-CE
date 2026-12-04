import { invoke } from "@tauri-apps/api/core"
import { clearGraphCache } from "@/lib/graph-relevance"
import { getOpenDocumentGuard } from "@/lib/mcp/open-document"
import { normalizeComparablePath } from "@/lib/path-utils"
import { refreshProjectFileTree } from "@/lib/project-file-tree-refresh"
import { useWikiStore } from "@/stores/wiki-store"

export interface EntityDirectoryStatus {
  directories: string[]
  archivePath: string | null
}

export function entityDirectoryStatus(projectPath: string) {
  return invoke<EntityDirectoryStatus>("entity_directory_status", { projectPath })
}

function inEntityDirectory(project: string, file: string | null | undefined) {
  if (!file) return false
  const prefix = normalizeComparablePath(project) + "/"
  const path = normalizeComparablePath(file)
  return path.startsWith(prefix) && /^(?:wiki|QM)\/entities(?:\/|$)/.test(path.slice(prefix.length))
}

export async function changeEntityDirectory(projectPath: string, action: "archive" | "restore") {
  const guard = getOpenDocumentGuard()
  if (inEntityDirectory(projectPath, guard?.path) && guard?.isDirty()) {
    throw new Error("实体目录中有未保存的编辑，请先保存。")
  }
  const result = await invoke<EntityDirectoryStatus>(action === "archive" ? "archive_entity_directory" : "restore_entity_directory", { projectPath })
  clearGraphCache()
  const state = useWikiStore.getState()
  const edited = getOpenDocumentGuard()
  if (action === "archive" && inEntityDirectory(projectPath, state.selectedFile)
    && !(edited?.isDirty() && inEntityDirectory(projectPath, edited.path))) await state.setSelectedFile(null)
  await refreshProjectFileTree(projectPath, { bumpDataVersion: true })
  return result
}
