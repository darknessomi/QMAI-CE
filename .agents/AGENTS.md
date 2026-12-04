# 项目基本逻辑

## 产品定位

QMAI 是**长篇小说记忆型 AI 写作桌面系统**（Tauri 2 + React 19 + TypeScript），不是普通聊天写作工具。目标场景：200 万～300 万字连载，解决 AI 遗忘前文、人设崩坏、时间线混乱、伏笔丢失。

核心流程为**写前组装上下文 → 写作与审查 → 人工确认定稿 → 提取有原文依据的章节记忆**。

## 核心工作流（不可违背）

1. **写前**：`buildContextPack()` 组装上下文包，按优先级裁剪 token（`src/lib/novel/context-engine.ts`）
2. **生成**：LLM 输出默认为**草稿**，不写入正式记忆库
3. **审查**：六维审稿 + 连贯性 Lint + 角色一致性检查，草稿隔离直到人工确认
4. **写后**：用户触发「提取记忆」时，`ingestChapter()` 保存带原文依据的章节快照并更新派生记忆。章节实体页写入为零。SAG2 在检索时按原文增量建索引。

## 上下文包优先级

```
用户指定 > 章节细纲 > 上一章结尾 > Canon 正史 > 人物状态 > 伏笔 > 最近摘要 > 正文片段 > 图谱 > SAG2 或基础检索
```

修改上下文逻辑时，保持 `SECTION_PRIORITY` 顺序，并考虑 token 预算二次裁剪。

## 代码分层

| 层级 | 路径 | 职责 |
|------|------|------|
| UI | `src/components/` | React 组件，不含核心业务 |
| 状态 | `src/stores/` | Zustand（wiki-store、review-store 等） |
| 小说引擎 | `src/lib/novel/` | 记忆、上下文、摄取、审查、图谱、拆书 |
| 通用工具 | `src/lib/` | LLM 客户端、搜索、持久化 |
| 后端 | `src-tauri/` | 文件系统、SAG2 全文索引、进程 |

小说相关逻辑优先放 `src/lib/novel/`，通过 `mod.ts` 导出；不要散落在 UI 组件里。

## 文档放置

功能分支说明、开发备忘、设计笔记一律写在 `docs/`，不要新建到仓库根目录。

- 分支说明命名：`docs/<分支名>-分支说明.md`
- 已有同类文件只改 `docs/` 里的副本，不要在根目录再写一份
- `scripts/dev/notes/` 只留给脚本侧临时笔记，新的分支说明不要往那里放

## 数据与隔离原则

- 本地存储：项目目录 = Markdown（章节正文）+ JSON（快照/状态）+ SQLite（SAG2 全文索引）
- **草稿隔离**。只有用户显式触发的流程可以提取草稿。写作上下文的历史记忆以此前允许 AI 读取的正式章节为准。
- 角色认知（knows / does_not_know）必须在校验和上下文中保持一致
- 新版图谱关系取自可读章节中有原文依据的关系记忆。

## 外部 Agent（MCP）

MCP 把写作对话、停止生成、保存文档、修改标题、提取记忆和章节排版暴露给本机 Agent。`extract_memory` 提取草稿需显式传入 `allowDraft: true`，排版由 `format_chapter` 处理。`skills/qmai-mcp` 使用自己的 `metadata.version`，启动时只按这个版本更新 Agent skills 目录里的同名副本。

## 改动时的检查清单

- 是否破坏草稿隔离？
- 是否影响上下文包优先级或 token 预算？
- 用户触发「提取记忆」时是否正确保存快照并刷新派生记忆？
- 新增 LLM 调用是否走 `resolveNovelModel()` / `resolveReviewModel()`？
- UI 改动是否只需调 store，而非复制业务逻辑？

## Cursor Cloud specific instructions

标准命令见 `README.md`（`## 本地开发`）与 `package.json` 的 `scripts`。以下是云端环境非显而易见的注意事项：

- **运行完整应用**：`pnpm run tauri dev`（Vite 固定端口 1420 + Rust 桌面窗口）。云 VM 已有虚拟显示 `DISPLAY=:1`，GUI 可正常弹出；软件渲染下 `libEGL ... DRI3` 警告可忽略。
- **Rust 工具链**：使用与 CI 一致的 stable 工具链。后端通过 Cargo 编译内置 SQLite 和 SAG2 评分扩展。
- **系统依赖**：Tauri Linux 构建需 `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`。
- **Node**：最低 `24.22.1`（2026-10-21 安全发布，见 `package.json` 的 `engines`）。`.nvmrc` 是 `24.22.1`，CI 用 `>=24.22.1 <25`。`/exec-daemon/node` 的 v22 低于这条线，不要用它跑安装、测试或构建。
- **新建项目目录**：这是面向 Windows 的应用，新建对话框默认目录是 `D:\QM-BOOK`，在 Linux 上无效且不会真正落盘。要在 Linux 上创建可持久化的项目，请在“小说目录”输入框清空后手动填入有效路径（如 `/home/ubuntu/QM-BOOK`）再点“创建”。应用数据存于 `~/.local/share/com.qingmuai.writer/`。
- **LLM 密钥**：启动应用、跑 `test:mocks`、构建都不需要密钥。生成/摄取/审查/拆书等功能才需要 LLM——在“设置”里配置，或设置 `VITE_QMAI_LLM_API_KEY` + `VITE_QMAI_LLM_ENDPOINT` + `VITE_QMAI_LLM_MODEL`（三者需同时提供）。`pnpm run test:llm` 属于真实 LLM 测试，需要密钥，默认被 `test:mocks` 排除。
