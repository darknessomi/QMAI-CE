import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createTempProject, fileExists, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { collectOutlineImportCandidatesFromFolder, importOutlineCandidates, importOutlineFiles, isOutlineImportablePath } from "./outline-import"

vi.mock("@/commands/fs", () => realFs)

let fixture: Awaited<ReturnType<typeof createTempProject>>
let project: string
let source: string

beforeEach(async () => {
  fixture = await createTempProject("outline-import")
  project = `${fixture.path}/book`
  source = `${fixture.path}/原始 大纲`
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.cleanup()
})

it("从文件夹导入时递归保留目录，跳过隐藏文件和不支持的格式", async () => {
  const volume = `${source}/第一 卷`
  const titled = `${volume}/起点.MDX`
  const plain = `${volume}/第二段.txt`
  await writeFileRaw(titled, "\uFEFF---\r\ntitle: 旧元数据\r\n---\r\n# 渡口\n\n作者说明。\n\n---\n\n## 渡船\n\n继续正文。")
  await writeFileRaw(plain, "商队抵达码头。")
  await writeFileRaw(`${source}/.临时/隐藏.md`, "隐藏资料")
  await writeFileRaw(`${volume}/.略过.md`, "隐藏文件")
  await writeFileRaw(`${volume}/附件.pdf`, "不支持的附件")
  const candidates = await collectOutlineImportCandidatesFromFolder(source)
  expect(candidates).toHaveLength(2)
  expect(candidates).toEqual(expect.arrayContaining([
    { path: titled, name: "起点.MDX", targetFolders: ["原始 大纲", "第一 卷"] },
    { path: plain, name: "第二段.txt", targetFolders: ["原始 大纲", "第一 卷"] },
  ]))

  const dest = `${project}/wiki/outlines/原始-大纲/第一-卷`
  expect(await importOutlineCandidates(project, candidates)).toEqual(expect.arrayContaining([`${dest}/起点.md`, `${dest}/第二段.md`]))
  expect(await readFileRaw(`${dest}/起点.md`)).toBe("# 渡口\n\n作者说明。\n\n---\n\n## 渡船\n\n继续正文。\n")
  expect(await readFileRaw(`${dest}/第二段.md`)).toBe("# 第二段\n\n商队抵达码头。\n")
})

it("单文件批量导入保留已有大纲，无法读取一项时继续导入余下文件", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
  const target = `${project}/wiki/outlines/外部资料.md`
  const imported = `${project}/wiki/outlines/外部资料-2.md`
  const text = `${source}/外部资料.txt`
  const missing = `${source}/找不到.md`
  await writeFileRaw(target, "作者已有大纲")
  await writeFileRaw(text, "新资料")
  await expect(importOutlineFiles(project, [missing, `${source}/附件.zip`, text])).resolves.toEqual([imported])
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("failed to import file"), missing, expect.any(Error))
  expect(await readFileRaw(target)).toBe("作者已有大纲")
  expect(await readFileRaw(imported)).toBe("# 外部资料\n\n新资料\n")
})

it("大量同名稿件使用时间戳另存，源文件与已有稿件都保留", async () => {
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
  const folder = `${project}/wiki/outlines`
  const input = `${source}/渡口.md`
  await writeFileRaw(input, "# 渡口\n\n最新的补充。")
  for (let index = 1; index <= 99; index++) {
    const name = index === 1 ? "渡口.md" : `渡口-${index}.md`
    await writeFileRaw(`${folder}/${name}`, `既有稿件 ${index}`)
  }
  const migrated = `${folder}/渡口-1800000000000.md`
  await expect(importOutlineFiles(project, [input])).resolves.toEqual([migrated])
  expect(await readFileRaw(migrated)).toContain("最新的补充")
  expect(await readFileRaw(`${folder}/渡口-99.md`)).toBe("既有稿件 99")
  expect(await fileExists(input)).toBe(true)
})

it("导入过滤适配 Windows 路径和大写扩展，并排除点文件及无扩展名文件", () => {
  expect(isOutlineImportablePath("C:\\资料\\卷纲.YAML")).toBe(true)
  expect(isOutlineImportablePath("C:\\资料\\.隐藏.md")).toBe(false)
  expect(isOutlineImportablePath("/资料/guide")).toBe(false)
  expect(isOutlineImportablePath("")).toBe(false)
})
