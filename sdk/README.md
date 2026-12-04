# QMAI 插件 SDK

`sdk/` 为本地开发 QMAI 插件提供脚手架、清单校验器和零依赖运行时助手，用于封装 MCP stdio 协议、Provider 鉴权与 SSE 流式响应，以及 `plugin.json` 的本地预检。

- 新手上手步骤见[插件开发入门](../docs/plugins/getting-started.md)。
- 协议细节、Provider 完整接口和发布前自测清单见[插件作者指南](../docs/plugins/authoring-guide.md)。

---

## 使用前提

1. **仅限本地开发期使用**：QMAI 宿主不执行 `npm install` 或任何构建脚本，最终交付给用户的必须是可直接运行的插件目录。
2. **零外部依赖**：仅使用 Node.js 内置模块，无需安装依赖或联网，便于控制插件体积（安装包上限为压缩 8MB / 解压 64MB）。
3. **运行时助手随插件分发**：
   - 使用 `create.mjs` 生成 `with-tools` 模板时，会自动将 `sdk/runtime/qmai-plugin.mjs` 复制到目标插件目录。
   - 开发 Provider 插件时，同样需要将 `sdk/runtime/qmai-provider.mjs` 复制到插件目录。
   - 升级 SDK 后如需同步，重新覆盖插件目录中的对应 `.mjs` 文件即可。

---

## CLI 命令

以下命令在仓库根目录执行（需 Node.js 环境）：

```sh
# 1. 生成插件骨架（目标目录须为空或不存在）
node sdk/create.mjs <目标目录> --template content-only|with-tools [--id <id>] [--name <名称>]

# 2. 本地校验清单、内容包与提示词变量（安装进 QMAI 前建议先执行）
node sdk/validate.mjs <插件目录> [<插件目录> ...]

# 3. 运行 SDK 自测
node --test "sdk/test/*.test.mjs"
```

`validate.mjs` 退出码：`0` 表示通过（允许存在 warning 或提示），`1` 表示存在 error，`2` 表示命令行用法错误，可直接接入 CI。

---

## 两种模板与最小示例

### 纯声明式插件（`content-only`）

纯声明式插件不包含 `runtime`，宿主不会为其启动任何子进程。目录中核心文件为 `plugin.json` 和内容包 JSON，完整模板见 [`templates/content-only/`](templates/content-only/)。

`plugin.json` 示例：

```jsonc
{
  "schema": 3,
  "id": "hello-content",
  "name": "你好内容包",
  "version": "1.0.0",
  "description": "两条开局灵感 + 一个生成书名的按钮",
  "kind": ["declarative"],
  "slots": ["chapter-toolbar", "inspiration-browser"],
  "requiresSlot": { "chapter-toolbar": 1 },
  "contributes": {
    "contentPacks": [{
      "id": "starters",
      "title": "开局灵感",
      "file": "content/items.json",
      "actions": [{ "kind": "insert-at-cursor", "label": "插入正文" }]
    }],
    "actions": [{
      "id": "make-title",
      "title": "生成书名",
      "slot": "chapter-toolbar",
      "form": {
        "fields": [{ "key": "idea", "type": "textarea", "label": "灵感", "required": true }]
      },
      "prompt": {
        "system": "你是书名策划，只产出书名。",
        "user": "灵感：{{idea}}\n每行一个书名。"
      },
      "output": {
        "mode": "list",
        "targets": [{ "kind": "clipboard", "label": "复制" }]
      }
    }]
  },
  "permissions": []
}
```

内容包 `content/items.json` 示例：

```json
{
  "version": 1,
  "items": [
    {
      "id": "s001",
      "title": "最后一班地铁",
      "body": "末班车只有七个人，其中六个没有影子。",
      "tags": ["都市", "悬疑"]
    }
  ]
}
```

> `output.targets[].kind` 合法值为 `project-field`、`insert-at-cursor`、`clipboard`、`chapter-note`；内容包条目动作额外支持 `run-action`。

### 工具插件（`with-tools`）

工具插件通过 MCP stdio 子进程运行。使用 `qmai-plugin.mjs` 暴露的 `definePlugin()` 编写工具处理函数，配合 `plugin.json`（见 [`templates/with-tools/plugin.json`](templates/with-tools/plugin.json)）和同目录 `package.json`（内容包含 `{"type": "module"}`，保证本地仓库内与安装到 QMAI 后均按 ESM 加载）。

`index.js` 示例：

```js
import { definePlugin } from "./qmai-plugin.mjs";

definePlugin({
  info: { id: "my-plugin", name: "我的工具插件", version: "1.0.0" },
  tools: {
    char_count: {
      description: "统计一段文本的汉字数。传整段文本进来，不要传文件路径。",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", description: "要统计的文本" } },
        required: ["text"],
      },
      async handler(args, ctx) {
        if (typeof args.text !== "string") {
          return { text: "缺少 text 参数：请把文本作为字符串放进 text。", isError: true };
        }
        ctx.log(`收到 ${args.text.length} 字符`);
        const han = (args.text.match(/\p{Script=Han}/gu) || []).length;
        return `汉字 ${han} 个`;
      },
    },
  },
});
```

#### `qmai-plugin.mjs` 运行时保障

- **协议与日志分离**：`stdout` 仅用于输出 JSON-RPC 协议帧；`ctx.log()` 一律写入 `stderr`，单条超过 8KB 自动截断，防止管道阻塞。请勿在插件代码中使用 `console.log()`。
- **Schema 原样透传**：`inputSchema` 原样上报给宿主与模型，SDK 不做隐式补全；修改参数时需同步更新清单中的 `contributes.tools[].parameters`。
- **工具级错误封装**：`handler` 返回 `{ text, isError: true }` 或抛出异常时，SDK 会转为工具级 `isError: true` 结果（而非 JSON-RPC error）返回给模型，且进程不会退出。
- **生命周期清理**：环境变量（`pluginId`、`config`、`providerPort`、`providerToken`）仅在启动时读入 `ctx`，不落盘、不写临时文件；收到 `stdin` EOF 后立即 `exit(0)`。
- **模块格式一致**：运行时助手使用 `.mjs`，`with-tools` 模板同时附带声明 `{"type": "module"}` 的 `package.json`。

---

## Provider 插件助手（`qmai-provider.mjs`）

`qmai-provider.mjs` 封装了 Provider 的本地 HTTP 端点（仅绑定 `127.0.0.1`），自动处理 `/health` 免鉴权、`/v1/*` 与 `/login/credential` 的常量时间 Bearer 校验、`/v1/models` 的 `_qmai` 能力字段包装、SSE 的 `usage` 与 `data: [DONE]` 结束帧（也支持上游 SSE 透传），以及客户端断开时的 `AbortSignal`。

启动时必须由宿主注入 `QMAI_PROVIDER_PORT` 与 `QMAI_PROVIDER_TOKEN`，缺少任意一项将直接 `exit(1)`。

### `models()` 与 `chat()`

```js
import { serveProvider } from "./qmai-provider.mjs";

serveProvider({
  id: "my-provider",
  async models() {
    // 必须如实填写窗口大小：缺少 maxInputTokens 会被宿主丢弃；虚高会导致上游请求报 400。
    return [
      {
        id: "my-model",
        name: "我的模型",
        maxInputTokens: 131072,
        maxOutputTokens: 8192,
        supportsToolCall: true,
      },
    ];
  },
  async chat(request, { onDelta, signal }) {
    // 用户点击「停止」时 signal 会立即 abort，请透传给上游请求以避免继续消耗额度。
    const response = await fetch("https://upstream.example/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request.raw, stream: false }),
      signal,
    });
    const data = await response.json();
    onDelta(data.choices[0].message.content);
    return { usage: { promptTokens: 10, completionTokens: 20 } };
  },
});
```

### 登录凭证回调 `onCredential()`

`plugin.json` 中 `contributes.providers[].authKind` 为必填项，决定模型卡片的登录交互方式（完整 HTTP 契约与界面行为见[插件作者指南](../docs/plugins/authoring-guide.md) §3.5）：

| `authKind` | 宿主侧交互 | 插件侧要求 |
| --- | --- | --- |
| `none` | 无登录入口 | 无需额外实现 |
| `browser-login` | 打开受控窗口加载 `settingsPagePath`（仅限 `authDomains`） | 提供设置页并声明 `authDomains` |
| `paste-token` | 密码输入框 + 保存 | 在 `serveProvider` 中实现 `onCredential` |
| `import-file` | 选择纯文本文件（≤1MB） | 在 `serveProvider` 中实现 `onCredential` |

在 SDK 中实现 `POST /login/credential` 只需提供 `onCredential` 回调：

```js
serveProvider({
  async models() { /* ... */ },
  async chat(req, ctx) { /* ... */ },
  async onCredential({ kind, value, filename }) {
    if (!value.startsWith("sk-")) {
      throw new Error("令牌应以 sk- 开头");
    }
    await saveToOwnDataDir(value);
    return { ok: true, message: "登录成功" };
  },
});
```

SDK 对 `onCredential` 的响应规则：

| 插件行为 / 请求情况 | SDK 响应 |
| --- | --- |
| 未提供 `onCredential` | `404 {"error":"该插件未实现 /login/credential"}` |
| 返回 `{ ok: true, message }` | `200`，原样透传（`message` 展示在卡片上） |
| 返回 `undefined` | `200 {"ok":true}` |
| 抛出异常 | `400 {"error": <error.message>}`（表达输入非法的正确方式） |
| 返回 `{ ok: false }` | 仍为 `200`（宿主按状态码视为成功，请改用抛错表达失败） |
| 令牌错误 / 非 POST 请求 | `401` / `405` |

安全与状态持久化说明：

- **禁止泄露凭据原文**：SDK 不会把 `value` 写入日志或错误响应（包括对非法 JSON 解析错误做脱敏处理）；插件自身的 `onCredential` 也不要将 `value` 拼入 `throw` 文案或 `stderr`。
- **自行持久化登录态**：宿主既不会保存和回填用户输入，也不会在重启后重新发送凭据。请将凭据持久化到插件自有数据目录并在 `/health` 中如实反映登录状态；如需在界面展示已登录信息，可同时声明 `settingsPagePath`。

---

## `validate.mjs` 校验范围

校验规则与宿主代码逐条对齐，权威来源按优先级为：

1. [`src-tauri/src/plugins/manifest.rs`](../src-tauri/src/plugins/manifest.rs)：清单字段白名单（`deny_unknown_fields`）、`id` / 三段 SemVer `version`、插槽、钩子事件与 `runtime` 规则。
2. [`src-tauri/src/plugins/content.rs`](../src-tauri/src/plugins/content.rs)：内容包格式（`version` 必须为数字 `1`、条目必填字段、单包 5MB / 5000 条上限）。
3. [`src/lib/plugins/declarative/`](../src/lib/plugins/declarative/)：前端白名单（输出目标 `kind`、表单字段类型、提示词变量命名空间）。

校验项包括：未知字段（附候选字段名）、`schema` 版本与 v3 字段兼容性、`runtime` 配置与 `entry` 路径边界、权限 / `inject` / Provider ID 白名单、工具名与重名、内容包文件与条数限制、`action` 插槽与提示词变量可用性、输出目标 `kind`、钩子事件及同优先级冲突、插槽版本、`preview` 与实际声明的一致性。

与宿主的两处刻意差异：

- **一次报全错误**：宿主校验命中首个错误即返回；`validate.mjs` 会一次列出所有错误，方便本地集中修改。
- **收紧输出目标校验**：宿主对非法 `output.targets[].kind` 仅静默丢弃对应按钮；`validate.mjs` 将其判为 error，避免配置静默失效。

---

## 目录结构

```text
sdk/
├── README.md                        # 本文件
├── create.mjs                       # 插件脚手架 CLI
├── validate.mjs                     # 插件清单与内容包校验 CLI（导出 validateDirectory）
├── runtime/
│   ├── qmai-plugin.mjs              # Tier 2 运行时助手（MCP stdio）
│   ├── qmai-plugin.d.ts
│   ├── qmai-provider.mjs            # Provider HTTP 端点助手
│   └── qmai-provider.d.ts
├── templates/
│   ├── content-only/                # 纯声明式插件模板
│   └── with-tools/                  # 工具插件模板
└── test/                            # node:test 单元测试（零依赖）
```
