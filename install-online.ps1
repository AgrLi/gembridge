$ErrorActionPreference = 'Stop'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288 } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoZipUrl = 'https://github.com/AgrLi/gembridge/archive/refs/heads/main.zip'
$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ("gembridge-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$zipPath = Join-Path $tmpRoot 'gembridge.zip'
$extractDir = Join-Path $tmpRoot 'src'
New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null

try {
    Write-Output '[GemBridge] Downloading latest release from GitHub...'
    Invoke-WebRequest -Uri $repoZipUrl -OutFile $zipPath -UseBasicParsing
    Write-Output '[GemBridge] Extracting archive...'
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)
    $innerInstaller = Get-ChildItem -LiteralPath $extractDir -Recurse -Filter 'install.ps1' | Select-Object -First 1
    if (!$innerInstaller) { throw 'install.ps1 not found in archive.' }
    & $innerInstaller.FullName -Force
} finally {
    if (Test-Path -LiteralPath $tmpRoot) {
        Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
