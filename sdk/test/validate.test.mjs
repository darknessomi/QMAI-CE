// `sdk/validate.mjs` 的测试：真实样例必须过，故意写坏的插件必须**精确**报出来。
//
// 这里刻意同时用两种调用方式：
//   - 走 CLI（spawn）：验收"退出码"这个契约 —— 作者与 CI 只认退出码；
//   - 直接 import `validateDirectory`：断言具体文案，不用解析 stdout。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { main, validateDirectory } from "../validate.mjs";

const VALIDATE_ENTRY = fileURLToPath(new URL("../validate.mjs", import.meta.url));
const SAMPLES = fileURLToPath(new URL("../../samples/plugins/", import.meta.url));

function runCli(target) {
  const result = spawnSync(process.execPath, [VALIDATE_ENTRY, target], { encoding: "utf8" });
  return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

function makePluginDir(manifest, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "qmai-validate-"));
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2), "utf8");
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(dir, relativePath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content, null, 2), "utf8");
  }
  return dir;
}

function validateFixture(t, fields, files) {
  const dir = makePluginDir({
    schema: 3,
    id: "fixture-plugin",
    name: "测试插件",
    version: "1.0.0",
    ...fields,
  }, files);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return validateDirectory(dir);
}

test("读取清单时区分 JSON 语法错误和顶层类型错误", async (t) => {
  for (const [contents, error] of [
    ["{", /plugin\.json 不是合法 JSON/],
    ["[]", /plugin\.json 顶层必须是对象/],
  ]) {
    await t.test(contents, (subtest) => {
      const result = validateFixture(subtest, {}, { "plugin.json": contents });
      assert.equal(result.ok, false);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], error);
    });
  }
});

test("CLI 无目录时提示用法，多个目录中有坏清单时返回失败", (t) => {
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  assert.equal(main(["--ignored"]), 2);
  assert.match(stderr.mock.calls[0].arguments[0], /用法：.*<插件目录>/);
  assert.equal(stdout.mock.callCount(), 0);

  const valid = makePluginDir({ schema: 3, id: "valid-plugin", name: "正常插件", version: "1.0.0" });
  const invalid = makePluginDir({ schema: 3, id: "BAD ID", name: "坏清单", version: "1.0.0" });
  t.after(() => {
    rmSync(valid, { recursive: true, force: true });
    rmSync(invalid, { recursive: true, force: true });
  });
  assert.equal(main([valid, invalid]), 1);
  const output = stdout.mock.calls.map(({ arguments: [value] }) => value).join("");
  assert.ok(output.indexOf(`=== ${valid} ===`) < output.indexOf(`=== ${invalid} ===`));
  assert.match(output, /校验通过/);
  assert.match(output, /"BAD ID" 不合法/);
});

test("内容包诊断区分重复 ID、目录、超限和损坏文件", (t) => {
  const result = validateFixture(t, {
    contributes: { contentPacks: [
      null,
      { id: "duplicate", title: "正常条目", file: "valid.json" },
      { id: "duplicate", title: "", slot: 4, maxItems: -1, actions: {}, file: "entries" },
      { id: "bad name", title: "坏文件名", file: "notes\\entries" },
      { id: "oversize", title: "体积限制", maxItems: 100_000, file: "large.json" },
      { id: "broken", title: "损坏文件", file: "broken.json" },
    ] },
  }, {
    "valid.json": { version: 1, items: [] },
    "entries/story.json": "{}",
    "large.json": " ".repeat(5 * 1024 * 1024 + 1),
    "broken.json": "{",
  });
  assert.equal(result.ok, false);
  for (const expected of [
    /contentPacks\[0\] 必须是对象/, /id = "duplicate" 重复/, /title 不能为空/,
    /slot 必须是字符串/, /maxItems 必须是非负整数/, /actions 必须是数组/,
    /file 不是文件：entries/, /id = "bad name" 不合法/, /file = .*不合法/,
    /large\.json 过大/, /broken\.json 不是合法 JSON/,
  ]) assert.ok(result.errors.some((error) => expected.test(error)), String(expected));
  assert.ok(result.warnings.some((warning) => /maxItems.*超过硬顶/.test(warning)));
});

test("同时报告动作表单、预处理和输出配置的问题", (t) => {
  const prompt = { system: "整理渡口资料", user: "根据指定格式归档" };
  const result = validateFixture(t, {
    contributes: { actions: [
      null,
      { id: "Invalid ID", title: "", slot: 4, form: { fields: "invalid" }, prompt: null },
      { id: "gather", title: "集合素材", prompt, form: { fields: [
        true, { type: "select", options: [] }, { key: "place" }, { key: "place" },
      ] }, prepare: [false, { var: "prepared" }], output: "text" },
      { id: "gather", title: "重名", prompt: { ...prompt, user: "" }, output: { mode: "text", targets: {} } },
      { id: "other", title: "整理", prompt, output: { targets: [true, { kind: "project-field", label: 5 }] } },
    ] },
  });
  assert.equal(result.ok, false);
  for (const expected of [
    /actions\[0\] 必须是对象/, /id = "Invalid ID" 不合法/, /slot 必须是字符串/,
    /form 必须是/, /prompt 必须提供/, /output 必须声明/, /output 必须是对象/,
    /id = "gather" 重复/, /prompt.user 不能为空/, /targets 必须是数组/,
    /targets\[0\] 必须是对象/, /label 必须是字符串/, /必须给 field/,
  ]) assert.ok(result.errors.some((error) => expected.test(error)), String(expected));
  for (const expected of [
    /title 为空/, /fields\[0\] 不是对象/, /缺少 key/, /没有 options/,
    /key = "place" 重复/, /prepare\[0\] 不是对象/, /prepare\[1\] 没有 tool/,
  ]) assert.ok(result.warnings.some((warning) => expected.test(warning)), String(expected));
});

test("清单诊断在一次检查中列出身份字段和 runtime 的独立错误", (t) => {
  const result = validateFixture(t, {
    schema: 4,
    id: "My Plugin",
    name: "章".repeat(65),
    author: "匿名",
    requires: [],
    kind: ["future-kind"],
    inject: ["host.unknown"],
    autoStart: "true",
    permissions: ["unknown:permission", "fs:project-write"],
    runtime: {
      type: "ruby",
      keepAlive: "true",
      args: [1],
      startTimeoutMs: 999,
    },
    contributes: { tools: [null, { name: "Run", parameters: [] }, { name: "run" }, { name: "run" }] },
  });

  assert.equal(result.ok, false);
  const errors = result.errors.join("\n");
  for (const diagnostic of [
    /schema = 4 不支持/, /id = "My Plugin" 不合法/, /name 太长（65 字符/,
    /author 必须是对象/, /requires 必须是对象/, /autoStart 必须是布尔值/,
    /inject 里的 "host.unknown" 不存在/, /permissions 里的 "unknown:permission" 不存在/,
    /runtime.type = "ruby" 不支持/, /runtime.entry 必须声明/, /runtime.keepAlive 必须是布尔值/,
    /runtime.args 必须是字符串数组/, /runtime.startTimeoutMs = 999 超出范围/,
    /tools\[0\] 必须是对象/, /tools\[1\].name = "Run" 不合法/,
    /tools\[1\].parameters 必须是对象/, /tools\[3\].name = "run" 重复/,
  ]) assert.match(errors, diagnostic);
  assert.match(result.warnings.join("\n"), /future-kind.*会被忽略/);
});

test("模型供应商声明必须兼容清单版本且 ID 不得冲突", (t) => {
  const result = validateFixture(t, {
    schema: 1,
    runtime: { type: "node", entry: "index.js" },
    contributes: {
      providers: [
        null,
        { id: "openai", name: "示例", authKind: "none" },
        { id: "Invalid ID", name: "", authKind: "manual" },
        { id: "fiction-model", name: "模型", authKind: "browser-login", authDomains: [], settingsPagePath: "login" },
        { id: "fiction-model", name: "模".repeat(65), authKind: "none", capabilities: ["unknown"] },
      ],
    },
  });

  assert.equal(result.ok, false);
  const errors = result.errors.join("\n");
  for (const diagnostic of [
    /schema 1 的清单不能声明 contributes.providers/, /没有 net:listen 权限/,
    /providers\[0\] 必须是对象/, /"openai" 与内置 provider 重名/,
    /providers\[2\].id = "Invalid ID" 不合法/, /providers\[2\].name 不能为空/,
    /authKind = "manual" 不合法/, /browser-login 时必须声明 authDomains/,
    /settingsPagePath = "login" 不合法/, /"fiction-model" 重复/,
    /providers\[4\].name 太长/, /capabilities 里的 "unknown" 不存在/,
  ]) assert.match(errors, diagnostic);
});

test("内容包报告缺失文件、错误文件结构和条数限制", (t) => {
  const result = validateFixture(t, {
    kind: ["declarative"],
    contributes: {
      contentPacks: [
        { id: "missing", title: "缺文件的包", file: "content/missing.json" },
        { id: "broken", title: "坏 JSON", file: "content/broken.json" },
        { id: "array", title: "顶层错误", file: "content/array.json" },
        { id: "no-items", title: "条目不是数组", file: "content/no-items.json" },
        { id: "limited", title: "只允许一条", file: "content/limited.json", maxItems: 1 },
      ],
    },
  }, {
    "content/broken.json": "{",
    "content/array.json": [],
    "content/no-items.json": { version: 1, items: null },
    "content/limited.json": { version: 1, items: [null, { id: "ready", title: "灵感", body: "正文", tags: [1] }] },
  });

  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 7);
  const errors = result.errors.join("\n");
  for (const diagnostic of [
    /文件不存在：content\/missing.json/, /broken.json 不是合法 JSON/,
    /array.json 顶层必须是对象/, /no-items.json 的 items 必须是数组/,
    /limited.json 条目数 2 超过上限 1/, /第 1 条必须是对象/, /第 2 条的 tags 必须是字符串数组/,
  ]) assert.match(errors, diagnostic);
});

test("配置、插槽版本和钩子的声明错误不会被静默忽略", (t) => {
  const result = validateFixture(t, {
    runtime: { type: "node", entry: "index.js" },
    contributes: {
      tools: [{ name: "transform" }],
      hooks: [
        null,
        { on: "afterSave", impl: "automatic" },
        { on: "afterLlmResponse", impl: "prompt", template: "", timeoutMs: 120001, gate: "true", priority: 0.5 },
        { on: "beforeLlmRequest", impl: "process" },
        { on: "afterPolish", impl: "process", tool: "external" },
      ],
    },
    slots: ["unknown"],
    requiresSlot: { "chapter-toolbar": 2, "outline-toolbar": 0, unknown: 1 },
    configSchema: { type: "array", properties: [] },
  });

  assert.equal(result.ok, false);
  const errors = result.errors.join("\n");
  for (const diagnostic of [
    /hooks\[0\] 必须是对象/, /"afterSave" 不是合法事件/, /impl = "automatic" 不合法/,
    /必须提供非空 template/, /timeoutMs = 120001 超出范围/, /gate 必须是布尔值/,
    /priority 必须是整数/, /必须提供非空 tool/, /slots 里的 "unknown" 不存在/,
    /requiresSlot.chapter-toolbar 需要插槽 API 版本 2/, /requiresSlot.outline-toolbar 必须是 ≥1 的整数/,
    /requiresSlot 里的 "unknown" 不存在/, /configSchema.properties 必须是对象/,
  ]) assert.match(errors, diagnostic);
  assert.match(result.warnings.join("\n"), /tool = "external" 不在 contributes.tools/);
  assert.match(result.warnings.join("\n"), /configSchema.type = "array"/);
});

test("动作可使用 prepare 产生的变量，预览出入仅提示", (t) => {
  const result = validateFixture(t, {
    kind: ["declarative"],
    configSchema: { type: "object", properties: { tone: { type: "string" } }, additionalProperties: false },
    contributes: {
      actions: [{
        id: "compose",
        title: "创作",
        form: { fields: [{ key: "genre", type: "select", optionsFrom: { tool: "list_genres" } }] },
        prepare: [{ tool: "prepare_material", var: "material" }],
        prompt: { system: "基调：{{config.tone}}", user: "基于{{material}}写作，题材{{genre}}" },
        output: { mode: "text", targets: [{ kind: "project-field", field: "bookTitle" }] },
      }],
      contentPacks: [{
        id: "starters",
        title: "开场",
        file: "content/starters.json",
        actions: [{ kind: "run-action", actionId: "compose" }],
      }],
    },
    preview: {
      actions: [{ id: "compose" }, { id: "removed" }],
      contentPacks: [{ id: "starters", count: 2 }, { id: "removed" }],
    },
  }, {
    "content/starters.json": { version: 1, items: [{ id: "start", title: "题目", body: "开场正文" }] },
  });

  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.equal(result.warnings.length, 3);
  const warnings = result.warnings.join("\n");
  assert.match(warnings, /preview.actions 里的 "removed" 不在 contributes.actions/);
  assert.match(warnings, /"starters" 写 count = 2，实际有 1 条/);
  assert.match(warnings, /preview.contentPacks 里的 "removed" 不在 contributes.contentPacks/);
});

test("动作输出区分可降级的选项和无法执行的目标", (t) => {
  const prompt = { system: "润色文章", user: "请给出建议" };
  const result = validateFixture(t, {
    kind: ["declarative"],
    contributes: {
      actions: [
        { id: "missing", title: "未配置输出", prompt },
        { id: "invalid", title: "输出格式错误", prompt, output: "text" },
        { id: "array", title: "目标格式错误", prompt, output: { targets: {} } },
        {
          id: "fallback", title: "输出降级", prompt,
          output: {
            mode: "rich",
            presentation: "cards",
            targets: [{ kind: "project-field" }, { kind: "project-field", field: "bookIntro" }],
          },
        },
      ],
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 4);
  const errors = result.errors.join("\n");
  assert.match(errors, /actions\[0\].output 必须声明/);
  assert.match(errors, /actions\[1\].output 必须是对象/);
  assert.match(errors, /actions\[2\].output.targets 必须是数组/);
  assert.match(errors, /targets\[0\].*必须给 field/);

  const warnings = result.warnings.join("\n");
  assert.match(warnings, /mode = "rich".*降级为 "text"/);
  assert.match(warnings, /presentation = "cards" 不认识/);
  assert.match(warnings, /field = "bookIntro" 目前没有写通道/);
});

test("畸形的清单段落分别报告，数字标签与不可识别的表单类型得到不同级别的诊断", (t) => {
  const broken = validateFixture(t, {
    name: " ", permissions: "fs:project-read", contributes: "actions",
    runtime: "node", requiresSlot: [], configSchema: [], preview: [],
  });
  assert.equal(broken.ok, false);
  for (const message of [
    "name 不能为空", "permissions 必须是字符串数组", "contributes 必须是对象",
    "runtime 必须是对象", "requiresSlot 必须是对象", "configSchema 必须是对象", "preview 必须是对象",
  ]) assert.ok(broken.errors.some(error => error.includes(message)), message);

  const malformed = validateFixture(t, {
    runtime: { entry: "/outside/plugin.js" },
    contributes: { actions: [{
      id: "edit", title: "编辑", form: { fields: [{ key: "tone", type: "dial" }] },
      prompt: { user: "示例输入", system: "示例说明" },
      output: { targets: [{ kind: "chapter-note", label: 1 }] },
    }] },
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.errors.join("\n"), /runtime.type 必须声明/);
  assert.match(malformed.errors.join("\n"), /runtime.entry.*必须是插件目录内的相对路径/);
  assert.match(malformed.errors.join("\n"), /label 必须是字符串/);
  assert.match(malformed.warnings.join("\n"), /"dial" 不认识，宿主会按 text 渲染/);
  assert.match(malformed.infos.join("\n"), /还没有章节备注的存储/);
});

test("预览工具和钩子能保留提示，内容包禁止引用其他插件的动作", (t) => {
  const report = validateFixture(t, {
    runtime: { type: "node", entry: "index.js" },
    contributes: {
      tools: [{ name: "fixture_read", description: "返回样本数据" }],
      hooks: [{ on: "beforeLlmRequest", impl: "prompt", template: "{{text}}{{project.name}}{{config.tone}}{{unknown}}" }],
      contentPacks: [{
        id: "examples", title: "样本", file: "examples.json",
        actions: [{ kind: "run-action" }, { kind: "run-action", actionId: "another-action" }],
      }],
    },
    preview: { tools: [{ name: "fixture_read" }, { name: "old_preview" }] },
  }, { "examples.json": { version: 1, items: [{ id: "sample", title: "渡口", body: "介绍渡船安排。" }] } });
  assert.equal(report.ok, false);
  assert.match(report.errors.join("\n"), /run-action，必须给 actionId/);
  assert.match(report.errors.join("\n"), /another-action.*不在本插件的 actions 里/);
  assert.match(report.warnings.join("\n"), /preview.tools 里的 "old_preview" 不在 contributes.tools/);
  const warnings = report.infos.filter(line => line.includes("钩子上下文的标准变量"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\{\{unknown\}\}/);
});

test("真实样例 idea-generator 通过（退出码 0）", () => {
  const dir = join(SAMPLES, "idea-generator");
  const cli = runCli(dir);
  assert.equal(cli.code, 0, cli.output);
  assert.match(cli.output, /plugin\.json 合法（schema 3）/);
  assert.match(cli.output, /内容包 content\/inspirations\.json：30 条/);

  const result = validateDirectory(dir);
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
});

test("真实样例 chapter-metrics 通过（退出码 0）", () => {
  const cli = runCli(join(SAMPLES, "chapter-metrics"));
  assert.equal(cli.code, 0, cli.output);
});

test("故意写坏的清单：坏 slot / 缺 fs:project-read / 未知 target kind / 重复 hook", () => {
  const dir = makePluginDir({
    schema: 3,
    id: "broken-plugin",
    name: "坏插件",
    version: "1.0",
    kind: ["declarative"],
    contributes: {
      actions: [
        {
          id: "gen",
          title: "生成",
          slot: "chapter-toolbar2",
          prompt: { system: "你是助手", user: "章节正文：{{chapter.text}}" },
          output: { mode: "list", targets: [{ kind: "write-file", label: "写文件" }] },
        },
      ],
      hooks: [
        { on: "afterLlmResponse", impl: "prompt", template: "改：{{text}}" },
        { on: "afterLlmResponse", impl: "prompt", template: "再改：{{text}}" },
      ],
    },
    permissions: [],
  });

  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    const messages = result.errors.join("\n");

    assert.match(messages, /version = "1\.0" 不合法/, "三段 SemVer");
    assert.match(messages, /actions\[0\]\.slot = "chapter-toolbar2" 不存在/);
    assert.match(messages, /chapter\.text.*fs:project-read/, "引用了章节数据却没声明项目读权限");
    assert.match(messages, /targets\[0\]\.kind = "write-file" 不存在/, "未知输出目标必须报错，不能静默丢弃");
    assert.match(messages, /同事件同 priority/, "同事件同 priority 无法确定顺序");

    const cli = runCli(dir);
    assert.equal(cli.code, 1, "有 error 必须退出码 1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schema 1 的清单声明 v3 字段 → 报错", () => {
  const dir = makePluginDir({
    schema: 1,
    id: "old-plugin",
    name: "老清单",
    version: "1.0.0",
    runtime: { type: "node", entry: "index.js" },
    contributes: {
      tools: [{ name: "my_tool", description: "", parameters: {} }],
      actions: [{ id: "a1", title: "动作", prompt: { system: "s", user: "u" }, output: { targets: [] } }],
    },
  });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /schema 1 的清单声明了 v3 字段/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("未知字段报错并列出候选（封闭契约）", () => {
  const dir = makePluginDir({
    schema: 3,
    id: "typo-plugin",
    name: "拼错字段",
    version: "1.0.0",
    runtimeX: { type: "node", entry: "index.js" },
    permissions: [],
  });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    const messages = result.errors.join("\n");
    assert.match(messages, /未知字段 "runtimeX"/);
    assert.match(messages, /该位置合法字段：schema \/ id \/ name/, "必须把候选列给作者");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Tier 2 贡献缺 runtime → 报错；有 runtime 但无 Tier 2 贡献 → 只警告", () => {
  const missing = makePluginDir({
    schema: 1,
    id: "no-runtime",
    name: "没有 runtime",
    version: "1.0.0",
    contributes: { tools: [{ name: "my_tool", description: "", parameters: {} }] },
  });
  const extra = makePluginDir({
    schema: 1,
    id: "extra-runtime",
    name: "多余的 runtime",
    version: "1.0.0",
    runtime: { type: "node", entry: "index.js" },
    contributes: {},
  });
  try {
    const missingResult = validateDirectory(missing);
    assert.equal(missingResult.ok, false);
    assert.match(missingResult.errors.join("\n"), /没有 runtime/);

    const extraResult = validateDirectory(extra);
    assert.equal(extraResult.ok, true, "只是警告，不该拒绝");
    assert.match(extraResult.warnings.join("\n"), /可以删掉 runtime/);
  } finally {
    rmSync(missing, { recursive: true, force: true });
    rmSync(extra, { recursive: true, force: true });
  }
});

test("内容包：version 必须是数字 1、条目缺字段、超条数上限都要报", () => {
  const dir = makePluginDir(
    {
      schema: 3,
      id: "bad-pack",
      name: "坏内容包",
      version: "1.0.0",
      kind: ["declarative"],
      contributes: {
        contentPacks: [
          { id: "p1", title: "包一", file: "content/a.json", maxItems: 2 },
          { id: "p2", title: "包二", file: "content/b.json" },
        ],
      },
      permissions: [],
    },
    {
      "content/a.json": { version: "1", items: [] },
      "content/b.json": {
        version: 1,
        items: [
          { id: "x1", title: "有标题", body: "有正文" },
          { id: "x1", title: "", body: "重复 id 且缺标题" },
        ],
      },
    },
  );
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    const messages = result.errors.join("\n");
    assert.match(messages, /content\/a\.json 的 version 必须是\*\*数字\*\* 1/);
    assert.match(messages, /id 重复：x1/);
    assert.match(messages, /缺少有效的 title/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 内容包的 slot：设计 §4.1 的示例就写了 `"slot": "inspiration-browser"`，宿主 `6734280b` 早已接受。
// 校验器拒它是最糟的一种不一致 —— 作者照文档写、用官方工具校验，却被判非法。
function makePackPlugin(slot) {
  const pack = { id: "webnovel-hooks", title: "网文开局钩子", file: "content/inspirations.json" };
  if (slot !== undefined) pack.slot = slot;
  return makePluginDir(
    {
      schema: 3,
      id: "pack-slot",
      name: "内容包插槽",
      version: "1.0.0",
      kind: ["declarative"],
      contributes: { contentPacks: [pack] },
      permissions: [],
    },
    { "content/inspirations.json": { version: 1, items: [{ id: "x1", title: "钩子", body: "正文" }] } },
  );
}

test("内容包：白名单内的 slot 必须放行（不再报未知字段）", () => {
  const dir = makePackPlugin("inspiration-browser");
  try {
    const result = validateDirectory(dir);
    const messages = result.errors.join("\n");
    assert.equal(result.ok, true, messages);
    assert.equal(result.errors.length, 0, messages);
    assert.doesNotMatch(messages, /未知字段 "slot"/, "slot 是已知字段，不能被 deny_unknown_fields 式的检查挡下");

    const cli = runCli(dir);
    assert.equal(cli.code, 0, cli.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内容包：不存在的 slot 报错且列出合法插槽（退出码 1）", () => {
  const dir = makePackPlugin("foo");
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    assert.match(
      result.errors.join("\n"),
      /contributes\.contentPacks\[0\]\.slot = "foo" 不存在（合法插槽：chapter-toolbar \/ inspiration-browser \/ /,
    );

    const cli = runCli(dir);
    assert.equal(cli.code, 1, "有 error 必须退出码 1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内容包：slot 空串按非法处理（内容包没有「不挂插槽」这个状态）", () => {
  const dir = makePackPlugin("");
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false, "宿主 6734280b 对内容包空 slot 直接判错，校验器必须一致");
    assert.match(result.errors.join("\n"), /contributes\.contentPacks\[0\]\.slot = "" 不存在（合法插槽：/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("提示词引用了不存在的变量 → 报错（运行时会被静默替换成空串）", () => {
  const dir = makePluginDir({
    schema: 3,
    id: "bad-var",
    name: "坏变量",
    version: "1.0.0",
    kind: ["declarative"],
    configSchema: { type: "object", properties: { tone: { type: "string", title: "语气" } } },
    contributes: {
      actions: [
        {
          id: "a1",
          title: "动作",
          form: { fields: [{ key: "idea", type: "textarea", label: "灵感" }] },
          prompt: { system: "你是助手", user: "灵感：{{idea}}，风格：{{config.style}}，数量：{{count}}" },
          output: { mode: "text", targets: [] },
        },
      ],
    },
    permissions: [],
  });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    const messages = result.errors.join("\n");
    assert.match(messages, /configSchema\.properties 里没有 "style"/);
    assert.match(messages, /引用了 \{\{count\}\}，但它既不是本 action 的表单字段/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("没有任何 configSchema 却引用 {{config.*}} → 报错", () => {
  const dir = makePluginDir({
    schema: 3,
    id: "no-config",
    name: "没有配置",
    version: "1.0.0",
    kind: ["declarative"],
    contributes: {
      actions: [
        {
          id: "a1",
          title: "动作",
          prompt: { system: "你是助手", user: "风格：{{config.style}}" },
          output: { mode: "text", targets: [] },
        },
      ],
    },
    permissions: [],
  });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    assert.match(result.errors.join("\n"), /但清单没有 configSchema\.properties/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("目录不存在 / 缺 plugin.json → 退出码 1 且说清缺什么", () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "qmai-empty-"));
  try {
    assert.equal(runCli(join(emptyDir, "nope")).code, 1);
    const output = runCli(emptyDir).output;
    assert.match(output, /缺少 plugin\.json/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

// ── provider 的 authKind（四种形态全部可用）──────────────────────────────
//
// 这一组守的是**校验器与宿主的一致性**：authKind 的四种形态现在都真的可用，
// 校验器再说"本期只有 none 可用"就是在骗作者（他会据此不写 /login/credential，
// 然后用户在卡片上点保存时永远收到 404）。

/** 一个最小可用的 provider 插件（Tier 2：需要 runtime + net:listen）。 */
function makeProviderPlugin(provider) {
  return makePluginDir({
    schema: 2,
    id: "cred-plugin",
    name: "凭据插件",
    version: "1.0.0",
    runtime: { type: "node", entry: "index.js" },
    permissions: ["net:listen"],
    contributes: { providers: [{ id: "my-provider", name: "我的来源", ...provider }] },
  });
}

test("authKind = browser-login 缺 settingsPagePath → 只 warn、退出码 0", () => {
  const dir = makeProviderPlugin({ authKind: "browser-login", authDomains: ["example.com"] });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.match(
      result.warnings.join("\n"),
      /browser-login 但没声明 settingsPagePath：.*「登录\/设置」按钮会一直禁用/,
      "宿主只是禁用按钮、不拒装，所以是 warn 而不是 error —— 但作者必须看得见",
    );

    const cli = runCli(dir);
    assert.equal(cli.code, 0, cli.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authKind = paste-token / import-file → info 提示要实现 /login/credential", () => {
  for (const authKind of ["paste-token", "import-file"]) {
    const dir = makeProviderPlugin({ authKind });
    try {
      const result = validateDirectory(dir);
      assert.equal(result.ok, true, result.errors.join("\n"));
      assert.match(
        result.infos.join("\n"),
        /需要在你的 provider 里实现 POST \/login\/credential/,
        `${authKind} 必须提示作者实现固定端点，否则用户点保存只会拿到 404`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("authKind = none 却声明了 settingsPagePath → warn（死配置）", () => {
  const dir = makeProviderPlugin({ authKind: "none", settingsPagePath: "/settings" });
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.match(result.warnings.join("\n"), /authKind = none 却声明了 settingsPagePath/);
    assert.equal(runCli(dir).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("authKind 缺失的报错文案不再说「本期只有 none 可用」（防回归）", () => {
  const dir = makeProviderPlugin({});
  try {
    const result = validateDirectory(dir);
    assert.equal(result.ok, false);
    const messages = result.errors.join("\n");
    assert.match(messages, /authKind 必须声明（none \/ browser-login \/ paste-token \/ import-file）/);
    assert.doesNotMatch(
      messages,
      /v2\.1/,
      "四种 authKind 都已实现：旧文案会让作者以为只有 none 可用，从而不写 /login/credential",
    );
    assert.equal(runCli(dir).code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
