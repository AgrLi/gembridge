@echo off
setlocal
rem 独立启动 Antigravity 并开启本机随机调试端口，使插件顶栏快捷按钮无需依赖任何第三方启动器。
set "AGY_EXE=%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe"
if not exist "%AGY_EXE%" set "AGY_EXE=%ProgramFiles%\Antigravity\Antigravity.exe"
if not exist "%AGY_EXE%" (
  for /f "delims=" %%I in ('where Antigravity.exe 2^>nul') do (
    set "AGY_EXE=%%I"
    goto :found
  )
)
:found
if not exist "%AGY_EXE%" (
  echo 未找到 Antigravity.exe，请手动确认安装路径。
  pause
  exit /b 1
)
start "" "%AGY_EXE%" --remote-debugging-port=0 %*
