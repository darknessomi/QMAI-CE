import { describe, expect, it } from "vitest"
import { allChangelog, currentVersionChangelog } from "./changelog"

describe("currentVersionChangelog", () => {
  it("只返回当前软件版本的更新日志", () => {
    const entries = currentVersionChangelog("0.4.10")

    expect(entries).toHaveLength(1)
    expect(entries[0]?.version).toBe("0.4.10")
  })

  it("历史列表中每个版本都能单独查询其完整发布说明", () => {
    const entries = allChangelog()
    expect(entries.length).toBeGreaterThan(0)
    expect(new Set(entries.map(entry => entry.version)).size).toBe(entries.length)
    for (const entry of entries) {
      expect(currentVersionChangelog(entry.version), entry.version).toEqual([entry])
      expect(entry.highlights.zh.length + entry.highlights.en.length, entry.version).toBeGreaterThan(0)
    }
  })

  it.each(["1.0.8", "1.0.32", "2.0.12", "2.1.10", "2.2.6", "99.99.99"])("合并或不存在的版本 %s 不显示独立说明", version => {
    expect(currentVersionChangelog(version)).toEqual([])
  })
})
