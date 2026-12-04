import { listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import type { FileNode } from "@/types/wiki"

import { getPersonaProjectionId } from "./persona-projection"
import { loadPersonaSkillIndex } from "./persona-skill-store"
import { isWritingPersona } from "./persona-skill-types"

const AUTHOR_DIRS = ["wiki/characters", "wiki/outlines/人物小传", "wiki/outlines/设定", "wiki/settings"] as const
const MIN_NAME_LENGTH = 2

function flattenMarkdownFiles(nodes: readonly FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      files.push(...flattenMarkdownFiles(node.children))
      continue
    }
    if (!node.is_dir && node.name.toLowerCase().endsWith(".md")) {
      files.push(node)
    }
  }
  return files
}

/**
 * 写作候选名只取作者资料。旧自动档案投影可能仍留在人物小传目录。
 */
export async function listLocalEntityNames(projectPath: string): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const names = new Set<string>()

  let legacyIds: Promise<Set<string>> | undefined
  await Promise.all(
    AUTHOR_DIRS.map(async (relativeDir) => {
      try {
        const nodes = await listDirectory(`${pp}/${relativeDir}`)
        for (const file of flattenMarkdownFiles(nodes)) {
          if (relativeDir === "wiki/outlines/人物小传") {
            const content = await readFile(file.path).catch(() => null)
            if (content === null) continue
            const id = getPersonaProjectionId(content)
            if (id) {
              legacyIds ??= loadPersonaSkillIndex(pp).then(index => new Set(index.skills.filter(meta => !isWritingPersona(meta)).map(meta => meta.id)))
              if ((await legacyIds).has(id)) continue
            }
          }
          const name = file.name.replace(/\.md$/i, "").trim()
          if (name.length >= MIN_NAME_LENGTH) names.add(name)
        }
      } catch {
        // 目录不存在时忽略
      }
    }),
  )

  return [...names].sort((a, b) => a.localeCompare(b, "zh-CN"))
}

/**
 * 用户消息是否提到任一本地实体名（子串匹配，名称长度 ≥ 2）。
 */
export function hasLocalEntityMention(message: string, names: readonly string[]): boolean {
  if (!message.trim() || names.length === 0) return false
  return names.some((name) => name.length >= MIN_NAME_LENGTH && message.includes(name))
}

/**
 * 人物/设定查询时：本地实体表为空，或消息未命中任何本地实体名。
 * 这是上下文提示用的判断，不能用来开关 web_search。
 */
export async function detectLocalEntityMiss(
  projectPath: string,
  userMessage: string,
): Promise<boolean> {
  const names = await listLocalEntityNames(projectPath)
  return !hasLocalEntityMention(userMessage, names)
}
