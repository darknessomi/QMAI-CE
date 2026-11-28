import { expect, it } from "vitest"
import { getTemplate } from "./templates"

it.each([
  ["research", "wiki/thesis"], ["reading", "wiki/chapters"],
  ["personal", "wiki/journal"], ["business", "wiki/decisions"],
  ["general", null],
] as const)("%s 项目模板带起始文档和对应目录", (id, extraDir) => {
  const template = getTemplate(id)
  expect(template.id).toBe(id)
  expect(template.schema).toContain("# Wiki Schema")
  expect(template.schema).toContain("wiki/index.md")
  expect(template.purpose.trim()).not.toBe("")
  if (extraDir) {
    expect(template.extraDirs).toContain(extraDir)
    expect(template.schema).toContain(extraDir)
  } else {
    expect(template.extraDirs).toEqual([])
  }
})

it("未知类型给出明确错误，界面可以提示用户重新选择", () => {
  expect(() => getTemplate("retired-template")).toThrow('Unknown template id: "retired-template"')
})
