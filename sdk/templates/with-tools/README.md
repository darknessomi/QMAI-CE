# 我的工具插件

Tier 2 工具插件：通过 MCP stdio 子进程为 AI 增加可调用工具。宿主使用 `node index.js` 启动进程，`stdout` 仅用于协议帧，日志走 `stderr`。

## 目录结构

```text
plugin.json        # 清单（安装契约）
index.js           # 插件入口：仅编写工具实现
qmai-plugin.mjs    # SDK 运行时助手（随插件目录分发）
package.json       # 声明 {"type": "module"}，保证模块格式一致
README.md
```

本插件**零外部依赖**，无需 `npm install` 或构建步骤。`package.json` 不含依赖与脚本，仅用于显式声明 `"type": "module"`，避免本地仓库内与安装到 QMAI 后因向上查找 `package.json` 导致 CJS / ESM 判定不一致。

## 修改要点

1. **修改插件与工具说明**：更新 `plugin.json` 的 `name` / `description`；`contributes.tools[0].description` 是给模型看的，应写清何时调用以及传入什么参数。
2. **实现工具逻辑**：编辑 `index.js` 中的 `tools.<工具名>.handler(args, ctx)`。返回字符串作为结果文本；参数或业务错误返回 `{ text, isError: true }`，让模型看到原因并重试；调试日志统一调用 `ctx.log()`。
3. **同步参数声明**：`plugin.json` 的 `contributes.tools[].parameters` 用于安装前预览，运行期以 `tools/list` 返回的 `inputSchema` 为准，修改时需两处同步。

## 本地验证（无需启动 QMAI）

```sh
# 1. 校验清单
node <SDK>/validate.mjs .

# 2. 直接测试工具调用
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"my_tool","arguments":{"text":"abc"}}}' | node index.js
```

预期返回一行 JSON，其中 `result.content[0].text` 为 `字符数：3`。

## 安装到 QMAI

打开「插件 → 添加插件 → 本地目录」，选中本目录完成安装，再到「已安装」列表中启用。随后在写作对话中选择支持工具调用的模型，询问「你现在有哪些工具」即可验证。
