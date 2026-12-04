import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { useWikiStore } from "@/stores/wiki-store"
import { toast } from "@/lib/toast"
import {
  cancelForeshadowingCleanupTask, ensureForeshadowingCleanupQueueActive,
  getForeshadowingCleanupQueue, retryForeshadowingCleanupTask, type ForeshadowingCleanupTask,
} from "@/lib/foreshadowing-cleanup-queue"
import { MemoryCleanupTool } from "./memory-cleanup-tool"
import { ContextCacheMaintenance } from "./context-cache-maintenance"
import { LegacyRetrievalCleanup } from "./legacy-retrieval-cleanup"
import { HistoricalEntityCleanupTool } from "./historical-entity-cleanup-tool"

export function MaintenanceSection() {
  const project = useWikiStore((state) => state.project)
  const [legacyCleanupTasks, setLegacyCleanupTasks] = useState<readonly ForeshadowingCleanupTask[]>([])

  useEffect(() => {
    setLegacyCleanupTasks([])
    if (!project) return
    let cancelled = false
    const refresh = () => {
      if (cancelled) return
      const tasks = getForeshadowingCleanupQueue().filter(task => task.projectId === project.id && task.legacyRecovery)
      setLegacyCleanupTasks(previous => tasks.length === previous.length && tasks.every((task, i) =>
        task.id === previous[i].id && task.status === previous[i].status && task.error === previous[i].error)
        ? previous : tasks.map(task => ({ ...task })))
    }
    void ensureForeshadowingCleanupQueueActive(project.id, project.path).then(refresh).catch(error => toast.error(String(error)))
    const timer = setInterval(refresh, 1000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [project?.id, project?.path])

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-semibold">维护工具</h2>
      <MemoryCleanupTool />
      <HistoricalEntityCleanupTool key={`entity-cleanup:${project?.path ?? ""}`} projectPath={project?.path} />
      {legacyCleanupTasks.length > 0 && (
        <section className="space-y-2 rounded-lg border border-border/60 p-3">
          <h3 className="text-sm font-semibold">旧版伏笔清理任务</h3>
          <p className="text-xs text-muted-foreground">继续清理会更新伏笔的来源记录。</p>
          {legacyCleanupTasks.map((task) => (
            <div key={task.id} className="flex flex-wrap items-center gap-2 text-xs">
              <span>{task.issue.ids.join("、")} · {task.issue.reason}</span>
              {task.status === "awaiting_resume" || task.status === "failed" ? (
                <Button size="sm" onClick={() => void retryForeshadowingCleanupTask(task.id).catch((err) => toast.error(String(err)))}>
                  {task.status === "awaiting_resume" ? "继续清理" : "重试"}
                </Button>
              ) : <span>{task.status === "processing" ? "清理中" : "已排队"}</span>}
              <Button variant="ghost" size="sm" onClick={() => void cancelForeshadowingCleanupTask(task.id).catch((err) => toast.error(String(err)))}>移除任务</Button>
              {task.status === "failed" && <span>{task.error}</span>}
            </div>
          ))}
        </section>
      )}

      <ContextCacheMaintenance />
      <LegacyRetrievalCleanup key={project?.path} project={project} />

    </div>
  )
}
