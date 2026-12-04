/**
 * Centralized reset of all per-project state.
 * MUST be called (and AWAITED) both when leaving a project and when opening a
 * new one, to prevent cross-project data contamination.
 *
 * Returns once every store/cache has actually been cleared so the caller can
 * trust that downstream project-opening steps will not race with lingering
 * cleanup.
 */

import { useActivityStore } from "@/stores/activity-store"
import { useChatStore } from "@/stores/chat-store"
import { useFavoriteSkillStore } from "@/stores/favorite-skill-store"
import { useOutlineChatStore } from "@/stores/outline-chat-store"
import { useReviewStore } from "@/stores/review-store"
import { disposeAllContextHubs } from "@/lib/context-hub/context-hub"

export function resetProjectStores(): void {
  useChatStore.setState({
    conversations: [],
    messages: [],
    activeConversationId: null,
    mode: "chat",
    streamingContents: {},
  })

  useOutlineChatStore.setState({
    conversations: [],
    activeConversationId: null,
    streamingContents: {},
    runStates: {},
    pendingReferenceTokens: [],
    loaded: false,
  })

  useReviewStore.setState({
    items: [],
  })

  useActivityStore.setState({
    items: [],
  })

  // v4 R7：重置收藏 store 状态
  // 只清空 currentProjectPath（退出项目后无当前项目）
  // favorites 全局数据保留；loaded 保持 true（数据已加载，无需重新加载，退出项目后仍可查看收藏 Tab）
  useFavoriteSkillStore.setState({
    currentProjectPath: "",
  })
}

export async function resetProjectState(): Promise<void> {
  disposeAllContextHubs()
  resetProjectStores()

  // View-switch restore key is process-global; clear so the next project cannot
  // reopen another book's chapter via icon-sidebar session restore.
  try {
    sessionStorage.removeItem("lk-last-chapter-path")
  } catch {
    /* ignore quota / unavailable storage */
  }

  const [foreshadowingCleanupQueueMod, graphMod] = await Promise.allSettled([
    import("@/lib/foreshadowing-cleanup-queue"),
    import("@/lib/graph-relevance"),
  ])

  if (foreshadowingCleanupQueueMod.status === "fulfilled") {
    try {
      await foreshadowingCleanupQueueMod.value.pauseForeshadowingCleanupQueue()
    } catch (err) {
      console.warn("[Reset Project State] foreshadowing cleanup pauseQueue failed:", err)
    }
  } else {
    console.warn(
      "[Reset Project State] Failed to load foreshadowing-cleanup-queue:",
      foreshadowingCleanupQueueMod.reason,
    )
  }

  if (graphMod.status === "fulfilled") {
    try {
      graphMod.value.clearGraphCache()
    } catch (err) {
      console.warn("[Reset Project State] clearGraphCache failed:", err)
    }
  } else {
    console.warn("[Reset Project State] Failed to load graph-relevance:", graphMod.reason)
  }
}
