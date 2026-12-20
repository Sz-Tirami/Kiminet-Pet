@echo off
chcp 65001 >nul
setlocal EnableExtensions

rem ============================================================
rem  Kiminet Pet - build portable share package (pure Node, offline).
rem  Output: .\打包分享版\Kiminet Pet-windows_v1.1.zip
rem ============================================================

set "WORKSPACE=%~dp0"
set "APP_DIR=%WORKSPACE%hakimi-pet"
set "BUILD_SCRIPT=%APP_DIR%\scripts\build-portable.js"
set "ZIP_PATH=%WORKSPACE%\打包分享版\Kiminet Pet-windows_v1.1.zip"

if not exist "%APP_DIR%\package.json" (
  echo [打包] 未找到桌宠工程目录："%APP_DIR%"
  echo [打包] 请确认 一键打包分享版.bat 与 hakimi-pet 文件夹位于同一目录。
  pause
  exit /b 1
)

if not exist "%BUILD_SCRIPT%" (
  echo [打包] 未找到打包脚本："%BUILD_SCRIPT%"
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo [打包] 未检测到 Node.js。请先安装 Node.js（LTS）后重试：https://nodejs.org/
  pause
  exit /b 1
)

echo ============================================================
echo   基米奈桌宠 - 一键打包 Windows 便携分享版
echo   全程离线，不会动你的 data 私人数据，请稍候...
echo ============================================================
echo.

pushd "%APP_DIR%"
call node scripts/build-portable.js
set "BUILD_RC=%ERRORLEVEL%"
popd

echo.
if not "%BUILD_RC%"=="0" (
  echo [打包失败] 打包过程出错（退出码 %BUILD_RC%），请查看上方中文报错信息。
  echo [打包失败] 常见原因：hakimi-pet 目录缺少 node_modules\electron（请先执行 npm install）。
  pause
  exit /b %BUILD_RC%
)

if not exist "%ZIP_PATH%" (
  echo [打包失败] 未找到生成的压缩包："%ZIP_PATH%"
  pause
  exit /b 1
)

echo ============================================================
echo   打包成功！压缩包位置：
echo   %ZIP_PATH%
echo   把压缩包发给朋友，解压后双击 基米奈桌宠.exe 即可使用。
echo ============================================================
pause
exit /b 0
