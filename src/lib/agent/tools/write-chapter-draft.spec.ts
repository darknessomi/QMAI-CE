import { expect, it, vi } from "vitest"
import { DRAFTS_DIR } from "@/lib/novel/lifecycle-types"
import { parseFrontmatter } from "@/lib/frontmatter"
import { createTempProject, readFileRaw, realFs, writeFileRaw } from "@/test-helpers/fs-temp"
import { createWriteChapterTool } from "./write-chapter"

vi.mock("@/commands/fs", async () => (await import("@/test-helpers/fs-temp")).realFs)

it("草稿写入记录来源会话和消息，连续两次生成也保留现有正文", async () => {
  const project = await createTempProject("draft-chapter-tool")
  try {
    const directory = `${project.path}/wiki/chapters`
    await writeFileRaw(`${directory}/第5章.md`, "原正文")
    const tool = createWriteChapterTool(directory, {
      draftMode: true, projectPath: project.path, sourceConversationId: "chat-dock", sourceMessageId: "reply-5",
    })
    expect(tool.permission).toBe("confirm")
    const first = await tool.execute({ name: "第5章", content: "渡口第一稿。" })
    const next = await tool.execute({ name: "第5章", content: "渡口第二稿。" })
    const draftId = (result: string) => result.match(/草稿ID: (draft_\w+)/)?.[1]
    expect(draftId(first)).toBeTruthy()
    expect(draftId(next)).toBeTruthy()
    expect(draftId(first)).not.toBe(draftId(next))
    for (const [result, body] of [[first, "渡口第一稿。"], [next, "渡口第二稿。"]]) {
      const stored = parseFrontmatter(await readFileRaw(`${project.path}/${DRAFTS_DIR}/${draftId(result)}.md`))
      expect(stored.frontmatter).toMatchObject({
        draft_id: draftId(result), chapter_name: "第5章", status: "draft",
        source_conversation_id: "chat-dock", source_message_id: "reply-5",
      })
      expect(stored.body.trim()).toBe(body)
    }
    expect(await readFileRaw(`${directory}/第5章.md`)).toBe("原正文")
  } finally {
    await project.cleanup()
  }
})

it("草稿目录被文件占用时报告错误，并保留原有文件内容", async () => {
  const project = await createTempProject("draft-path-conflict")
  try {
    const blocked = `${project.path}/${DRAFTS_DIR}`
    const directory = `${project.path}/wiki/chapters`
    await writeFileRaw(blocked, "原文件")
    const tool = createWriteChapterTool(directory, { draftMode: true, projectPath: project.path })
    expect(await tool.execute({ name: "第5章", content: "草稿正文" })).toContain("写入草稿失败")
    expect(await readFileRaw(blocked)).toBe("原文件")
    expect(await realFs.fileExists(`${directory}/第5章.md`)).toBe(false)
  } finally {
    await project.cleanup()
  }
})
