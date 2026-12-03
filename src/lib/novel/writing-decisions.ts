import { invoke } from "@tauri-apps/api/core"
import { getJevConfigState, type JevConfig } from "@/lib/jev-config"
import { throwIfAborted } from "@/lib/user-abort"

export function getWritingDecisionConfig(): JevConfig | null {
  const { config, error } = getJevConfigState()
  return error ? null : config
}

/** 返回值与问题一一对应。只有完整有效的一批评分才能代替原判定。 */
export async function scoreWritingPredicates(
  config: JevConfig,
  state: object,
  predicates: string[],
  signal?: AbortSignal,
): Promise<number[] | null> {
  throwIfAborted(signal)
  const requestId = crypto.randomUUID()
  const cancel = () => { void invoke("sag_cancel", { requestId }).catch(() => {}) }
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const scores = await invoke<unknown>("jev_judge_writing", {
      config, state: JSON.stringify(state), predicates, requestId,
    })
    throwIfAborted(signal)
    if (!Array.isArray(scores) || scores.length !== predicates.length) return null
    return scores.every(score => typeof score === "number" && score >= 0 && score <= 1) ? scores : null
  } catch {
    throwIfAborted(signal)
    return null
  } finally {
    signal?.removeEventListener("abort", cancel)
  }
}
