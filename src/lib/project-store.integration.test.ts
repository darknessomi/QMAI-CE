/**
 * Tier 4 — real-FS integration tests for project-store per-project config persistence.
 *
 * Verifies that project-level configs (novelConfig, revisionFeedbackWindowConfig,
 * sourceWatchConfig) are correctly persisted to project-directory files in .qmai/
 * and correctly recovered when the global app store has no data (simulating reinstall).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { realFs, createTempProject, writeFileRaw, fileExists, readFileRaw } from "@/test-helpers/fs-temp"
import { DEFAULT_NOVEL_CONFIG, type LlmConfig, type NovelConfig, type ProviderConfigs, type RevisionFeedbackWindowConfig, type SourceWatchConfig } from "@/stores/wiki-store"
import { DEFAULT_VISUAL_STYLE, VISUAL_STYLE_STORAGE_VERSION } from "@/lib/visual-style-settings"

vi.mock("@/commands/fs", () => realFs)

const inMemoryStore = new Map<string, unknown>()
const saveStore = vi.fn(async (): Promise<void> => {})
const secretMocks = vi.hoisted(() => ({
  loadModelConfigsEncrypted: vi.fn<() => Promise<string | null>>(),
  saveModelConfigsEncrypted: vi.fn<(json: string) => Promise<boolean>>(),
}))

vi.mock("@/lib/local-secret", () => secretMocks)

vi.mock("@/lib/web-store", () => ({
  getStore: async () => ({
    get: async <T>(key: string): Promise<T | null> => {
      if (inMemoryStore.has(key)) return inMemoryStore.get(key) as T
      return null
    },
    set: async (key: string, value: unknown): Promise<void> => {
      inMemoryStore.set(key, value)
    },
    save: saveStore,
    delete: async (key: string): Promise<boolean> => {
      const had = inMemoryStore.has(key)
      inMemoryStore.delete(key)
      return had
    },
  }),
}))

import {
  saveNovelConfig,
  loadNovelConfig,
  saveRevisionFeedbackWindowConfig,
  loadRevisionFeedbackWindowConfig,
  saveSourceWatchConfig,
  loadSourceWatchConfig,
  loadLlmConfig,
  loadProviderConfigs,
  saveProviderConfigs,
  saveDefaultLlmModel,
  getRecentProjects,
  getLastProject,
  saveLastProject,
  removeFromRecentProjects,
  loadRegisteredProjects,
  removeProjectRecords,
  loadProxyConfig,
  saveProxyConfig,
  loadSearchApiConfig,
  saveSearchApiConfig,
  loadMcpSettings,
  saveMcpSettings,
  loadNovelMode,
  saveOutputLanguage,
  loadVisualStyle,
  saveVisualStyle,
  saveAiWorkflowModeBeforeDiscuss,
  loadAiWorkflowModeBeforeDiscuss,
  saveUiFontSizeScale,
  loadUiFontSizeScale,
  saveMaxHistoryMessages,
  loadMaxHistoryMessages,
} from "./project-store"

let tmp: { path: string; cleanup: () => Promise<void> }

beforeEach(async () => {
  tmp = await createTempProject("project-store")
  inMemoryStore.clear()
  saveStore.mockClear()
  secretMocks.loadModelConfigsEncrypted.mockReset().mockResolvedValue(null)
  secretMocks.saveModelConfigsEncrypted.mockReset().mockResolvedValue(false)
})

afterEach(async () => {
  await tmp.cleanup()
})

it("持久化外观版本，旧版值只迁移一次", async () => {
  await expect(loadVisualStyle()).resolves.toBeNull()
  inMemoryStore.set("visualStyle", "classic")
  inMemoryStore.set("visualStyleVersion", "previous-version")
  await expect(loadVisualStyle()).resolves.toBe(DEFAULT_VISUAL_STYLE)
  expect(inMemoryStore.get("visualStyle")).toBe(DEFAULT_VISUAL_STYLE)
  expect(inMemoryStore.get("visualStyleVersion")).toBe(VISUAL_STYLE_STORAGE_VERSION)
  expect(saveStore).toHaveBeenCalledTimes(1)

  await saveVisualStyle("qingci")
  await expect(loadVisualStyle()).resolves.toBe("qingci")
  expect(saveStore).toHaveBeenCalledTimes(2)
  expect(inMemoryStore.get("visualStyle")).toBe("qingci")
})

it("重新打开设置后恢复字号、历史条数和进入讨论前的工作流", async () => {
  inMemoryStore.set("uiFontSizeScale", "1.2")
  inMemoryStore.set("aiWorkflowModeBeforeDiscuss", "unknown")
  await expect(loadUiFontSizeScale()).resolves.toBeNull()
  await expect(loadAiWorkflowModeBeforeDiscuss()).resolves.toBeNull()
  await expect(loadMaxHistoryMessages()).resolves.toBeNull()

  await saveUiFontSizeScale(1.25)
  await saveAiWorkflowModeBeforeDiscuss("strict")
  await saveMaxHistoryMessages(30)
  await expect(loadUiFontSizeScale()).resolves.toBe(1.25)
  await expect(loadAiWorkflowModeBeforeDiscuss()).resolves.toBe("strict")
  await expect(loadMaxHistoryMessages()).resolves.toBe(30)
  expect(inMemoryStore.has("aiWorkflowMode")).toBe(false)
})

it("silently migrates legacy main and provider context sizes on load", async () => {
  const llmConfig: LlmConfig = {
    provider: "custom",
    apiKey: "key",
    model: "model-a",
    customEndpoint: "https://example.com/v1",
    ollamaUrl: "",
    maxContextSize: 128_000,
  }
  const providerConfigs: ProviderConfigs = {
    custom: {
      apiKey: "key",
      model: "model-a",
      maxContextSize: 32_768,
      enabled: false,
    },
  }
  inMemoryStore.set("llmConfig", llmConfig)
  inMemoryStore.set("providerConfigs", providerConfigs)

  expect((await loadLlmConfig())?.maxContextSize).toBe(204_800)
  expect((await loadProviderConfigs())?.custom?.maxContextSize).toBe(204_800)
  expect((inMemoryStore.get("llmConfig") as LlmConfig).maxContextSize).toBe(204_800)
  expect((inMemoryStore.get("providerConfigs") as ProviderConfigs).custom?.enabled).toBe(false)
})

describe("DeepSeek window migration", () => {
  it("lifts a stale saved window to 1M once, then leaves the user in control", async () => {
    // The runtime used to force DeepSeek to 1M, hiding whatever was saved.
    // Removing that forcing would expose these stale values, so they are
    // lifted once — after which a deliberate reduction must stick.
    inMemoryStore.set("llmConfig", {
      provider: "custom",
      apiKey: "key",
      model: "deepseek-chat",
      customEndpoint: "https://api.deepseek.com/v1",
      ollamaUrl: "",
      maxContextSize: 262_144,
    } satisfies LlmConfig)
    inMemoryStore.set("providerConfigs", {
      deepseek: { apiKey: "key", model: "deepseek-chat", maxContextSize: 262_144 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.maxContextSize).toBe(1_000_000)
    expect((await loadProviderConfigs())?.deepseek?.maxContextSize).toBe(1_000_000)

    inMemoryStore.set("llmConfig", {
      ...(inMemoryStore.get("llmConfig") as LlmConfig),
      maxContextSize: 262_144,
    })
    inMemoryStore.set("providerConfigs", {
      deepseek: { apiKey: "key", model: "deepseek-chat", maxContextSize: 262_144 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.maxContextSize).toBe(262_144)
    expect((await loadProviderConfigs())?.deepseek?.maxContextSize).toBe(262_144)
  })

  it("leaves third-party hosts serving DeepSeek models alone", async () => {
    // 1M is DeepSeek's own figure; gateways reselling the model set their own.
    inMemoryStore.set("llmConfig", {
      provider: "custom",
      apiKey: "key",
      model: "deepseek-ai/deepseek-v4-pro",
      customEndpoint: "https://api.atlascloud.ai/v1",
      ollamaUrl: "",
      maxContextSize: 262_144,
    } satisfies LlmConfig)

    expect((await loadLlmConfig())?.maxContextSize).toBe(262_144)
  })
})

describe("Codex CLI timeout migration", () => {
  it("rewrites old active and provider timeouts to 40 minutes once", async () => {
    inMemoryStore.set("llmConfig", {
      provider: "codex-cli",
      apiKey: "",
      model: "gpt-5.4-mini",
      customEndpoint: "",
      ollamaUrl: "",
      maxContextSize: 204_800,
      codexCliTimeoutMinutes: 20,
    } satisfies LlmConfig)
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini", codexCliTimeoutMinutes: 20 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.codexCliTimeoutMinutes).toBe(40)
    expect((await loadProviderConfigs())?.["codex-cli"]?.codexCliTimeoutMinutes).toBe(40)
    expect((inMemoryStore.get("llmConfig") as LlmConfig).codexCliTimeoutMinutes).toBe(40)
    expect((inMemoryStore.get("providerConfigs") as ProviderConfigs)["codex-cli"]?.codexCliTimeoutMinutes).toBe(40)

    // Migration markers are now set. A later deliberate user reduction must stick.
    inMemoryStore.set("llmConfig", {
      ...(inMemoryStore.get("llmConfig") as LlmConfig),
      codexCliTimeoutMinutes: 20,
    })
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini", codexCliTimeoutMinutes: 20 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.codexCliTimeoutMinutes).toBe(20)
    expect((await loadProviderConfigs())?.["codex-cli"]?.codexCliTimeoutMinutes).toBe(20)
  })

  it("fills a missing saved Codex provider timeout without changing larger values", async () => {
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini" },
    } satisfies ProviderConfigs)
    expect((await loadProviderConfigs())?.["codex-cli"]?.codexCliTimeoutMinutes).toBe(40)

    inMemoryStore.clear()
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini", codexCliTimeoutMinutes: 60 },
    } satisfies ProviderConfigs)
    expect((await loadProviderConfigs())?.["codex-cli"]?.codexCliTimeoutMinutes).toBe(60)
  })
})

describe("Codex CLI model migration", () => {
  it("rewrites the old mini default to Terra once, then leaves the user in control", async () => {
    inMemoryStore.set("llmConfig", {
      provider: "codex-cli",
      apiKey: "",
      model: "gpt-5.4-mini",
      customEndpoint: "",
      ollamaUrl: "",
      maxContextSize: 204_800,
      codexCliTimeoutMinutes: 40,
    } satisfies LlmConfig)
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini", codexCliTimeoutMinutes: 40 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.model).toBe("gpt-5.6-terra")
    expect((await loadProviderConfigs())?.["codex-cli"]?.model).toBe("gpt-5.6-terra")
    expect((inMemoryStore.get("llmConfig") as LlmConfig).model).toBe("gpt-5.6-terra")
    expect((inMemoryStore.get("providerConfigs") as ProviderConfigs)["codex-cli"]?.model).toBe("gpt-5.6-terra")

    // Migration markers are now set. A later deliberate legacy selection must stick.
    inMemoryStore.set("llmConfig", {
      ...(inMemoryStore.get("llmConfig") as LlmConfig),
      model: "gpt-5.4-mini",
    })
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4-mini", codexCliTimeoutMinutes: 40 },
    } satisfies ProviderConfigs)

    expect((await loadLlmConfig())?.model).toBe("gpt-5.4-mini")
    expect((await loadProviderConfigs())?.["codex-cli"]?.model).toBe("gpt-5.4-mini")
  })

  it("fills a missing Codex model but preserves an explicit non-default model", async () => {
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "", codexCliTimeoutMinutes: 40 },
    } satisfies ProviderConfigs)
    expect((await loadProviderConfigs())?.["codex-cli"]?.model).toBe("gpt-5.6-terra")

    inMemoryStore.clear()
    inMemoryStore.set("providerConfigs", {
      "codex-cli": { model: "gpt-5.4", codexCliTimeoutMinutes: 40 },
    } satisfies ProviderConfigs)
    expect((await loadProviderConfigs())?.["codex-cli"]?.model).toBe("gpt-5.4")
  })
})

function makeNovelConfig(overrides: Partial<NovelConfig> = {}): NovelConfig {
  return {
    ...DEFAULT_NOVEL_CONFIG,
    recentSummaryWindow: 16,
    searchTopK: 20,
    reviewModel: "gpt-6.2-sol",
    extractModel: "gpt-6.2-sol",
    ...overrides,
  }
}

function makeRevisionConfig(overrides: Partial<RevisionFeedbackWindowConfig> = {}): RevisionFeedbackWindowConfig {
  return {
    currentChapterIncludeShouldImprove: true,
    previousChapterCarryEnabled: true,
    lookbackChapterCount: 2,
    lookbackIncludeMustFixOnly: true,
    ...overrides,
  }
}

function makeSourceWatchConfig(overrides: Partial<SourceWatchConfig> = {}): SourceWatchConfig {
  return {
    enabled: true,
    autoIngest: true,
    includeExtensions: ["md", "txt"],
    excludeExtensions: ["tmp", "swp"],
    excludeDirs: [".git", "node_modules"],
    excludeGlobs: ["~$*"],
    maxFileSizeMb: 100,
    ...overrides,
  }
}

describe("novelConfig — project-directory persistence", () => {
  it("保存共享项目配置时保留原版专用字段", async () => {
    const path = `${tmp.path}/.qmai/novel-config.json`
    await writeFileRaw(path, JSON.stringify({ ...makeNovelConfig(), originalOnly: { version: 2 } }))
    await saveNovelConfig(makeNovelConfig({ searchTopK: 12 }), "shared", tmp.path)
    expect(JSON.parse(await readFileRaw(path))).toMatchObject({ originalOnly: { version: 2 }, searchTopK: 12 })
  })

  it("round-trip save then load returns identical config", async () => {
    const config = makeNovelConfig({ searchTopK: 15 })
    await saveNovelConfig(config, "proj-1", tmp.path)
    const loaded = await loadNovelConfig("proj-1", tmp.path)
    expect(loaded).toEqual(config)
  })

  it("keeps explicit follow-chat (empty defaultLlmModel) even when a legacy global model exists", async () => {
    await saveDefaultLlmModel("openai/gpt-5.5")
    const config = makeNovelConfig({
      defaultLlmModel: "",
      reviewModel: "",
      extractModel: "",
      deAiModel: "",
    })
    await saveNovelConfig(config, "proj-follow", tmp.path)

    const loaded = await loadNovelConfig("proj-follow", tmp.path)
    expect(loaded?.defaultLlmModel).toBe("")
    expect(loaded?.reviewModel).toBe("")
    expect(loaded?.extractModel).toBe("")
    expect(loaded?.deAiModel).toBe("")
  })

  it("fills defaultLlmModel from the legacy global slot only when the saved file lacks the field", async () => {
    await saveDefaultLlmModel("openai/gpt-5.5")
    const legacy = makeNovelConfig({ searchTopK: 9 })
    const { defaultLlmModel: _omitted, ...withoutField } = legacy
    await writeFileRaw(
      `${tmp.path}/.qmai/novel-config.json`,
      JSON.stringify(withoutField),
    )

    const loaded = await loadNovelConfig("proj-legacy-follow", tmp.path)
    expect(loaded?.defaultLlmModel).toBe("openai/gpt-5.5")
    expect(loaded?.searchTopK).toBe(9)
  })

  it("persists to .qmai/novel-config.json", async () => {
    await saveNovelConfig(makeNovelConfig(), "proj-2", tmp.path)
    expect(await fileExists(`${tmp.path}/.qmai/novel-config.json`)).toBe(true)
    const raw = await readFileRaw(`${tmp.path}/.qmai/novel-config.json`)
    const parsed = JSON.parse(raw)
    expect(parsed).toEqual(makeNovelConfig())
  })

  it("returns null when neither file nor store has data", async () => {
    const loaded = await loadNovelConfig("proj-none", tmp.path)
    expect(loaded).toBeNull()
  })

  it("reinstall recovery: loads from project dir when global store is empty", async () => {
    const config = makeNovelConfig({ searchTopK: 15, reviewModel: "custom-model" })
    await writeFileRaw(
      `${tmp.path}/.qmai/novel-config.json`,
      JSON.stringify(config),
    )
    const loaded = await loadNovelConfig("proj-r", tmp.path)
    expect(loaded?.searchTopK).toBe(15)
    expect(loaded?.reviewModel).toBe("custom-model")
  })

  it("project dir file wins over global store (reinstall scenario)", async () => {
    inMemoryStore.set("projectNovelConfigs", { "proj-w": makeNovelConfig({ searchTopK: 5 }) })
    const dirConfig = makeNovelConfig({ searchTopK: 18, reviewModel: "dir-model" })
    await writeFileRaw(
      `${tmp.path}/.qmai/novel-config.json`,
      JSON.stringify(dirConfig),
    )
    const loaded = await loadNovelConfig("proj-w", tmp.path)
    expect(loaded?.searchTopK).toBe(18)
    expect(loaded?.reviewModel).toBe("dir-model")
  })

  it("migrates: when loaded from global store, writes to project dir", async () => {
    const config = makeNovelConfig({ searchTopK: 12, reviewModel: "migrated-model" })
    inMemoryStore.set("projectNovelConfigs", { "proj-m": config })
    const loaded = await loadNovelConfig("proj-m", tmp.path)
    expect(loaded?.searchTopK).toBe(12)
    expect(loaded?.reviewModel).toBe("migrated-model")
    expect(await fileExists(`${tmp.path}/.qmai/novel-config.json`)).toBe(true)
    const raw = await readFileRaw(`${tmp.path}/.qmai/novel-config.json`)
    expect(JSON.parse(raw).searchTopK).toBe(12)
  })

  it.each(["项目文件", "应用内的项目配置", "应用默认配置"])("从%s加载旧写作设置时只采用现行字段", async (source) => {
    const retired = {
      contextTokenBudget: 50000,
      autoIngestOnSave: false,
      autoExtractOnImport: false,
      autoGenerateChapterTitle: false,
      writingModel: "writer",
      summaryModel: "summarizer",
      communitySummaryEnabled: true,
      communitySummaryInterval: 1,
      communitySummaryAsync: false,
    }
    const active = { recentSummaryWindow: 6, searchTopK: 8, reviewModel: "reviewer", extractModel: "extractor" }
    const legacy = { ...active, ...retired }
    const path = `${tmp.path}/.qmai/novel-config.json`
    const projectId = "proj-legacy"
    if (source === "项目文件") await writeFileRaw(path, JSON.stringify(legacy))
    if (source === "应用内的项目配置") inMemoryStore.set("projectNovelConfigs", { [projectId]: legacy })
    if (source === "应用默认配置") inMemoryStore.set("novelConfig", legacy)

    const loaded = await loadNovelConfig(projectId, tmp.path)
    expect(loaded).toMatchObject(active)
    for (const key of Object.keys(retired)) expect(loaded).not.toHaveProperty(key)

    await saveNovelConfig({ ...DEFAULT_NOVEL_CONFIG, ...legacy }, projectId, tmp.path)
    expect(inMemoryStore.get("novelConfig")).toEqual(loaded)
    expect(inMemoryStore.get("projectNovelConfigs")).toEqual({ [projectId]: loaded })
    // 共享项目文件保留原版已有字段；从应用配置重建的文件只写当前字段。
    expect(JSON.parse(await readFileRaw(path))).toEqual(source === "项目文件" ? { ...retired, ...loaded } : loaded)
  })

  /*
   * 丙-4b：新章节灵感提示开关（`inspirationHintEnabled`）。
   *
   * 这两条钉的是**归一化**，不是「字段能不能存」：
   * - 老配置（写这个字段之前落盘的）必须读成**默认开**，不能是 `undefined`；
   * - 明确关掉的值必须原样读回来，不能被默认值覆盖。
   * 两者分开写，是因为把 `?? DEFAULT` 写成 `|| true` 之类的实现
   * 能过第一条、过不了第二条。
   */
  it("fills in inspirationHintEnabled when loading legacy novel config", async () => {
    const legacy = makeNovelConfig()
    const { inspirationHintEnabled: _omitted, ...withoutField } = legacy
    await writeFileRaw(
      `${tmp.path}/.qmai/novel-config.json`,
      JSON.stringify(withoutField),
    )

    const loaded = await loadNovelConfig("proj-legacy-inspiration", tmp.path)
    expect(loaded?.inspirationHintEnabled).toBe(true)
  })

  it("round-trips an explicitly disabled inspirationHintEnabled", async () => {
    await saveNovelConfig(
      makeNovelConfig({ inspirationHintEnabled: false }),
      "proj-inspiration-off",
      tmp.path,
    )

    const loaded = await loadNovelConfig("proj-inspiration-off", tmp.path)
    expect(loaded?.inspirationHintEnabled).toBe(false)
  })

  it("fills in inspirationHintSeen as false when loading legacy novel config", async () => {
    const legacy = makeNovelConfig()
    const { inspirationHintSeen: _omitted, ...withoutField } = legacy
    await writeFileRaw(
      `${tmp.path}/.qmai/novel-config.json`,
      JSON.stringify(withoutField),
    )

    const loaded = await loadNovelConfig("proj-legacy-inspiration-seen", tmp.path)
    // 默认必须是 false：写成 `?? true` 之类的实现会让「这本书已经提示过」永远为真，
    // 气泡一次都不会出现 —— 而且界面上看不出来。
    expect(loaded?.inspirationHintSeen).toBe(false)
  })

  it("round-trips an already-seen inspiration hint", async () => {
    await saveNovelConfig(
      makeNovelConfig({ inspirationHintSeen: true }),
      "proj-inspiration-seen",
      tmp.path,
    )

    const loaded = await loadNovelConfig("proj-inspiration-seen", tmp.path)
    expect(loaded?.inspirationHintSeen).toBe(true)
  })

  /*
   * `usageTutorialSeen` 随分步使用教程一起删掉了，但**用户磁盘上已有的配置文件里
   * 还留着这个键**（真实数据，改不掉）。`normalizeNovelConfig` 是逐字段重建对象，
   * 所以未知键必须被静默忽略 —— 如果哪天它改成「原样透传」或者加了严格校验，
   * 老项目就会读盘失败，而这个回归在开发机（配置都是新写的）上永远看不见。
   *
   * 这条同时钉住「删干净了」：读回来不许再有这个键。
   */
  it("ignores the removed usageTutorialSeen key left in an existing on-disk config", async () => {
    const legacy = { ...makeNovelConfig(), usageTutorialSeen: true }
    await writeFileRaw(`${tmp.path}/.qmai/novel-config.json`, JSON.stringify(legacy))

    const loaded = await loadNovelConfig("proj-legacy-tutorial-key", tmp.path)
    expect(loaded, "带已删字段的老配置必须仍能正常读盘").not.toBeNull()
    expect(
      Object.prototype.hasOwnProperty.call(loaded ?? {}, "usageTutorialSeen"),
      "已删字段不许再出现在归一化结果里（否则接口上还留着一个没人读的键）",
    ).toBe(false)
    // 邻字段不受影响，证明不是「整份配置被丢掉」而通过的。
    expect(loaded?.inspirationHintEnabled).toBe(true)
  })
})

describe("revisionFeedbackWindowConfig — project-directory persistence", () => {
  it("round-trip save then load returns identical config", async () => {
    const config = makeRevisionConfig({ lookbackChapterCount: 5 })
    await saveRevisionFeedbackWindowConfig(config, "proj-3", tmp.path)
    const loaded = await loadRevisionFeedbackWindowConfig("proj-3", tmp.path)
    expect(loaded).toEqual(config)
  })

  it("persists to .qmai/revision-feedback-config.json", async () => {
    await saveRevisionFeedbackWindowConfig(makeRevisionConfig(), "proj-4", tmp.path)
    expect(await fileExists(`${tmp.path}/.qmai/revision-feedback-config.json`)).toBe(true)
  })

  it("returns defaults when neither file nor store has data", async () => {
    const loaded = await loadRevisionFeedbackWindowConfig("proj-none", tmp.path)
    expect(loaded).toEqual({
      currentChapterIncludeShouldImprove: true,
      previousChapterCarryEnabled: true,
      lookbackChapterCount: 2,
      lookbackIncludeMustFixOnly: true,
    })
  })

  it("reinstall recovery: loads from project dir when global store is empty", async () => {
    const config = makeRevisionConfig({ lookbackChapterCount: 8 })
    await writeFileRaw(
      `${tmp.path}/.qmai/revision-feedback-config.json`,
      JSON.stringify(config),
    )
    const loaded = await loadRevisionFeedbackWindowConfig("proj-r2", tmp.path)
    expect(loaded?.lookbackChapterCount).toBe(8)
  })

  it("project dir file wins over global store", async () => {
    inMemoryStore.set("projectRevisionFeedbackWindowConfigs", {
      "proj-x": makeRevisionConfig({ lookbackChapterCount: 1 }),
    })
    const dirConfig = makeRevisionConfig({ lookbackChapterCount: 10 })
    await writeFileRaw(
      `${tmp.path}/.qmai/revision-feedback-config.json`,
      JSON.stringify(dirConfig),
    )
    const loaded = await loadRevisionFeedbackWindowConfig("proj-x", tmp.path)
    expect(loaded?.lookbackChapterCount).toBe(10)
  })

  it("migrates: when loaded from global store, writes to project dir", async () => {
    const config = makeRevisionConfig({ lookbackChapterCount: 6 })
    inMemoryStore.set("projectRevisionFeedbackWindowConfigs", { "proj-m2": config })
    const loaded = await loadRevisionFeedbackWindowConfig("proj-m2", tmp.path)
    expect(loaded?.lookbackChapterCount).toBe(6)
    expect(await fileExists(`${tmp.path}/.qmai/revision-feedback-config.json`)).toBe(true)
  })
})

describe("sourceWatchConfig — project-directory persistence", () => {
  it("round-trip save then load returns identical config", async () => {
    const config = makeSourceWatchConfig({ enabled: true, maxFileSizeMb: 50 })
    await saveSourceWatchConfig(config, "proj-5", tmp.path)
    const loaded = await loadSourceWatchConfig("proj-5", tmp.path)
    expect(loaded).toEqual(config)
  })

  it("persists to .qmai/source-watch-config.json", async () => {
    await saveSourceWatchConfig(makeSourceWatchConfig(), "proj-6", tmp.path)
    expect(await fileExists(`${tmp.path}/.qmai/source-watch-config.json`)).toBe(true)
  })

  it("returns defaults when neither file nor store has data", async () => {
    const loaded = await loadSourceWatchConfig("proj-none", tmp.path)
    expect(loaded.enabled).toBe(true)
    expect(loaded.autoIngest).toBe(true)
  })

  it("reinstall recovery: loads from project dir when global store is empty", async () => {
    const config = makeSourceWatchConfig({ enabled: true, maxFileSizeMb: 42 })
    await writeFileRaw(
      `${tmp.path}/.qmai/source-watch-config.json`,
      JSON.stringify(config),
    )
    const loaded = await loadSourceWatchConfig("proj-r3", tmp.path)
    expect(loaded.enabled).toBe(true)
    expect(loaded.maxFileSizeMb).toBe(42)
  })

  it("project dir file wins over global store", async () => {
    inMemoryStore.set("sourceWatchConfig", { "proj-y": makeSourceWatchConfig({ enabled: false }) })
    const dirConfig = makeSourceWatchConfig({ enabled: true })
    await writeFileRaw(
      `${tmp.path}/.qmai/source-watch-config.json`,
      JSON.stringify(dirConfig),
    )
    const loaded = await loadSourceWatchConfig("proj-y", tmp.path)
    expect(loaded.enabled).toBe(true)
  })

  it("migrates: when loaded from global store, writes to project dir", async () => {
    const config = makeSourceWatchConfig({ enabled: true, maxFileSizeMb: 99 })
    inMemoryStore.set("sourceWatchConfig", { "proj-m3": config })
    const loaded = await loadSourceWatchConfig("proj-m3", tmp.path)
    expect(loaded.enabled).toBe(true)
    expect(await fileExists(`${tmp.path}/.qmai/source-watch-config.json`)).toBe(true)
  })
})
describe("custom LLM providerConfigs persistence", () => {
  it("优先读有效加密配置，发现旧供应商时清理加密和明文副本", async () => {
    const current = { apiKey: "fixture-encrypted", model: "encrypted-model" }
    inMemoryStore.set("providerConfigs", { openai: { apiKey: "fixture-plain", model: "plain-model" } })
    secretMocks.loadModelConfigsEncrypted.mockResolvedValueOnce(JSON.stringify({
      openai: current, workbuddy: { apiKey: "fixture-outdated", model: "retired" },
    }))
    secretMocks.saveModelConfigsEncrypted.mockResolvedValue(true)

    const loaded = await loadProviderConfigs()
    expect(loaded?.openai).toMatchObject(current)
    expect(loaded).not.toHaveProperty("workbuddy")
    expect(inMemoryStore.has("providerConfigs")).toBe(false)
    expect(secretMocks.saveModelConfigsEncrypted).toHaveBeenCalledWith(expect.stringContaining("encrypted-model"))
    expect(secretMocks.saveModelConfigsEncrypted.mock.calls.every(([json]) => !json.includes("fixture-outdated"))).toBe(true)
  })

  it("加密副本无法解析且加密写入失败时仍保留旧版配置", async () => {
    const current = { apiKey: "fixture-plain", model: "plain-model" }
    inMemoryStore.set("providerConfigs", { openai: current })
    secretMocks.loadModelConfigsEncrypted.mockResolvedValueOnce("{")
    secretMocks.saveModelConfigsEncrypted.mockRejectedValue(new Error("加密存储不可用"))

    await expect(loadProviderConfigs()).resolves.toMatchObject({ openai: current })
    expect(inMemoryStore.get("providerConfigs")).toMatchObject({ openai: current })
  })

  it("roundtrips custom-* model configs across save and reload", async () => {
    const configs: ProviderConfigs = {
      openai: { apiKey: "sk-openai", enabled: true, model: "gpt-5.5" },
      "custom-1710000000000": {
        label: "自建 DeepSeek",
        apiKey: "sk-custom",
        model: "deepseek-v4",
        baseUrl: "https://api.deepseek.com/v1",
        apiMode: "chat_completions",
        enabled: true,
        savedModels: [{ id: "m1", name: "v4", model: "deepseek-v4", createdAt: 1 }],
      },
    }

    await saveProviderConfigs(configs)
    const loaded = await loadProviderConfigs()

    expect(loaded?.["custom-1710000000000"]?.label).toBe("自建 DeepSeek")
    expect(loaded?.["custom-1710000000000"]?.model).toBe("deepseek-v4")
    expect(loaded?.["custom-1710000000000"]?.savedModels?.[0]?.model).toBe("deepseek-v4")
    expect(loaded?.openai?.apiKey).toBe("sk-openai")
  })
})

describe("历史小说书库", () => {
  const historical = { id: "hist", name: "旧书", path: "D:/QM-BOOK/旧书" }
  const kept = { id: "keep", name: "留下", path: "D:/QM-BOOK/留下" }

  it("按最近打开顺序列出项目登记，删除时从登记里去掉", async () => {
    inMemoryStore.set("projectRegistry", {
      hist: { ...historical, lastOpened: 1 },
      keep: { ...kept, lastOpened: 5 },
    })
    inMemoryStore.set("recentProjects", [historical, kept])
    inMemoryStore.set("lastProject", historical)

    expect(await loadRegisteredProjects()).toEqual([kept, historical])
    await removeProjectRecords("D:\\QM-BOOK\\旧书")

    expect(await getRecentProjects()).toEqual([kept])
    expect(await getLastProject()).toBeNull()
    const registry = inMemoryStore.get("projectRegistry") as Record<string, { id: string }>
    expect(registry.hist).toBeUndefined()
    expect(registry.keep.id).toBe("keep")
  })

  it("最近项目只保留十条，重开已有项目时置顶，移除时清理自动打开记录", async () => {
    const projects = Array.from({ length: 11 }, (_, index) => ({
      id: `book-${index}`, name: `小说 ${index}`, path: `${tmp.path}/book-${index}`,
    }))
    for (const project of projects) await saveLastProject(project)
    expect(await getRecentProjects()).toEqual(projects.slice(1).reverse())
    await saveLastProject(projects[3])
    expect(await getRecentProjects()).toEqual([projects[3], ...projects.slice(1).reverse().filter(item => item.id !== "book-3")])
    await removeFromRecentProjects(projects[2].path)
    expect(await getLastProject()).toEqual(projects[3])
    await removeFromRecentProjects(projects[3].path)
    expect(await getLastProject()).toBeNull()
    expect((await getRecentProjects()).map(({ id }) => id)).not.toContain("book-3")
  })

  it("读取历史书架时跳过损坏的记录和相对路径", async () => {
    inMemoryStore.set("projectRegistry", {
      keep: kept, relative: { id: "relative", name: "相对目录", path: "book" },
      unnamed: { id: "unnamed", name: "  ", path: `${tmp.path}/book` },
      damaged: null,
    })
    inMemoryStore.set("recentProjects", "损坏的最近项目")
    inMemoryStore.set("lastProject", { id: "keep", name: "留下", path: "" })
    expect(await loadRegisteredProjects()).toEqual([kept])
    expect(await getRecentProjects()).toEqual([])
    expect(await getLastProject()).toBeNull()
  })
})

describe("升级和重装后的项目及全局设置", () => {
  it("更新网络代理时立即刷盘，其余设置通过各自入口保留", async () => {
    expect(await loadProxyConfig()).toBeNull()
    expect(await loadSearchApiConfig()).toBeNull()
    expect(await loadMcpSettings()).toEqual({ enabled: false, agentSkillsDir: "" })

    const proxy = { enabled: true, url: "http://127.0.0.1:19701", bypassLocal: true }
    await saveProxyConfig(proxy)
    expect(saveStore).toHaveBeenCalledTimes(1)
    expect(await loadProxyConfig()).toEqual(proxy)

    const search = { provider: "searxng", apiKey: "", searXngUrl: "https://fixture.invalid" } as const
    await saveSearchApiConfig(search)
    await saveMcpSettings({ enabled: true, agentSkillsDir: `  ${tmp.path}/skills  ` })
    expect(await loadSearchApiConfig()).toEqual(search)
    expect(await loadMcpSettings()).toEqual({ enabled: true, agentSkillsDir: `${tmp.path}/skills` })
    expect(await loadProxyConfig()).toEqual(proxy)
  })

  it("保留每个项目的输出语言及最近一次使用的全局语言", async () => {
    await saveOutputLanguage("Chinese", "book-a")
    await saveOutputLanguage("English", "book-b")
    await saveOutputLanguage("auto")
    expect(inMemoryStore.get("projectOutputLanguages")).toEqual({ "book-a": "Chinese", "book-b": "English" })
    expect(inMemoryStore.get("outputLanguage")).toBe("auto")
  })

  it("小说模式优先读取项目文件，损坏时回退到对应项目的旧设置", async () => {
    inMemoryStore.set("novelMode", true)
    inMemoryStore.set("projectNovelModes", { legacy: true })
    const meta = `${tmp.path}/.qmai/novel/project-meta.json`
    await writeFileRaw(meta, JSON.stringify({ novelMode: false }))
    expect(await loadNovelMode("legacy", tmp.path)).toBe(false)

    await writeFileRaw(meta, "{broken")
    expect(await loadNovelMode("legacy", tmp.path)).toBe(true)
    expect(await loadNovelMode("unregistered", tmp.path)).toBeNull()
    expect(await loadNovelMode()).toBe(true)
  })

  it("迁移旧监控开关时保留项目差异，并原样保留无法合并的配置文件", async () => {
    inMemoryStore.set("projectFileSyncEnabled", { "book-a": true, default: false })
    const invalid = JSON.stringify(["旧格式无法合并"])
    const file = `${tmp.path}/.qmai/source-watch-config.json`
    await writeFileRaw(file, "{broken")
    expect(await loadSourceWatchConfig("book-a", tmp.path)).toMatchObject({ enabled: true })
    expect(await loadSourceWatchConfig("book-b")).toMatchObject({ enabled: false })
    expect(await readFileRaw(file)).toBe("{broken")

    await writeFileRaw(file, invalid)
    const config = makeSourceWatchConfig({ enabled: true, maxFileSizeMb: 30 })
    await saveSourceWatchConfig(config, "book-a", tmp.path)
    expect(await loadSourceWatchConfig("book-a")).toEqual(config)
    expect(await readFileRaw(file)).toBe(invalid)
  })
})
