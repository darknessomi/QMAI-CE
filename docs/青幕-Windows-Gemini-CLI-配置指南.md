# 请帮我在 Windows 上配置青幕，让我用 Gemini 写作

请作为我的电脑配置助手，帮我在 **青幕 AI 写作 CE（QMAI）桌面版**里，用我已有的 Google 账号调用 Gemini。以下按青幕 4.9.0 的界面编写。请用中文带我做完，最后告诉我以后在哪儿选模型。

**接入方式选「Antigravity CLI (local)」，命令是 `agy`，最低版本为 1.5.0。** 青幕通过 ACP 与它通信。只装了 `gemini` 命令还不够。无需为此安装 Node.js、WSL 或另一套编辑器，也不用在青幕里填 API Key 或接口地址。

如果你能操作我的 Windows 电脑，请先检查现状，只补缺失的步骤。如果你只能聊天，请每次给我一个操作和预期结果，等我反馈后继续。登录、验证码和浏览器授权由我本人完成。不要索取或转发密码、授权链接、验证码、令牌或密钥。

## 1. 先检查有没有装过

用平时打开青幕的 Windows 账户，从开始菜单打开普通 **Windows PowerShell**。先运行以下只读检查。

```powershell
Get-Command agy -All -ErrorAction SilentlyContinue | Select-Object CommandType, Source
where.exe agy
Test-Path "$env:LOCALAPPDATA\agy\bin\agy.exe"
```

- 找到可信的 `agy.exe` 或 `agy.cmd`，运行 `agy --version`。达到 1.5.0 就跳到第 3 步。版本过低时运行 `agy update`，然后再查版本。
- 找不到命令，但最后一行是 `True`，说明默认位置已有程序，先看下面的 PATH 排查。
- 两处都没有找到，才执行第 2 步。如果有多个结果，先核对来源。青幕在 Windows 会优先查找 `agy.cmd`，再查找 `agy.exe`，可能与 PowerShell 选中的版本不同。

## 2. 仅在缺少 agy 时安装

对照 [Google 官方安装说明](https://antigravity.google/docs/getting-started/)核对 Windows PowerShell 下载地址。把安装分两步做，先下载并查看脚本。

```powershell
$agyInstaller = Invoke-RestMethod -Uri 'https://antigravity.google/cli/install.ps1' -ErrorAction Stop
$agyInstaller
```

确认来源和内容无误后，在同一个 PowerShell 窗口执行刚才检查过的脚本。它会安装到当前用户目录并配置命令路径。下载失败、内容异常或系统安全策略拦截时停下，不要关闭防护。

```powershell
Invoke-Expression -Command $agyInstaller
```

如果青幕显示的是 `install.sh | bash`，在 Windows PowerShell 里跳过它。安装完成后关掉终端窗口，从开始菜单重新打开 PowerShell，运行 `where.exe agy` 和 `agy --version`，确认能找到程序并且版本达标。

## 3. 用有会员权益的 Google 账号登录

先运行 `agy --help` 查看本机支持的命令。如果支持 `agy login --status`，先检查登录状态。已登录时请我确认账号是否正确，不要擅自退出或切换账号。

需要登录时，在我能看到的 PowerShell 窗口运行以下命令。

```powershell
agy login
```

请暂停操作，让我在浏览器里选择开通会员的 Google 账号并授权。等终端确认成功再继续。如果旧版没有 `login` 子命令，直接运行 `agy`，按首次启动提示完成设置和 Google 登录，然后退出交互界面。

如果本机支持 `agy models`，用它查看有哪些 Gemini 模型。实际可用模型和额度取决于账号与套餐。不要替我开通额外计费、购买点数或改成 API Key 计费。参见 [Google 登录说明](https://antigravity.google/docs/install/)、[命令参考](https://antigravity.google/docs/cli/reference/)和[套餐与额度](https://antigravity.google/docs/plans/)。

## 4. 在青幕里启用并选中 Gemini

1. 先让我保存正在编辑的内容，等生成任务结束。完全退出青幕，再从开始菜单打开，让软件读到新环境。
2. 进入 **设置 → 模型设置 → 大语言模型 → 我的模型设置**。如果已有 Antigravity 卡片就展开它，否则点 **＋ 添加提供方 → Antigravity CLI (local)**。如果页面要求填 API Key，请返回检查提供方，别选 Google Gemini 直连。
3. 在「CLI 状态」点 **重新检查**。看到「Antigravity CLI 可用」后点 **拉取模型**，选一个本账号能用的 Gemini 模型，确认它出现在上方已选列表里。保留已有模型，不要全选或清空。
4. 新配置只选一个模型，点 **测试模型**。测试会消耗额度，且会逐个测试已选模型。如果旧配置已选了很多模型，可跳过批量测试，直接用下一节的单次对话验证。
5. 点 **保存配置**，确认卡片右上角的启用开关已打开。测试成功不会自动保存。若配置已保存且没有修改，按钮灰色是正常的。
6. 回到写作聊天框，打开模型选择器，选中 **Antigravity CLI 下刚保存的 Gemini 模型**。正文写作用聊天框选中的模型。无需改「默认模型（通用）」、审稿模型、决策模型或网页搜索。

## 5. 验收

请用没有私人书稿的空白测试项目开新对话。青幕可能会把项目上下文一起发给模型，未经我同意不要在真实作品里测试。确认聊天框选中的提供方和模型后，发送一句话。

> 请只回复“连接成功”，不要调用工具，不要创建或修改任何文件。

收到正常回复且没有认证、权限或额度错误，才算写作对话已验证。只看到版本号或模型列表时，请说明验证到了哪一步。最后用一行报告 **agy 版本、登录状态、青幕检测结果、选中的模型、实际对话结果**。如果失败，给出脱敏后的关键报错和下一步操作。

## 卡住时按现象排查

| 现象 | 下一步 |
| --- | --- |
| 文件存在，但命令找不到 | 运行 `& "$env:LOCALAPPDATA\agy\bin\agy.exe" --version`。若成功，在开始菜单搜索「编辑账户的环境变量」，打开用户变量里的 `Path`，点「编辑 → 新建」，仅在缺失时添加 `%LOCALAPPDATA%\agy\bin`。保留其他条目，重开终端和青幕。 |
| 终端能用，青幕找不到或版本不对 | 确认两边用同一 Windows 账户。核对 `where.exe agy` 与青幕显示的路径，检查是否有旧的 `agy.cmd` 抢先被选中。PowerShell 别名和 WSL 内的安装不能代替 Windows 程序。不要直接删除旧文件。 |
| 没有 Antigravity 提供方 | 先确认使用的是青幕桌面版，并检查「我的模型设置」中是否已添加。记录软件版本，核对该版本是否支持此入口。 |
| 登录成功但 ACP 无模型或超时 | 检查版本、账号、网络和 `agy models` 的结果，再回青幕点「重新检查」。青幕会自行启动 ACP，无需手动常驻运行 `agy acp`。 |
| 提示需要 `GEMINI_API_KEY` | 检查是否选错提供方，或本机 agy 曾配置为 API 密钥模式。先告知我影响，不要读取密钥内容或直接改写已有配置。 |
| 提示无权限或额度耗尽 | 让我确认登录账号和套餐。若支持，可用 `agy usage` 查看额度。改选当前账号有权限且有剩余额度的 Gemini 模型，或等额度恢复，避免反复重试。 |
