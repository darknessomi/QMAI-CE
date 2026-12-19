---
name: qmai-release
description: 准备 QMAI 正式版本、发布多平台稳定版或核验已有正式发布。普通推送、Windows 测试包和内测版走仓库入口中各自的流程。
---

# QMAI 正式发布

仅用于 `darknessomi/QMAI-CE`。按[仓库交付规则](../../../AGENTS.md)确认任务范围。只查进度时直接核验已有版本。单独准备版本时只做本地修改和验证。推送分支及标签前确认本次授权涵盖正式发布。

[正式工作流](../../../.github/workflows/build.yml)在合并发版 PR 或手动推送 `v*` 标签时触发，会在安装包构建完成前公开 Release。测试和内测不要使用发版分支名或推送这类标签。

## 准备版本

1. 确认目标稳定版本 `X.Y.Z`，核对 `origin` 推送地址、远端 `main` 和本地、远端的 `vX.Y.Z`。已有标签时先核对指向与发布状态，不重复发版。正式发布时先获取远端主分支和标签，确认工作区干净后切到 `main`，仅快进同步至 `origin/main`。有未提交改动或分叉时保留现场，先核对差异。
2. 升版时同步四处版本号，即 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 的 `qmai` 包和 `src-tauri/tauri.conf.json`。只更新锁文件中对应的包。
3. 按上一正式标签以来的实际改动撰写中文更新说明。在 `src/lib/changelog.ts` 新增版本、日期和条目，`en` 复用 `zh`，同步维护 `currentVersionChangelog()` 和 `allChangelog()`，更新 `src/lib/changelog.spec.ts`。设置页默认显示前五条，发布说明保留全文。

## 本地验证

- 核对四处版本号和更新日志首项。用 `node scripts/release-notes.mjs <版本号> --out <临时文件>` 生成并回读，逐条对照目标版本，排除旧版内容、乱码和通用占位文案。
- 运行 `pnpm run test:mocks`、`pnpm run build` 和 `git diff --check`。其中 `test:mocks` 已覆盖更新日志和发布说明。需要单独排查时运行 `pnpm exec vitest run src/lib/changelog.spec.ts scripts/release-notes.spec.mjs`。
- 用户明确缩小验证范围时说明未验证项。必要检查失败时停止发布，区分既有失败和本次回归。只有已查明的既有问题获用户明确豁免后才可继续。

## 通过 PR 发布

1. 从最新的 `origin/main` 创建本仓库分支 `release/vX.Y.Z`，例如 `release/v4.10.0`。分支名中的版本必须与四处版本号一致。完成上述本地验证后，只推送分支，向 `main` 发起 PR。标题或正文中的版本号不会触发发版。
2. 在 PR 中注明合并后会自动打标签并正式发布。仅提出 PR 时不要自行合并或提前推送标签。
3. 合并后，工作流核对版本和主分支提交，创建附注标签 `vX.Y.Z`，并在同一次运行中构建三个平台。以 PR 合并提交为 `release_sha`。若主分支已前进或同名标签冲突，先核对差异，不移动或覆盖标签。

## 直接推送正式版

1. 仅提交本次发布差异，使用中文 Conventional Commit，例如 `chore(release): 升级版本至 X.Y.Z`。将提交 SHA 记为 `release_sha`。刷新 `origin/main`，确认它是该提交的直接父提交，有偏差则停止推送并核对。用 `git push --no-follow-tags origin "$release_sha":refs/heads/main` 单独推送主分支。
2. 再次获取远端状态。确认本地 `HEAD`、远端 `main` 与记录的 SHA 一致，且本地、远端均无目标标签。无需等待主分支 CI。若远端已前进或出现同名标签，暂停打标并核对差异。禁止强推主分支、移动或覆盖正式标签。
3. 在记录的 SHA 上创建附注标签 `vX.Y.Z`，单独运行 `git push --no-follow-tags origin refs/tags/vX.Y.Z`。遇到超时或中断，先查询远端分支、标签和已有运行记录，从未成功的步骤继续，避免重复提交或打标。

## 核验交付

核对远端附注标签解引用后的提交和三个平台实际检出的提交均为发布 SHA。通过 PR 发布时，Actions 运行列表可能显示源分支提交，应以合并提交和各任务的 Checkout 日志为准。发布后 `main` 可能继续前进，历史版本以标签和运行记录为准。

三个平台任务均成功后，核对正式 Release 已公开、非预发布，含完整中文说明和以下七项非空附件。文件前缀为 `QMaiWrite_<版本号>_`，`latest.json` 使用固定文件名。

| 平台 | 附件 |
|---|---|
| Windows x64 | `windows_X64.exe`、`windows_X64.exe.sig`、`latest.json` |
| macOS Apple Silicon | `macOS_AppleSilicon.dmg`、`macOS_AppleSilicon.app.tar.gz` |
| Linux x64 | `linux_X64.deb`、`linux_X64.AppImage` |

核对 `latest.json` 的版本、说明及 `platforms["windows-x86_64"]` 的安装包地址和签名。新发布时核实 Latest 实际指向本版，签名内容与随包 `.sig` 一致。工作流失败时保留的 Actions 构件不能代替正式附件。

报告版本、提交、工作流与 Release 链接及核验结果。构建中、部分失败或缺少附件时，列出待完成项。仅有标签或 Release 页面时不得宣称发布完成。
