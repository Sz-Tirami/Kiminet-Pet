@echo off
chcp 65001 >nul
setlocal EnableExtensions

rem ============================================================
rem  Kiminet Pet launcher for Windows 10/11.
rem  Double-click to start. This console closes immediately after launch.
rem  Repeated launches are handled by the app single-instance lock.
rem ============================================================

rem Workspace root = the folder containing this script. Chinese and spaces are supported.
set "WORKSPACE=%~dp0"
set "APP_DIR=%WORKSPACE%hakimi-pet"
set "ELECTRON_EXE=%APP_DIR%\node_modules\electron\dist\electron.exe"

rem Clear inherited ELECTRON_RUN_AS_NODE so Electron starts as a GUI app.
set "ELECTRON_RUN_AS_NODE="

if not exist "%APP_DIR%\package.json" (
  echo [Hakimi] 未找到桌宠工程目录："%APP_DIR%"
  echo 请确认 一键启动桌宠.bat 与 hakimi-pet 文件夹位于同一目录。
  pause
  exit /b 1
)

if not exist "%ELECTRON_EXE%" (
  echo [Hakimi] 未检测到 Electron，首次运行需要安装依赖（约 100MB），请稍候...
  where npm >nul 2>nul
  if errorlevel 1 (
    echo [Hakimi] 未检测到 npm。请先安装 Node.js（LTS）后重试：https://nodejs.org/
    pause
    exit /b 1
  )
  set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
  pushd "%APP_DIR%"
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    popd
    echo [Hakimi] 依赖安装失败。请检查网络后重试，或在 hakimi-pet 目录手动执行 npm install。
    pause
    exit /b 1
  )
  popd
)

if not exist "%ELECTRON_EXE%" (
  echo [Hakimi] 未找到 Electron 可执行文件："%ELECTRON_EXE%"
  echo 请确认依赖安装成功（可在 hakimi-pet 目录执行 npm install 后重试）。
  pause
  exit /b 1
)

rem Start detached: this script exits at once, so no console window is left behind.
pushd "%APP_DIR%"
start "" "%ELECTRON_EXE%" "%APP_DIR%"
popd
exit /b 0
