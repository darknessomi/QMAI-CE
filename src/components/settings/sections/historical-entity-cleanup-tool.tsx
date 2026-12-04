import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { confirmAction } from "@/lib/confirm-action"
import { changeEntityDirectory, entityDirectoryStatus, type EntityDirectoryStatus } from "@/lib/novel/historical-entity-cleanup"
import { hasEntityCleanupToUndo, undoHistoricalEntityCleanup } from "@/lib/novel/historical-entity-transactions"

export function HistoricalEntityCleanupTool({ projectPath }: { projectPath?: string }) {
  const [status, setStatus] = useState<EntityDirectoryStatus>()
  const [legacy, setLegacy] = useState(false)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const running = useRef(false)

  useEffect(() => {
    let active = true
    if (projectPath) {
      void entityDirectoryStatus(projectPath).then(value => { if (active) setStatus(value) })
        .catch(error => { if (active) setMessage(String(error)) })
      void hasEntityCleanupToUndo(projectPath).then(value => { if (active) setLegacy(value) })
        .catch(error => { if (active) setMessage(String(error)) })
    }
    return () => { active = false }
  }, [projectPath])

  async function run(action: "archive" | "restore" | "legacy") {
    if (!projectPath || running.current || !status) return
    running.current = true
    setBusy(true)
    setMessage("")
    try {
      if (action === "archive" && !await confirmAction(
        "将把 " + status.directories.join("、") + " 中的所有文件压缩为 ZIP。校验通过后移除整个实体目录，其中手工放入的文件也会一并归档。",
        "一键清理实体目录",
      )) return
      if (action === "legacy") {
        const conflicts = await undoHistoricalEntityCleanup(projectPath)
        setLegacy(await hasEntityCleanupToUndo(projectPath))
        setStatus(await entityDirectoryStatus(projectPath))
        setMessage(conflicts.length ? "以下文件有后续修改，已保留：" + conflicts.join("、") : "已撤销旧版实体清理。")
      } else {
        const result = await changeEntityDirectory(projectPath, action)
        setStatus(result)
        setMessage(action === "archive" ? "实体目录已清理。" : "已从 ZIP 恢复实体目录。")
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
      setStatus(await entityDirectoryStatus(projectPath).catch(() => status))
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  return <section className="space-y-3 rounded-lg border border-border/60 p-4">
    <h3 className="text-sm font-semibold">清理历史人物与实体</h3>
    {projectPath ? <>
      <p className="text-sm text-muted-foreground">写作时已跳过历史实体页。清理会将整个实体目录备份为 ZIP，人物小传、章纲、设定和章节记忆仍可照常使用。</p>
      {status && !status.directories.length && <p className="text-sm">当前作品没有实体目录。</p>}
      {status?.archivePath && <p className="break-all text-sm">可恢复的 ZIP：{status.archivePath}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !status?.directories.length} onClick={() => void run("archive")}>一键清理实体目录</Button>
        {status?.archivePath && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("restore")}>从 ZIP 恢复</Button>}
        {legacy && !status?.archivePath && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("legacy")}>撤销旧版实体清理</Button>}
      </div>
      {busy && <p role="status" className="text-sm">正在处理实体目录…</p>}
    </> : <p className="text-sm">请先打开作品。</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>
}
