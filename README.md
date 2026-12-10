<div align="center">
  <img src="assets/logo.svg" alt="GemBridge Logo" width="110" height="110" />
  <h1>GemBridge</h1>
  <p>Windows 版 Antigravity 插件（<code>v1.0.0</code>）· 一键打开 Gemini，并通过官方原生 Streamable HTTP MCP 隧道将当前工作区与外接本地 MCP 直连 Gemini 网页端</p>
  <p>
    <img alt="Version" src="https://img.shields.io/badge/version-v1.0.0-6366f1?style=flat-square" />
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows-0ea5e9?style=flat-square" />
    <img alt="Zero Deps" src="https://img.shields.io/badge/npm%20deps-0-10b981?style=flat-square" />
    <img alt="License" src="https://img.shields.io/badge/license-MIT-8b5cf6?style=flat-square" />
  </p>
</div>

## 界面与架构预览

### 架构与能力全景

![GemBridge 架构与能力全景](docs/images/architecture.png)

### 侧栏面板与工作区管理

![GemBridge 侧栏面板与 18 个内置工具预览](docs/images/panel-preview.png)

## 核心能力

- **一键打开 Gemini**：侧栏快捷按钮与窗口右上角地球图标均可在 Antigravity 内置浏览器打开 `https://gemini.google.com/` 与「关联应用」页。
- **4 种官方原生 Streamable HTTP MCP 隧道**：内置零依赖 MCP Streamable HTTP 服务端（`/mcp/<随机密钥>`，免 OAuth 直连），支持 Cloudflare 快捷隧道、Cloudflare 命名隧道、ngrok、Tailscale Funnel，并在侧栏内置对应配置步骤与官方直达链接。
- **内置本地工作区（开箱即用）**：自动跟随当前 Antigravity 打开的工作区目录，内置 18 个本地工作区工具（覆盖文件浏览、搜索、读取、编辑、AST 语法树搜索改写、Git 只读查询、受控终端作业与本地 AI CLI 委派），零外部 npm 依赖，开箱即用。
- **多模态 MCP 透传**：支持图片、资源和结构化输出，并保留工具返回的多模态内容。
- **出站敏感信息自动脱敏**：向 Gemini 转发工具结果与错误时可自动识别并打码常见密钥和凭据。
- **隧道断线自动重连**：意外断线后按配置重试，可设置最大重连次数，也可随时停止重连。
- **长任务异步化**：耗时调用可自动转入后台，支持查询、取消和查看最近任务。
- **外接 MCP 聚合与渐进发现**：支持额外接入 `stdio`、`streamable-http`、`sse` 等 MCP 服务；工具较多时可通过搜索和网关调用逐步发现，或设置为始终全量暴露。

### 内置工作区与本地 AI CLI

内置共 18 个本地工具：目录与搜索（`list_files`、`glob`、`grep`、`ast_grep`）、文件读取与编辑（`inspect_local_file`、`edit_file`、`replace`、`write_file`、`move_file`、`delete_file`）、Git 只读查询（`git_status`、`git_diff`、`git_log`）、受控终端作业（`run_command`、`command_output`、`command_input`、`command_kill`）以及本地 AI CLI 委派（`gb_delegate`）。

- 四个文件工具使用 Node.js 内置模块，无需额外 npm 包或常驻辅助进程。路径入口均经真实路径解析和授权根目录校验。
- `glob` / `grep` 的 `path` 省略时跟随当前授权工作区首个根目录。所有入口路径（包括批量读取的每一项）均先经真实路径解析和授权根目录校验；`replace` 必须显式给出 `path`。这是入口路径边界检查，不是操作系统级沙箱；遍历期间目录链接被并发修改的竞态仍需注意。
- `glob` 的 `pattern` 是数组，如 `["**/*.mjs", "!node_modules/**"]`；默认遵循 `.ignore` / `.gitignore` 并跳过常见生成目录。`grep` 使用 JavaScript 正则，默认输出匹配文件路径；内容与行号需指定 `output_mode: "content"`、`line_numbers: true`。
- `inspect_local_file` 使用 `file_path` 单文件读取，或 `files: [{ path, offset, limit, encoding }]` 批量读取 1~32 个文本行段。图片以多模态块返回；PDF 给出内置文本提取不可用的说明，原始字节使用 `view: "hex"`。
- `edit_file` 用于单文件精确修改和批量 `edits` 校验，返回紧凑 Diff；可选 `expected_revision` 使用完整 UTF-8 文件内容的 SHA-256 前 16 个十六进制字符。跨文件替换用 `replace`，支持预览及替换数上限；逐文件原子写入，不是整个目录事务。
- `run_command` 校验工作目录必须位于授权根目录，并拦截常见系统级破坏命令。完整 stdout/stderr 实时写入 `%USERPROFILE%\.gemini\config\gembridge\command-logs`（可用 `GEMBRIDGE_COMMAND_LOG_DIR` 覆盖，最多保留 50 个日志）；结果给出摘要、作业 ID 和日志路径。`background: true` 可启动长任务，随后用 `command_output` 分页续读或等待、`command_input` 写入 stdin、`command_kill` 终止进程树。关闭 `allowRunCommand` 会隐藏并拒绝这四个终端工具。
- `gb_delegate` 直接启动已安装的 AI CLI，`/gb-agy`、`/gb-codex`、`/gb-claude`、`/gb-dsh`、`/gb-grok` 分别选择目标。可以使用 `GEMBRIDGE_AI_CLI_<TARGET>` 或构造参数配置可执行路径。委派作业、完整日志、状态查询与取消由 GemBridge 管理。对应 CLI 未安装只影响该目标。`cwd` 必须通过授权工作区路径检查；关闭 `allowRunCommand` 会隐藏并拒绝 `gb_delegate`。
- `ast_grep` 优先使用插件内置 `bin/ast-grep.exe`（其他平台为 `bin/ast-grep`），随后检查用户配置目录与 PATH；支持 AST 搜索、干跑预览和显式 `apply: true` 改写。可通过 `GEMBRIDGE_AST_GREP_PATH` 指定自定义二进制路径。

文本工具在结果末尾返回 Complete / Partial 状态；Partial 后按返回的偏移继续。

## 安装

### 方式一：一行命令直接安装（推荐，无需 `git clone`）

在 Windows PowerShell 中运行：

```powershell
irm https://raw.githubusercontent.com/AgrLi/gembridge/main/install-online.ps1 | iex
```

### 方式二：让 AI 代理帮你安装

直接复制下面这句话发给 Antigravity / Codex / Claude Code：

```text
请帮我安装 GitHub 开源插件 https://github.com/AgrLi/gembridge ：在 PowerShell 中运行 `irm https://raw.githubusercontent.com/AgrLi/gembridge/main/install-online.ps1 | iex`，完成后告诉我安装结果。
```

### 方式三：手动克隆源码安装（开发者）

```powershell
git clone https://github.com/AgrLi/gembridge.git
cd gembridge
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\install.ps1" -Force
```

或下载仓库后直接双击 `install.cmd`。

### 顶栏地球图标启动说明

顶栏地球图标需要 Antigravity 启动时带上 Chromium 原生参数 `--remote-debugging-port=0`（与现有带该参数的启动入口自动共享，无需启动两次）：

- 可直接双击插件自带的 `launch-antigravity.cmd` 启动 Antigravity；
- 或在安装时加上 `-CreateShortcut` 参数在桌面生成快捷方式 **`Antigravity (GemBridge 顶栏).lnk`**；
- 未带调试参数启动时，侧栏里的 **GemBridge** 面板与原生 MCP 隧道仍完整可用。

## 4 种隧道配置步骤与官方直连

### 通用最后一步（任意方式启动后）
1. 在插件侧栏点 **「启动原生 MCP 隧道」**，等待状态变为「已就绪」。
2. 点 **「复制 MCP 网址」**。
3. 打开 [Gemini 关联应用](https://gemini.google.com/customize/connectors) → **`+ 自定义`** → 粘贴 `https://.../mcp/<密钥>`（**OAuth 客户端 ID / 密钥留空**）→ 点 **「下一步」**。

### 1. Cloudflare 快捷隧道（免登录 · 随机域名）
- 下载页：[Cloudflare cloudflared Releases](https://github.com/cloudflare/cloudflared/releases)（支持在侧栏点击 **「一键下载 cloudflared」** 自动安装到 `%USERPROFILE%\.gemini\config\gembridge\bin\cloudflared.exe`）
- 步骤：选择通道后无需填参数，直接启动即可。若共享代理出口 IP 触发 `429` 限流，请切换以下三种固定域名通道。

### 2. Cloudflare 命名隧道（永久固定域名 · 推荐）
- 控制台直连：[Cloudflare 主控制台（联网 → Tunnels）](https://dash.cloudflare.com)
- 步骤：
  1. 确保已有域名托管在 Cloudflare。
  2. 在主控制台左侧进入 **「联网 → Tunnels」** → `Create a tunnel` → 选 `Cloudflared` → 复制安装命令中 `--token` 后的长字符串。
  3. 在隧道的 `Routes / Public Hostname` 添加已发布应用（`Published application` / `Public Hostname`）：填子域名（如 `mcp.你的域名.com`），`Service Type` 选 `HTTP`，`URL` 填 `127.0.0.1:8765` 并保存。
  4. 在插件填写公网域名（`https://mcp.你的域名.com`）、Tunnel Token、本机固定端口（`8765`）→ 保存配置并启动。

### 3. ngrok（免买域名 · 免费送 1 个固定域名）
- 官方直连：[Windows 下载](https://ngrok.com/download/windows) | [获取 Authtoken](https://dashboard.ngrok.com/get-started/your-authtoken) | [领取免费固定域名](https://dashboard.ngrok.com/domains)
- 步骤：
  1. 未安装时在侧栏点击 **「一键下载 ngrok」** 自动下载并解压到 `%USERPROFILE%\.gemini\config\gembridge\bin\ngrok.exe`（也可手动下载或执行 `winget install ngrok.ngrok`）。
  2. 复制 Authtoken；在 Domains 页点 `New Domain` 免费领取 1 个固定域名（如 `xxx.ngrok-free.app`）。
  3. 在插件填入 Authtoken 与固定静态域名 → 保存配置并启动（免费额度：2 万次请求/月、1 GB 流量/月）。

### 4. Tailscale Funnel（端到端 TLS · 免费固定 `*.ts.net`）
- 官方直连：[Windows 下载](https://tailscale.com/download/windows) | [DNS / HTTPS 设置](https://login.tailscale.com/admin/dns) | [设备管理](https://login.tailscale.com/admin/machines)
- 步骤：
  1. 安装 Tailscale Windows 客户端并在右下角托盘登录账号。
  2. 打开 Admin DNS 页面，开启 **MagicDNS** 与 **HTTPS Certificates**。
  3. 在插件切换为 Tailscale Funnel 并点击启动（首次开启 Funnel 按提示打开授权链接确认后再启动一次即可）。
  4. 与 Clash 共用建议用系统代理模式；如开 TUN 模式，请将 `100.64.0.0/10` 与 `*.ts.net` 加入绕过列表。
