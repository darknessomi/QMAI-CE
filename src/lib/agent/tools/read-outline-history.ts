import { readFile } from "@/commands/fs"
import type { Tool } from "../types"

interface OutlineChatSource {
  id: string
  title: string
  messages: { role: string; content: string }[]
}

export function createReadOutlineHistoryTool(conversations: OutlineChatSource[], projectPath?: string): Tool {
  return {
    name: "read_outline_history",
    description: "读取 AI 大纲历史会话中指定会话的全部对话内容。参数 conversationId 为会话 ID。" + (projectPath ? "不传参数可查看会话 ID 和标题列表。" : ""),
    category: "read",
    parameters: {
      conversationId: { type: "string", description: "会话 ID", required: !projectPath },
    },
    execute: async (params) => {
      const id = params.conversationId as string
      // MCP 也可操作未在桌面打开的项目，只在调用时读取指定项目的历史。
      let available = conversations
      if (projectPath && !available.length) {
        try {
          const data = JSON.parse(await readFile(`${projectPath}/.qmai/outline-chats.json`))
          if (Array.isArray(data?.conversations)) available = data.conversations
        } catch {
          return "暂无可读取的大纲会话。"
        }
      }
      if (projectPath && !id) {
        return available.map(item => `${item.id}：${item.title}`).join("\n") || "暂无大纲会话。"
      }
      const conversation = available.find((c) => c.id === id)
      if (!conversation) return `错误：未找到大纲会话「${id}」`
      return conversation.messages
        .map((m) => `[${m.role === "user" ? "用户" : "AI"}]: ${m.content}`)
        .join("\n\n")
    },
  }
}
