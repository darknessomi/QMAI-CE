# QMAI 在未配置 jEV 时使用 SAG2

核对范围为 QMAI 本地工作树，基线提交为 `993bb588b8`，包括当时尚未提交的变更。目标是用户无需另外配置 jEV，已有主 Agent 模型就能用它完成 SAG2 的多轮证据评分，沿用现有原文索引和出处定位。

## 当前行为

| 入口 | 未配置 jEV 时的行为 |
| --- | --- |
| 项目搜索 | `searchWiki` 使用本地 Markdown 关键词检索。小说搜索还可使用图谱、近期章节和正史等来源。书内搜索页独立的「定稿原文查证」按关键词扫描指定章号范围内的定稿正文，同样无需 jEV。 [通用搜索](../src/lib/search.ts#L168-L213) · [小说混合搜索](../src/lib/novel/search-adapter.ts#L67-L138) · [搜索页分支](../src/components/search/search-view.tsx#L204-L234) · [查证入口](../src/components/search/search-view.tsx#L306-L317) |
| 小说写作上下文 | `buildContextPack` 会调用 `sag_scope_fingerprint` 校验可读资料，随后从基础来源组装上下文。没有已保存的 jEV 配置或读取错误时，该入口不会调用 `sag_search`。MCP 写作也复用该入口。 [上下文入口](../src/lib/novel/context-engine.ts#L148-L208) · [范围校验](../src/lib/sag-search.ts#L84-L107) · [MCP 写作](../src/lib/mcp/writing-conversation.ts#L128-L137) |
| 普通知识库问答 | `projectAnswerEvidence` 提前返回空字符串，发送给主 Agent 的消息仍可正常生成，但这一入口不自动补入检索引文。Agent 的 `search_chapters` 工具另有关键词和定稿原文查证路径。 [自动引文](../src/lib/project-answer-evidence.ts#L5-L28) · [对话入口](../src/components/chat/chat-panel.tsx#L2019-L2030) · [章节工具](../src/lib/agent/tools/search-chapters.ts#L35-L105) |
| 写作意图与联网补搜 | 意图识别已有普通大模型回退，界面及 MCP 分别传入本轮的 `agentConfig.llmConfig` 与 `ctx.agentLlm`。判断实体是否需要外部核实时也有普通模型回退，使用章节工作流传入的模型，并由网页搜索配置独立控制是否发起补搜。 [意图分类](../src/lib/novel/task-intent-classifier.ts#L86-L145) · [界面](../src/components/chat/chat-panel.tsx#L1707-L1714) · [MCP](../src/lib/mcp/writing-conversation.ts#L91-L105) · [工作流模型](../src/lib/novel/deep-chapter-generation.ts#L2793-L2813) · [联网补搜开关](../src/lib/novel/writing-entity-web-search.ts#L526-L538) · [联网判定](../src/lib/novel/writing-entity-web-search.ts#L683-L753) |
| 实体目录维护 | 调研时的工作树仍逐项扫描历史实体。提交 `1d775a65` 已将该入口改为在本地压缩、校验和恢复整个实体目录，模型调用为零。 [维护入口](../src/components/settings/sections/historical-entity-cleanup-tool.tsx) · [ZIP 归档与恢复](../src-tauri/src/commands/entity_archive.rs) |

jEV 凭据保存在本机应用数据目录，当前接入按应用生效。配置缺失时，界面及搜索分支走基础检索。配置读取失败是独立状态。搜索会报错，写作会保留章纲等上下文并提示本轮原文检索失败。现有测试还明确覆盖了已配置但服务失败时不调用基础小说检索的行为。 [凭据存储](../src-tauri/src/secret_store.rs#L80-L115) · [前端配置读取](../src/lib/jev-config.ts#L6-L15) · [失败重试与状态测试](../src/lib/novel/context-engine.retrieval.spec.ts#L130-L165)

## SAG2 的本地召回与外部裁决

前端的 `sagSearchFiles` 要求有 jEV 配置才调用 Tauri。Rust 的 `sag_search` 也要求传入 `Config`，为非空语料创建 `jev::Judge`，然后将 `Judge::score` 注入 `retrieve`。只删前端配置判断，仍无法调用现有命令完成检索。 [前端调用](../src/lib/sag-search.ts#L30-L55) · [Rust 命令](../src-tauri/src/commands/sag/mod.rs#L116-L170)

- **本地召回。** Rust 用 SQLite FTS5 和 `sag_bm25` 对正文片段做初次召回，按文件哈希增量更新索引，内部保留片段和原文的字节位置。最终引文由 Rust 核对路径及文件哈希后逐字截取，并从原文计算起止行号。这些步骤可独立复用。 [索引结构](../src-tauri/src/commands/sag/store.rs#L16-L26) · [增量索引](../src-tauri/src/commands/sag/store.rs#L428-L554) · [本地排序](../src-tauri/src/commands/sag/store.rs#L700-L739) · [逐字引文](../src-tauri/src/commands/sag/store.rs#L565-L650)
- **外部裁决。** Rust 以问题、候选原文和已有证据为输入，要求每个候选返回命名、范围为 0–1 的分数，校验数量和标识。JEV 使用 `/systemone` 等决策端点，返回 `noul`。QMAI 的官方 OpenAI 分支调用 `/v1/decisions` 获取 `predicate`，再转换为同一内部格式。接入普通聊天模型需要为该接口契约增加适配。 [TypeSafe 决策类型](https://docs.typesafe.ai/introduction) · [请求与验证](../src-tauri/src/commands/sag/jev.rs#L12-L74) · [端点解析](../src-tauri/src/commands/sag/jev.rs#L181-L215) · [评分批次](../src-tauri/src/commands/sag/jev.rs#L96-L160) · [候选复核及评分](../src-tauri/src/commands/sag/jev.rs#L298-L338)
- **评分决定扩展。** 默认每轮最多召回 50 个候选，选择 10 个种子，首轮之后最多扩展两轮。模型分数决定下一轮用哪些种子扩展，也参与最终排序。普通模型只重排最后几条引文，无法覆盖这部分行为。 [参数与评分回调](../src-tauri/src/commands/sag/retrieval.rs#L185-L246) · [扩展召回](../src-tauri/src/commands/sag/retrieval.rs#L251-L285) · [排序和下一轮种子](../src-tauri/src/commands/sag/retrieval.rs#L313-L359)

## 最小改造路径

- **jEV 留空时自动复用主 Agent 模型。** 已配置 jEV 时继续由 jEV 评分。两者都未配置时使用基础检索。给 Rust 的评分回调增加普通模型适配，保留本地索引、多轮扩展和原文定位。会话传入实际使用的模型，自主模式使用聊天框选中的写作模型，标准与严格模式优先使用默认模型。MCP 自主模式下若显式指定模型，使用已解析的 `ctx.agentLlm`。独立搜索页按当前项目和模式解析同一配置。评分采用独立的 `streamChat` 请求，关闭工具和用户记忆，逐批返回候选 ID 和分数，校验候选完整性、类型和分数范围。同步项目搜索、写作上下文、知识库问答、设置及引导。 [模式选择](../src/lib/novel/model-resolver.ts#L268-L288) · [MCP 模型解析](../src/lib/mcp/writing-parameters.ts#L46-L64) · [模型请求入口](../src/lib/llm-client.ts#L487-L502) · [插件鉴权](../src/lib/llm-providers.ts#L1635-L1654) · [CLI 与自定义传输](../src/lib/llm-providers.ts#L1777-L1812) · [Rust 回调](../src-tauri/src/commands/sag/retrieval.rs#L203-L215) · [设置说明](../src/components/uitest/models/jev-model.tsx#L56-L67) · [新手引导](../src/lib/guide/guide-steps.ts#L236-L264)
- **独立方案：无模型时使用 SAG 本地单轮召回。** 显式复用 Rust 的文件范围、首轮 FTS 候选和原文定位，按本地召回顺序返回，或提供显式本地排序分数。当前候选的 `score` 初始为零，原样传回候选无法给多轮扩展提供有效的种子评分。这条路径能缓解基础搜索丢失章节行号的问题，召回质量取决于本地词法与链接。 [首轮召回](../src-tauri/src/commands/sag/retrieval.rs#L222-L264) · [候选分数与顺序](../src-tauri/src/commands/sag/store.rs#L700-L739)

需要验证的边界如下。

- **资料范围与变更。** 保留 `ai_exclude`、写作章号上界、历史来源约束以及紧邻上一章草稿的现有例外。模型评分时，沿用发请求前的文件版本复核和返回引文前的原文复核。降级时沿用已校验的范围，用户取消时终止检索和评分。 [章号和禁读过滤](../src-tauri/src/commands/sag/store.rs#L185-L237) · [写作检索的正文范围](../src-tauri/src/commands/sag/store.rs#L320-L348) · [评分前复核](../src-tauri/src/commands/sag/jev.rs#L298-L312) · [引文复核](../src-tauri/src/commands/sag/store.rs#L565-L650)
- **主模型调用成本与数据范围。** 首轮与扩展轮可以分别拆成多个批次。启用代裁决后，主模型服务会收到候选片段及已有证据，数据量多于最终正文提示词中的少数引文。应按所选模型的上下文窗口控制批次、限制响应长度、保留取消和超时，并用代表性中文长篇测命中、出处准确率、延迟和费用。普通模型的自报分数暂只适合用于排序。 [现有分批](../src-tauri/src/commands/sag/jev.rs#L96-L160) · [取消、超时及响应上限](../src-tauri/src/commands/sag/jev.rs#L205-L208) · [服务调用](../src-tauri/src/commands/sag/jev.rs#L244-L295)
- **证据复用与失败提示。** 上下文目前以项目、章号、资料指纹、提纲和 jEV 地址及模型等字段作为缓存键。引入新模式后须把检索模式和有效评分模型纳入复用判断。区分零命中、评分失败后得到本地结果、源文件变更及主动取消，避免下游使用失效证据。 [上下文证据缓存](../src/lib/novel/context-engine.ts#L183-L208) · [零命中和失败测试](../src/lib/novel/context-engine.retrieval.spec.ts#L130-L165)

## 验证

本次核对运行了 9 个现有 Vitest 文件，89 项通过。1 项接入实际项目的 jEV 写作用例因未提供测试项目而跳过。用例覆盖搜索、问答、写作识别、补搜判断以及写作上下文。此次未调用真实付费模型，改造尚未实现，模型代裁决的召回质量与开销尚未实测。 [无 jEV 的写作回归](../src/lib/mcp/writing-sag.integration.spec.ts#L144-L177) · [真实项目用例的跳过条件](../src/components/chat/chat-panel.sag.spec.tsx#L184-L188)
