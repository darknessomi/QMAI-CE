# 提示词编写说明

声明式插件的业务逻辑集中在提示词中。修改 `plugin.json` 内的 `prompt` 字段并重新安装插件目录即可生效，无需编写代码或重新构建。

## 提示词位置

当前宿主只读取 `plugin.json` 中的内联 `prompt` 字符串，不会自动加载 `prompts/` 目录下的 `.md` 文件。可以在此目录保存草稿，但最终文本必须写回 `plugin.json`：

```jsonc
"contributes": {
  "actions": [
    {
      "id": "generate-titles",
      "prompt": {
        "system": "你是中文网文的资深书名策划……",
        "user": "书名风格：{{config.titleStyle}}\n核心灵感：{{idea}}……"
      }
    }
  ]
}
```

## `system` 与 `user` 分工

| 字段 | 建议内容 | 避免内容 |
| --- | --- | --- |
| `prompt.system` | 角色定位、专业约束、输出范围限制 | 本次具体的输入变量与动态任务 |
| `prompt.user` | 模板变量（`{{idea}}`）、输出格式、条数与反面约束 | 重复 `system` 的角色设定 |

## 变量插值规则

| 写法 | 来源 | 所需权限 |
| --- | --- | --- |
| `{{idea}}` | 表单字段（`form.fields[].key`） | 无 |
| `{{config.titleStyle}}` | `configSchema` 对应的用户配置 | 无 |
| `{{project.bookTitle}}` | 当前项目信息 | `fs:project-read` |
| `{{chapter.title}}` / `{{chapter.text}}` | 当前打开的章节标题 / 正文 | `fs:project-read` |
| `{{selection}}` | 编辑器当前选区 | `fs:project-read` |

规则细节（与 `src/lib/plugins/declarative/interpolate.ts` 一致）：

- 变量名**区分大小写**；未命中变量会被替换为空串，并在调试信息中记录为 `missing`（可用 `node sdk/validate.mjs` 提前检查）。
- 数组值以顿号连接（例如 `{{project.bookTags}}` → `玄幻、修仙`）。
- 使用 `\{{idea}}` 可转义输出字面量 `{{idea}}`。
- 只要动作引用了 `{{project.*}}`、`{{chapter.*}}` 或 `{{selection}}`，插件就必须声明 `fs:project-read`，否则会在校验阶段被拒绝。
- 数值型字段（如 `{{count}}`）插值后会转为字符串。

## 输出格式与 `output.mode`

`output.mode` 决定宿主如何解析模型输出（解析失败时会降级为原文展示，不会报错中断）：

| `mode` | 提示词建议 | 本示例用法 |
| --- | --- | --- |
| `list` | 明确要求每行一条、不要编号和额外解释 | 书名、标签 |
| `text` | 直接输出正文，不要寒暄或开场白 | 人设 |
| `json` | 仅输出合法 JSON，不包裹 Markdown 代码块 | 未使用 |

## 编写与验证建议

1. 角色具体、约束可检查（字数、条数、每行一条）、附上反面例子，整体保持在 3–8 行。
2. 在插件设置页修改配置项，确认 `{{config.*}}` 插值生效。
3. 运行动作验证输出解析：若 `list` 模式出现降级为原文，说明模型未严格遵循格式，需加强 `user` 中的格式约束。
