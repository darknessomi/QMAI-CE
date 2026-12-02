/**
 * Normalize separators for frontend paths. The native filesystem layer
 * restores backslashes for Windows UNC and extended-length paths.
 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/")
}

/** Strip trailing slashes after normalize (except bare root forms). */
export function normalizeComparablePath(p: string): string {
  return normalizePath(p).replace(/\/+$/, "")
}

/** True when `path` is `parent` or a descendant under `parent/`. */
export function isPathInside(path: string, parent: string): boolean {
  const normalizedPath = normalizeComparablePath(path)
  const normalizedParent = normalizeComparablePath(parent)
  if (!normalizedPath || !normalizedParent) return false
  return (
    normalizedPath === normalizedParent ||
    normalizedPath.startsWith(`${normalizedParent}/`)
  )
}

/** True when `chapterPath` is a chapter markdown file under the project's wiki/chapters. */
export function isChapterPathInProject(chapterPath: string, projectPath: string): boolean {
  const chaptersRoot = `${normalizeComparablePath(projectPath)}/wiki/chapters`
  const normalizedChapter = normalizeComparablePath(chapterPath)
  if (!isPathInside(normalizedChapter, chaptersRoot)) return false
  return normalizedChapter.toLowerCase().endsWith(".md")
}

/**
 * True for the chapter *body* directory regardless of which project it belongs to.
 *
 * 只看路径形状，不比对项目根：写作统计要在「AI 刚写完一个新的章节文件」那一刻
 * 判断该不该记账，此时手头只有绝对路径，没有可靠的 projectPath 可比。
 */
export function isChapterPath(path: string): boolean {
  return normalizePath(path).includes("/wiki/chapters/")
}

/**
 * True for the outline directory (`wiki/outlines`) regardless of project root.
 *
 * 与 `isChapterPath` 同样的取舍：只看路径形状。
 * 大纲保存时手头有绝对路径，没必要为此再传一次 projectPath。
 */
export function isOutlinePath(path: string): boolean {
  return normalizePath(path).includes("/wiki/outlines/")
}

/**
 * True for files that participate in version history.
 *
 * 目前只有章节正文与大纲。设定 / 世界观 / 人物卡这些也在 `wiki/` 下，
 * 但改动频率低、回退需求弱，先不纳入 —— 每多一类就多一份磁盘占用，
 * 而用户真正会去翻历史的场景基本只有「这章改坏了」和「大纲被我删乱了」。
 */
export function isVersionedWikiPath(path: string): boolean {
  return isChapterPath(path) || isOutlinePath(path)
}

/**
 * Join path segments with forward slashes.
 */
export function joinPath(...segments: string[]): string {
  const normalized = segments.map(normalizePath)
  const networkPrefix = /^\/\/[^/]/.test(normalized[0] ?? "") ? "/" : ""
  return networkPrefix + normalized.join("/").replace(/\/+/g, "/")
}

/**
 * Get the filename from a path (handles both / and \).
 */
export function getFileName(p: string): string {
  const normalized = p.replace(/\\/g, "/")
  return normalized.split("/").pop() ?? p
}

/**
 * Get the file stem (filename without extension).
 */
export function getFileStem(p: string): string {
  const name = getFileName(p)
  const lastDot = name.lastIndexOf(".")
  return lastDot > 0 ? name.slice(0, lastDot) : name
}

/**
 * Get relative path from base.
 */
export function getRelativePath(fullPath: string, basePath: string): string {
  const normalFull = normalizePath(fullPath)
  const normalBase = normalizePath(basePath).replace(/\/$/, "")
  if (normalFull.startsWith(normalBase + "/")) {
    return normalFull.slice(normalBase.length + 1)
  }
  return normalFull
}

/**
 * Cross-platform absolute-path detection.
 *
 * Unix:     "/foo/bar"
 * Windows:  "C:\foo", "C:/foo", "\\server\share", "//server/share"
 *
 * A bare `.startsWith("/")` check wrongly treats Windows paths like
 * "C:/project/file.pdf" as relative, which produced double-joined
 * garbage like "C:/project/C:/project/file.pdf" in the ingest queue.
 */
export function isAbsolutePath(p: string): boolean {
  if (!p) return false
  if (p.startsWith("/")) return true
  if (/^[A-Za-z]:[\\/]/.test(p)) return true
  if (p.startsWith("\\\\") || p.startsWith("//")) return true
  return false
}
