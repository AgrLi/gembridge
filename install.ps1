param(
    [string]$NodePath,
    [switch]$Force,
    [switch]$CreateShortcut
)
$ErrorActionPreference = 'Stop'
$sourceRoot = $PSScriptRoot
if (!$sourceRoot -or !(Test-Path -LiteralPath (Join-Path $sourceRoot 'plugin.json') -PathType Leaf)) {
    # 支持通过 `irm https://raw.githubusercontent.com/AgrLi/gembridge/main/install.ps1 | iex` 一键在线安装
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288 } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $repoZipUrl = 'https://github.com/AgrLi/gembridge/archive/refs/heads/main.zip'
    $tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("gembridge-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    $zipPath = Join-Path $tmpRoot 'gembridge.zip'
    $extractDir = Join-Path $tmpRoot 'src'
    New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null
    try {
        Write-Output '正在从 GitHub 下载 GemBridge 最新版本...'
        Invoke-WebRequest -Uri $repoZipUrl -OutFile $zipPath -UseBasicParsing
        Write-Output '正在解压安装包...'
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)
        $innerInstaller = Get-ChildItem -LiteralPath $extractDir -Recurse -Filter 'install.ps1' | Select-Object -First 1
        if (!$innerInstaller) { throw '压缩包中未找到 install.ps1' }
        $passArgs = @{ Force = $true }
        if ($NodePath) { $passArgs['NodePath'] = $NodePath }
        if ($CreateShortcut) { $passArgs['CreateShortcut'] = $true }
        & $innerInstaller.FullName @passArgs
        return
    } finally {
        if (Test-Path -LiteralPath $tmpRoot) {
            Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
$candidates = if ($NodePath) { @($NodePath) } else {
    @((Get-Command node.exe -ErrorAction SilentlyContinue).Source,
      "$env:USERPROFILE\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe")
}
$runtime = $null
foreach ($candidate in $candidates) {
    if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    if ((& $candidate -p "Number(process.versions.node.split('.')[0]) >= 22 && typeof WebSocket === 'function'") -eq 'true') {
        $runtime = (Resolve-Path -LiteralPath $candidate).Path
        break
    }
}
if (!$runtime) { throw '需要 Node.js 22 或更高版本。可用 -NodePath 指定 node.exe。' }
$root = Join-Path $env:USERPROFILE '.gemini\config\plugins'
$target = Join-Path $root 'gembridge'
if (!(Test-Path -LiteralPath $root -PathType Container)) { throw '找不到 Antigravity 插件目录。' }
if (Test-Path -LiteralPath $target) {
    if (!$Force) { throw "目标目录已存在，未覆盖：$target（如需覆盖升级请加 -Force）" }
} else {
    New-Item -ItemType Directory -Path $target -ErrorAction Stop | Out-Null
}
# 原地逐文件覆盖，避免在 Windows 下因 sidecar 工作目录被锁定导致删除目录失败。
$files = @(
    'plugin.json',
    'toolbar.js',
    'titlebar.mjs',
    'launch-antigravity.cmd',
    'README.md',
    'assets\logo.svg',
    'assets\logo.png',
    'lib\builtin-workspace.mjs',
    'lib\config-store.mjs',
    'lib\mcp-client.mjs',
    'lib\mcp-server.mjs',
    'bin\ast-grep.exe',
    'sidecars\gembridge\main.mjs',
    'sidecars\gembridge\sidecar.json',
    'sidecars\gembridge\public\panel.css',
    'sidecars\gembridge\public\panel.mjs'
)
foreach ($rel in $files) {
    $srcFile = Join-Path $PSScriptRoot $rel
    if ($rel -eq 'bin\ast-grep.exe' -and !(Test-Path -LiteralPath $srcFile -PathType Leaf)) { continue }
    $dstFile = Join-Path $target $rel
    $dstDir = Split-Path -Parent $dstFile
    if (!(Test-Path -LiteralPath $dstDir -PathType Container)) {
        New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
    }
    Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
}
foreach ($obsolete in @('lib\tool-parser.mjs', 'lib\gemini-cdp.mjs', 'lib\gemini-bridge.js')) {
    $oldFile = Join-Path $target $obsolete
    if (Test-Path -LiteralPath $oldFile -PathType Leaf) {
        Remove-Item -LiteralPath $oldFile -Force -ErrorAction SilentlyContinue
    }
}
$manifest = Join-Path $target 'sidecars\gembridge\sidecar.json'
$config = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
$config.command = $runtime
[IO.File]::WriteAllText($manifest, ($config | ConvertTo-Json -Depth 12), [Text.UTF8Encoding]::new($false))
# 自动平滑迁移旧配置目录（config.json 与 bin/ 中的隧道客户端），不覆盖已有新文件、不删除旧目录。
$oldDataDir = Join-Path $env:USERPROFILE '.gemini\config\antigravity-gemini-browser'
$newDataDir = Join-Path $env:USERPROFILE '.gemini\config\gembridge'
if (Test-Path -LiteralPath $oldDataDir -PathType Container) {
    if (!(Test-Path -LiteralPath $newDataDir -PathType Container)) {
        New-Item -ItemType Directory -Path $newDataDir -Force | Out-Null
    }
    $oldCfg = Join-Path $oldDataDir 'config.json'
    $newCfg = Join-Path $newDataDir 'config.json'
    if ((Test-Path -LiteralPath $oldCfg -PathType Leaf) -and !(Test-Path -LiteralPath $newCfg -PathType Leaf)) {
        Copy-Item -LiteralPath $oldCfg -Destination $newCfg -Force
        Write-Output "已自动迁移旧配置文件到：$newCfg"
    }
    $oldBin = Join-Path $oldDataDir 'bin'
    $newBin = Join-Path $newDataDir 'bin'
    if (Test-Path -LiteralPath $oldBin -PathType Container) {
        if (!(Test-Path -LiteralPath $newBin -PathType Container)) {
            New-Item -ItemType Directory -Path $newBin -Force | Out-Null
        }
        foreach ($binFile in (Get-ChildItem -LiteralPath $oldBin -File -ErrorAction SilentlyContinue)) {
            $dstBinFile = Join-Path $newBin $binFile.Name
            if (!(Test-Path -LiteralPath $dstBinFile -PathType Leaf)) {
                Copy-Item -LiteralPath $binFile.FullName -Destination $dstBinFile -Force
                Write-Output "已自动迁移工具二进制：$dstBinFile"
            }
        }
    }
}
foreach ($legacyName in @('gemini-browser', 'antigravity-gemini-browser')) {
    $legacy = Join-Path $root $legacyName
    if (Test-Path -LiteralPath $legacy -PathType Container) {
        try {
            Remove-Item -LiteralPath $legacy -Recurse -Force -ErrorAction Stop
            Write-Output "已清理旧插件目录：$legacy"
        } catch {
            Write-Warning "旧插件目录仍在占用，请在完全退出 Antigravity 后手动删除或移出：$legacy"
        }
    }
}
if ($CreateShortcut) {
    $agyExe = Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe'
    if (!(Test-Path -LiteralPath $agyExe -PathType Leaf)) {
        $agyExe = Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'
    }
    if (Test-Path -LiteralPath $agyExe -PathType Leaf) {
        $desktop = [Environment]::GetFolderPath('Desktop')
        $lnkPath = Join-Path $desktop 'Antigravity (GemBridge 顶栏).lnk'
        $shell = New-Object -ComObject WScript.Shell
        $sc = $shell.CreateShortcut($lnkPath)
        $sc.TargetPath = $agyExe
        $sc.Arguments = '--remote-debugging-port=0'
        $sc.WorkingDirectory = Split-Path -Parent $agyExe
        $sc.IconLocation = "$agyExe,0"
        $sc.Save()
        Write-Output "已创建独立启动快捷方式：$lnkPath"
    } else {
        Write-Warning '未找到 Antigravity.exe，跳过创建桌面快捷方式。'
    }
}
Write-Output "已安装到 $target。如需启用右上角顶栏按钮，可使用插件自带的 launch-antigravity.cmd（或加 -CreateShortcut 创建桌面快捷方式）启动 Antigravity。"
