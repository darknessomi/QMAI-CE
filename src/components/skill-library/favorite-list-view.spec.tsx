// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { confirmAction } from "@/lib/confirm-action"
import { toast } from "@/lib/toast"
import { useFavoriteSkillStore } from "@/stores/favorite-skill-store"
import { useWikiStore } from "@/stores/wiki-store"
import type { FavoriteSkillEntry } from "@/lib/novel/skill-favorite"
import { createDeferred } from "@/test-helpers/deferred"
import { FavoriteListView } from "./favorite-list-view"

vi.mock("@/lib/confirm-action", () => ({ confirmAction: vi.fn() }))

const favorite: FavoriteSkillEntry = {
  favoriteId: "first", library: "writing", skillId: "city-rhythm", originProjectPath: "/books/first",
  source: "linked", favoritedAt: 1,
  snapshot: {
    name: "city-rhythm", displayName: "城市节奏", description: "处理城门场景", content: "保留换岗信号",
    kind: ["structure"], stages: ["drafting"], modes: ["standard"], category: "", templateId: "",
  },
}
const newest: FavoriteSkillEntry = {
  ...favorite, favoriteId: "latest", skillId: "dialog", originProjectPath: "", source: "built-in", favoritedAt: 2,
  snapshot: { ...favorite.snapshot, name: "dialog", displayName: "对白规则", description: "区分角色声线", content: "保留口语" },
}

let host: HTMLDivElement
let root: Root

function button(label: string) {
  const found = [...host.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
  if (!found) throw new Error(`找不到收藏操作：${label}`)
  return found
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.mocked(confirmAction).mockReset()
  useFavoriteSkillStore.setState(useFavoriteSkillStore.getInitialState())
  useWikiStore.setState(useWikiStore.getInitialState())
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<FavoriteListView />))
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("技能收藏列表", () => {
  it("展示加载和空列表，按收藏时间排序并搜索名称或描述", async () => {
    expect(host.textContent).toContain("加载中")
    await act(async () => useFavoriteSkillStore.setState({ loaded: true }))
    expect(host.textContent).toContain("暂无收藏的技能")
    await act(async () => useFavoriteSkillStore.setState({ favorites: [favorite, newest] }))
    expect([...host.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["对白规则", "城市节奏"])
    expect(button("复制到当前项目").disabled).toBe(true)

    const search = host.querySelector("input")!
    const update = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value)
      search.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await update("城门场景")
    expect([...host.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["城市节奏"])
    await update("对白")
    expect([...host.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual(["对白规则"])
    await update("无匹配")
    expect(host.textContent).toContain("没有匹配的收藏")
  })

  it("复制时暂禁按钮，显示同名冲突，删除时先确认", async () => {
    const copyResult = createDeferred<{ ok: boolean; reason?: "duplicate-name" }>()
    const copy = vi.fn(() => copyResult.promise)
    const remove = vi.fn(async (id: string) => useFavoriteSkillStore.setState(({ favorites }) => ({ favorites: favorites.filter((item) => item.favoriteId !== id) })))
    const error = vi.spyOn(toast, "error").mockImplementation(() => undefined)
    vi.mocked(confirmAction).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await act(async () => {
      useWikiStore.setState({ project: { id: "second", name: "新书", path: "/books/second" } })
      useFavoriteSkillStore.setState({ loaded: true, favorites: [favorite], copyToCurrentProject: copy, removeFavorite: remove })
    })
    await act(async () => button("复制到当前项目").click())
    expect(button("复制中...").disabled).toBe(true)
    expect(copy).toHaveBeenCalledExactlyOnceWith("first")
    await act(async () => copyResult.resolve({ ok: false, reason: "duplicate-name" }))
    expect(error).toHaveBeenCalledWith("当前项目已存在同名技能，复制失败")
    expect(button("复制到当前项目").disabled).toBe(false)

    await act(async () => button("删除").click())
    expect(remove).not.toHaveBeenCalled()
    await act(async () => button("删除").click())
    expect(confirmAction).toHaveBeenLastCalledWith("确定要删除收藏「城市节奏」吗？")
    expect(remove).toHaveBeenCalledExactlyOnceWith("first")
    expect(host.textContent).toContain("暂无收藏的技能")
  })
})
