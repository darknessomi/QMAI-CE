# 我的内容插件

纯声明式（Tier 1）QMAI 插件：**不含任何可执行代码**。宿主读取清单与内容包，自行渲染表单、调用模型并按 `output.targets` 写回结果。

## 目录结构

```text
plugin.json            # 清单（唯一必需文件）
content/items.json     # 内容包（灵感素材示例）
```

## 修改要点

1. **修改插件信息**：更新 `plugin.json` 中的 `name` 与 `description`。
2. **替换内容包**：编辑 `content/items.json`。`version` 必须为数字 `1`；每条需提供非空的 `id`（包内唯一）、`title`、`body`，`tags` 可选；单包上限 5MB / 5000 条。
3. **调整提示词**：`contributes.actions[0].prompt` 中，`{{config.style}}` 读取 `configSchema` 配置值，`{{idea}}` / `{{count}}` 读取表单字段；若引用 `{{project.*}}`、`{{chapter.*}}` 或 `{{selection}}`，必须在 `permissions` 中声明 `fs:project-read`。

## 本地校验

```sh
node <SDK>/validate.mjs .
```

该命令会在安装进 QMAI 前一次列出所有清单、内容包与提示词变量错误。

## 安装到 QMAI

打开「插件 → 添加插件 → 本地目录」，选中本目录完成安装，再到「已安装」列表中启用。纯声明式插件不会启动任何进程，`processState` 恒为 `declarative`。
