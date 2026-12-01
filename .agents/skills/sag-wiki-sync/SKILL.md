---
name: sag-wiki-sync
description: 检查 SAG-Wiki 有哪些上游更新值得同步到 QMAI。从最近的同步标签开始，只评估会影响长篇小说写作的改动。适用于检查上游更新、评估移植或记录 SAG-Wiki 同步进度。
---

# 检查 SAG-Wiki 更新

## 确定本次范围

在 QMAI 仓库根目录操作。确认 QMAI 的 `origin` 对应 `darknessomi/QMAI-CE`，另一个检出目录（通常是 `../SAG-Wiki`）的上游对应 `Zleap-AI/SAG-Wiki`。从远端获取 QMAI 同步标签与 SAG-Wiki 主分支，保留两个仓库的当前分支和工作区。

```sh
git fetch --no-tags origin 'refs/tags/sag-wiki-sync/*:refs/tags/sag-wiki-sync/*'
git -C ../SAG-Wiki fetch --no-tags origin refs/heads/main:refs/remotes/origin/main
git for-each-ref --sort=-v:refname --count=1 \
  --format='%(refname:short)%0a%(trailers:only)' 'refs/tags/sag-wiki-sync/*'
git -C ../SAG-Wiki rev-parse 'origin/main^{commit}'
```

同步标签按 `sag-wiki-sync/YYYY-MM-DD` 命名，同日有多次检查时追加 `-2`、`-3`。读取最近附注标签中的两个完整上游 SHA：

- `SAG-Wiki-Reviewed` 是上次已检查到的位置。将它赋给 `reviewed`。
- `SAG-Wiki-Integrated` 是 QMAI 已移植的上游基线，用于核对实现。标签自身指向的是 QMAI 提交。

将本次获取的 SAG-Wiki 主分支 SHA 赋给 `tip` 并固定到检查结束。先用 `git -C ../SAG-Wiki merge-base --is-ancestor "$reviewed" "$tip"` 验证历史，再检查增量。若获取失败、标签或字段缺失、历史不连续，先说明具体问题并核实基线。两个 SHA 相同时直接报告“上游没有新增提交”。

```sh
git -C ../SAG-Wiki log --first-parent --oneline "$reviewed..$tip"
git -C ../SAG-Wiki diff --name-status "$reviewed" "$tip"
```

## 判断是否影响小说写作

先扫提交主题和文件清单。对可能相关的提交打开具体差异，再沿 QMAI 调用链核对。混合 PR 可只取其中一项修复。判断依据是能否指出具体写作场景、QMAI 的现有入口，以及采纳后会改变什么行为。

- 中文章节分词与分块、长篇前文召回、SAG2 排序和 JEV 证据评分，先看 `src-tauri/src/commands/sag/` 和 `src/lib/sag-search.ts`。
- 续写上下文、人物设定与伏笔检索、原文引用定位、查重，沿 `src/lib/novel/context-engine.ts`、`src/lib/novel/search-adapter.ts` 或 `src/lib/dedup-candidates.ts` 核对。尤其留意来源章节范围、上一章草稿的可读边界和原文行号。
- 默认跳过表格与公式专用处理、导入的 Agent 聊天、上游 CLI、桌面控件和发布事项。如果同一提交也修复了普通章节正文可触发的问题，只评估这部分。排序文件仅改测试构造参数时，核实生产逻辑后再下结论。

报告标签、检查区间和结论。推荐同步的项给出上游提交、QMAI 受影响入口和可验证的写作场景。全部无关时直接给出跳过理由。普通检查到此完成；用户要求移植时再改代码并验证对应入口。

## 记录检查进度

用户要求打标时，在代表本次结果的 QMAI 提交上创建新的同名格式附注标签。标签末尾保留 `SAG-Wiki-Integrated: <完整 SHA>` 和 `SAG-Wiki-Reviewed: <完整 SHA>`。整段已核对后才把 Reviewed 推进到本次 `tip`。全部跳过时沿用 Integrated；部分移植时在附注中列出实际采纳的上游提交和待办，让后续检查能接续。尚在工作区的移植不记为已集成。仅在用户要求推送时单独推送该标签，并核对远端标签对象与解引用后的 QMAI 提交。
