# 脑洞生成器（idea-generator）

一个**纯声明式（Tier 1）插件**示例：不包含 `index.js`、不启动子进程，整个插件仅由 `plugin.json` 和灵感内容包组成。表单渲染、模型调用和输出写回均由宿主完成。

包含的能力：

- **生成书名**（章节页工具栏）：根据一句话灵感生成 5 个书名候选，支持「设为书名」写回项目
- **生成标签**（章节页工具栏）：按题材与灵感生成 3–8 个标签候选
- **生成人设**（大纲页工具栏）：按角色定位与颗粒度生成人物设定
- **灵感包**（右侧栏灵感库）：30 条网文开局钩子，按题材分类，支持检索、插入正文或联动生成书名

## 目录结构

```text
idea-generator/
├── plugin.json                 # 插件清单：kind / slots / configSchema / actions / contentPacks
├── content/inspirations.json   # 灵感包数据（version + items）
├── prompts/README.md           # 提示词编写与插值说明
└── README.md
```

## 安装

### 本地目录安装

打开「插件 → 添加插件 → 本地目录」，选中本目录完成安装，再到「已安装」列表中启用。启用后不会启动任何子进程（进程状态为 `declarative`），界面中将出现：

- 章节编辑页工具栏：「生成书名」「生成标签」
- 大纲页工具栏：「生成人设」
- 右侧栏灵感库：「网文开局钩子 30 例」

### GitHub 安装

将 `plugin.json` 与 `content/` 放在公开 GitHub 仓库根目录，在「插件 → 添加插件」中输入仓库地址即可安装：

```text
https://github.com/<owner>/<repo>          # 默认 main
https://github.com/<owner>/<repo>@v1.0.0   # 指定 tag 或分支
```

## 示范的清单能力

| 清单字段 | 本示例用法 | 说明 |
| --- | --- | --- |
| `kind` | `["declarative"]` | 声明为纯声明式插件 |
| `runtime` | 省略 | 无 `runtime` 且无可执行贡献点时，宿主不启动子进程 |
| `slots` / `requiresSlot` | 3 个插槽，版本 `1` | 声明挂载位置与依赖的插槽 API 版本 |
| `configSchema` | `defaultCount` / `titleStyle` / `penName` | 宿主自动渲染插件设置表单，提示词通过 `{{config.*}}` 读取（敏感项可加 `"x-qmai-secret": true`） |
| `contributes.actions` | 3 个动作 | 覆盖 `list + chips` 与 `text + markdown` 输出形态，以及 `textarea` / `number` / `select` 字段类型 |
| `actions[].model` / `limits` | `minContextTokens`、`timeoutMs`、`maxOutputTokens` | 按动作分别限制最小上下文窗口、超时时间与输出预算 |
| `contributes.contentPacks` | 1 个内容包（30 条，`maxItems: 5000`） | 随包分发、离线可用，支持条目级 `insert-at-cursor` / `clipboard` / `run-action`（仅限调用同插件内动作） |
| `preview` | 3 个动作 + 1 个内容包（30 条） | 供插件中心在未启动插件时展示能力概览 |
| `permissions` | `["fs:project-read"]` | 仅因「生成人设」读取了 `{{chapter.title}}` 而声明；另两个动作无需任何权限 |

> 说明：当前宿主仅接通 `bookTitle` 的 `project-field` 写回通道；示例中声明的 `bookIntro`、`bookTags`、`protagonist` 目标在运行时会保持禁用，其余目标（如复制到剪贴板、插入正文）可正常使用。另外，表单字段默认值 `form.fields[].default` 目前仅支持常量字面量，不支持 `{{config.*}}` 插值。

## 改造成自己的插件

1. **修改身份信息**：更新 `plugin.json` 中的 `id`（小写字母/数字/连字符）、`name`、`description`、`version`（三段 SemVer）与 `author`。
2. **修改提示词**：编辑 `contributes.actions[].prompt.system` 与 `.user`（编写规则见 [prompts/README.md](prompts/README.md)）。
3. **修改配置项**：编辑 `configSchema.properties`，并在提示词中通过 `{{config.<键名>}}` 引用。
4. **替换内容包**：编辑 `content/inspirations.json` 中的 `items`（`id` 包内唯一），单包上限 5MB / 5000 条。
5. **选择插槽**：`slots` 与动作 `slot` 只能使用宿主白名单中的 5 个插槽：`chapter-toolbar`、`inspiration-browser`、`editor-context-menu`、`outline-toolbar`、`plugin-center`。
6. **最小权限**：仅当提示词引用 `{{project.*}}`、`{{chapter.*}}` 或 `{{selection}}` 时，才需要声明 `fs:project-read`。

修改后可通过 SDK 校验器预检：

```sh
node sdk/validate.mjs samples/plugins/idea-generator
```

### 示例：新增一个「生成简介」动作

在 `contributes.actions` 中追加一条记录即可（`id` 须在插件内唯一且匹配 `^[a-z][a-z0-9-]{0,31}$`）：

```json
{
  "id": "generate-intro",
  "title": "生成简介",
  "description": "把灵感扩写成 100 字以内的书籍简介",
  "slot": "chapter-toolbar",
  "form": {
    "fields": [
      { "key": "idea", "type": "textarea", "label": "你的灵感", "required": true, "rows": 3, "maxLength": 500 },
      {
        "key": "tone",
        "type": "select",
        "label": "语气",
        "options": [
          { "value": "悬念", "label": "悬念" },
          { "value": "热血", "label": "热血" }
        ]
      }
    ]
  },
  "prompt": {
    "system": "你是中文网文的简介编辑，只写简介，不写正文、不写标题。",
    "user": "核心灵感：{{idea}}\n语气：{{tone}}\n\n要求：\n1. 100 字以内，一段话，不分点\n2. 第一句留一个钩子，最后一句不要剧透谜底\n3. 不要写「本书讲述」「一个关于」这类套话"
  },
  "output": {
    "mode": "text",
    "presentation": "plain",
    "targets": [
      { "kind": "clipboard", "label": "复制" }
    ]
  },
  "limits": { "timeoutMs": 60000, "maxOutputTokens": 400 }
}
```

## 适用边界

- 仅当动作引用项目/章节上下文时才会请求 `fs:project-read`；本示例中只有「生成人设」读取了当前章节标题。
- 声明式插件不支持多轮工具调用、条件分支或外部接口访问；需要这些能力时请开发 Tier 2 工具插件，参见 [chapter-metrics](../chapter-metrics/README.md) 与 [SDK 文档](../../../sdk/README.md)。
- 灵感包随插件目录离线分发，不需要任何网络权限。
