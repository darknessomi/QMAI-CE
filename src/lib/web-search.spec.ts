import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// node 环境没有 localStorage；内置插件开关用它做持久化。给一个内存实现即可，
// 不必把整个 spec 切到 jsdom（那会拖慢原有的纯函数测试）。
function installLocalStorageShim() {
  const store = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size
    },
  } as Storage
}

beforeAll(() => {
  installLocalStorageShim()
})
import type { SearchApiConfig } from "@/stores/wiki-store"
import {
  __resetBuiltinPluginCacheForTests,
  setBuiltinPluginEnabled,
} from "@/lib/plugins/builtin-state"
import {
  isWebSearchEnabled,
  normalizeBochaResults,
  normalizeMetasoResults,
  normalizeQiniuResults,
  providerRequiresApiKey,
  webSearch,
  webSearchDetailed,
} from "./web-search"

const fetchMock = vi.fn()

vi.mock("@/lib/tauri-fetch", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/tauri-fetch")>(),
  getHttpFetch: async () => fetchMock,
}))

function makeResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function config(provider: SearchApiConfig["provider"], apiKey = "test-key"): SearchApiConfig {
  return {
    provider,
    apiKey,
    serpApiEngine: "google",
    searXngUrl: "",
    searXngCategories: ["general"],
    providerConfigs: {
      [provider]: { apiKey },
    },
  }
}

describe("CN web search providers", () => {
  beforeEach(() => {
    fetchMock.mockReset()
  })

  afterEach(() => {
    fetchMock.mockReset()
  })

  it("providerRequiresApiKey covers domestic and international key-based providers", () => {
    expect(providerRequiresApiKey("bocha")).toBe(true)
    expect(providerRequiresApiKey("qiniu")).toBe(true)
    expect(providerRequiresApiKey("metaso")).toBe(true)
    expect(providerRequiresApiKey("tavily")).toBe(true)
    expect(providerRequiresApiKey("serpapi")).toBe(true)
    expect(providerRequiresApiKey("searxng")).toBe(false)
    expect(providerRequiresApiKey("none")).toBe(false)
  })

  it("normalizeBochaResults maps nested data.webPages.value and bare webPages", () => {
    const nested = normalizeBochaResults(
      {
        code: 200,
        data: {
          webPages: {
            value: [
              {
                name: "博查结果",
                url: "https://www.example.com/a",
                snippet: "摘要",
                siteName: "example",
              },
              {
                title: "fallback title",
                url: "https://news.example.com/b",
                summary: "summary only",
              },
              { name: "no url" },
            ],
          },
        },
      },
      10,
    )

    expect(nested).toEqual([
      {
        title: "博查结果",
        url: "https://www.example.com/a",
        snippet: "摘要",
        source: "example",
      },
      {
        title: "fallback title",
        url: "https://news.example.com/b",
        snippet: "summary only",
        source: "news.example.com",
      },
    ])

    // Prefer summary over short snippet when both exist.
    expect(
      normalizeBochaResults(
        {
          code: 200,
          data: {
            webPages: {
              value: [
                {
                  name: "both",
                  url: "https://example.com/both",
                  snippet: "short",
                  summary: "long summary",
                  siteName: "ex",
                },
              ],
            },
          },
        },
        5,
      )[0].snippet,
    ).toBe("long summary")

    expect(
      normalizeBochaResults(
        {
          webPages: {
            value: [{ name: "bare", url: "https://bare.example/", snippet: "x" }],
          },
        },
        5,
      ),
    ).toHaveLength(1)

    expect(() => normalizeBochaResults({ code: 401, msg: "unauthorized" }, 5)).toThrow("unauthorized")
  })

  it("normalizeQiniuResults maps data.results and rejects non-success", () => {
    expect(() =>
      normalizeQiniuResults({ success: false, message: "quota exceeded" }, 5),
    ).toThrow("quota exceeded")
    expect(() => normalizeQiniuResults({ success: undefined }, 5)).toThrow("Qiniu web search failed")

    const results = normalizeQiniuResults(
      {
        success: true,
        data: {
          results: [
            {
              title: "七牛结果",
              url: "https://baidu.example.com/x",
              content: "正文",
              source: "百度",
            },
          ],
        },
      },
      5,
    )
    expect(results).toEqual([
      {
        title: "七牛结果",
        url: "https://baidu.example.com/x",
        snippet: "正文",
        source: "百度",
      },
    ])
  })

  it("normalizeMetasoResults maps webpages link/snippet", () => {
    const results = normalizeMetasoResults(
      {
        webpages: [
          {
            title: "秘塔结果",
            link: "https://www.metaso.example/page",
            snippet: "干净摘要",
          },
        ],
      },
      3,
    )
    expect(results).toEqual([
      {
        title: "秘塔结果",
        url: "https://www.metaso.example/page",
        snippet: "干净摘要",
        source: "metaso.example",
      },
    ])
  })

  it("bochaSearch posts Bearer auth and returns normalized results", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        code: 200,
        data: {
          webPages: {
            value: [
              {
                name: "博查",
                url: "https://example.com/bocha",
                snippet: "ok",
                siteName: "example",
              },
            ],
          },
        },
      }),
    )

    const results = await webSearch("黄蓉", config("bocha"), 3)

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.bochaai.com/v1/web-search",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-key",
        }),
      }),
    )
    expect(results[0]).toMatchObject({
      title: "博查",
      url: "https://example.com/bocha",
      source: "example",
    })
  })

  it("qiniuSearch posts Bearer auth and returns normalized results", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        success: true,
        data: {
          results: [
            {
              title: "七牛",
              url: "https://example.com/qiniu",
              content: "baidu",
              source: "baidu",
            },
          ],
        },
      }),
    )

    const results = await webSearch("黄蓉", config("qiniu"), 2)

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.qnaigc.com/v1/search/web",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-key",
        }),
      }),
    )
    expect(results[0].title).toBe("七牛")
  })

  it("metasoSearch posts Bearer auth and returns normalized results", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        webpages: [
          {
            title: "秘塔",
            link: "https://example.com/metaso",
            snippet: "clean",
          },
        ],
      }),
    )

    const results = await webSearch("黄蓉", config("metaso"), 2)

    expect(fetchMock).toHaveBeenCalledWith(
      "https://metaso.cn/api/v1/search",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-key",
        }),
      }),
    )
    expect(results[0]).toMatchObject({
      title: "秘塔",
      url: "https://example.com/metaso",
      source: "example.com",
    })
  })

  it("rejects missing api key for domestic providers", async () => {
    await expect(webSearch("q", config("bocha", ""))).rejects.toThrow("Settings → 网页搜索")
    await expect(webSearch("q", config("qiniu", ""))).rejects.toThrow("Settings → 网页搜索")
    await expect(webSearch("q", config("metaso", ""))).rejects.toThrow("Settings → 网页搜索")
  })
})

describe("内置插件「网页搜索」全局闸门", () => {
  /*
   * 这是 B2 方案的核心承诺：关掉「网页搜索」之后，**整个软件**都不能再联网搜索，
   * 而不只是 AI 对话里的那个工具。底下有 6 处以上的调用方（角色光环、
   * 写作实体搜索、深度研究、三个 provider 实现），全都在这里收口。
   */
  const config: SearchApiConfig = {
    provider: "bocha",
    apiKey: "test-key",
  } as SearchApiConfig

  beforeEach(() => {
    localStorage.clear()
    __resetBuiltinPluginCacheForTests()
    fetchMock.mockReset()
  })

  afterEach(() => {
    localStorage.clear()
    __resetBuiltinPluginCacheForTests()
  })

  it("默认开启，闸门放行", () => {
    expect(isWebSearchEnabled()).toBe(true)
  })

  it("关闭后 webSearchDetailed 返回空结果 + 明确原因", async () => {
    setBuiltinPluginEnabled("web-search", false)

    const outcome = await webSearchDetailed("测试查询", config, 5)

    expect(outcome.results).toEqual([])
    expect(outcome.disabled).toBe(true)
    expect(outcome.message).toContain("已在「插件」中关闭")
  })

  it("关闭后不发起任何网络请求（关键：真的不联网）", async () => {
    setBuiltinPluginEnabled("web-search", false)

    await webSearchDetailed("测试查询", config, 5)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("关闭后 webSearch 返回空数组，且不抛异常", async () => {
    setBuiltinPluginEnabled("web-search", false)

    // 不抛是硬要求：character-aura 等调用方没有 try/catch，
    // 抛出去会让"生成角色光环"整条链路失败，用户看到的是"生成失败"而非"搜索关了"。
    await expect(webSearch("测试查询", config, 5)).resolves.toEqual([])
  })

  it("重新打开后恢复联网", async () => {
    setBuiltinPluginEnabled("web-search", false)
    await webSearchDetailed("查询", config, 1)
    expect(fetchMock).not.toHaveBeenCalled()

    setBuiltinPluginEnabled("web-search", true)
    fetchMock.mockResolvedValue(makeResponse(200, { webPages: { value: [] } }))
    await webSearchDetailed("查询", config, 1)

    expect(fetchMock).toHaveBeenCalled()
  })
})

describe("网页搜索请求和错误诊断", () => {
  beforeEach(() => {
    fetchMock.mockReset()
    setBuiltinPluginEnabled("web-search", true)
  })

  it("SearXNG 保留反代子路径，改用当前查询和分类参数", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, {
      results: [
        { url: "https://www.example.com/report", title: "河道报告", content: "水位记录" },
        { title: "没有链接的条目" },
      ],
    }))
    const settings: SearchApiConfig = {
      provider: "searxng",
      apiKey: "",
      searXngUrl: "search.example.com/sx/search/?stale=1#section",
      searXngCategories: ["science", "news"],
    }
    expect(await webSearch("河道 趋势", settings, 2)).toEqual([
      { title: "河道报告", url: "https://www.example.com/report", snippet: "水位记录", source: "example.com" },
    ])
    const [endpoint, options] = fetchMock.mock.calls[0]
    const url = new URL(endpoint)
    expect(url.origin + url.pathname).toBe("https://search.example.com/sx/search")
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: "河道 趋势", format: "json", categories: "science,news" })
    expect(url.hash).toBe("")
    expect(options).toEqual({ method: "GET", headers: { Accept: "application/json" } })
  })

  it("SearXNG 缺少分类时回退到 general，未配置和非法地址在联网前拒绝", async () => {
    await expect(webSearch("河道", config("none"))).rejects.toThrow("Select a search provider")
    await expect(webSearch("河道", config("searxng", ""))).rejects.toThrow("Add a SearXNG instance URL")
    await expect(webSearch("河道", { ...config("searxng", ""), searXngUrl: "http://[" }))
      .rejects.toThrow("Invalid SearXNG instance URL")
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(makeResponse(200, { results: [] }))

    await expect(webSearch("河道", {
      ...config("searxng", ""), searXngUrl: "https://search.example.com", searXngCategories: [],
    })).resolves.toEqual([])
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("categories")).toBe("general")
  })

  it("SerpApi 用已选引擎解析非通用结果列表并限制回传数量", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(200, {
      images_results: [
        { original: "https://example.com/map.png", title: "河网地图", description: "地形" },
        { thumbnail: "https://example.com/other.png", title: "其他图片" },
      ],
    }))
    const result = await webSearch("河网", {
      ...config("serpapi"), providerConfigs: { serpapi: { apiKey: "fixture-key", serpApiEngine: "google_images" } },
    }, 1)
    expect(result).toEqual([
      { title: "河网地图", url: "https://example.com/map.png", snippet: "地形", source: "example.com" },
    ])
    const request = new URL(fetchMock.mock.calls[0][0])
    expect(Object.fromEntries(request.searchParams)).toEqual({
      engine: "google_images", num: "1", q: "河网", api_key: "fixture-key",
    })
    fetchMock.mockResolvedValueOnce(makeResponse(200, { error: "quota exceeded" }))
    await expect(webSearch("河网", config("serpapi"))).rejects.toThrow("SerpApi search failed: quota exceeded")
  })

  it("Tavily 发送搜索参数并把来源域名映射到统一结果", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(200, {
      results: [{ title: "河道报告", url: "https://www.example.com/rivers", content: "流量记录" }],
    }))
    await expect(webSearchDetailed("河道", config("tavily"), 3)).resolves.toEqual({
      results: [{ title: "河道报告", url: "https://www.example.com/rivers", snippet: "流量记录", source: "example.com" }],
    })
    const [url, options] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api.tavily.com/search")
    expect(JSON.parse(options.body)).toEqual({
      api_key: "test-key", query: "河道", max_results: 3, search_depth: "advanced", include_answer: false,
    })
  })

  it.each([
    ["bocha", "Bocha", "api.bochaai.com"], ["qiniu", "Qiniu", "api.qnaigc.com"],
    ["metaso", "Metaso", "metaso.cn"], ["tavily", "Tavily", "api.tavily.com"],
    ["serpapi", "SerpApi", "serpapi.com"], ["searxng", "SearXNG", "the SearXNG instance"],
  ] as const)("%s 区分服务拒绝、网络故障和取消", async (provider, service, host) => {
    const settings = { ...config(provider), searXngUrl: "https://search.example.com" }
    fetchMock.mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
    await expect(webSearch("河道", settings)).rejects.toThrow(`${service} search failed (429): rate limited`)

    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    await expect(webSearch("河道", settings)).rejects.toThrow(`Network error reaching ${host}`)

    const cancelled = new DOMException("请求取消", "AbortError")
    fetchMock.mockRejectedValueOnce(cancelled)
    await expect(webSearch("河道", settings)).rejects.toBe(cancelled)
  })
})
