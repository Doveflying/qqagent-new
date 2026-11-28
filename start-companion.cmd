@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 有些终端会带 ELECTRON_RUN_AS_NODE=1，那样 Electron 会退化成纯 Node，窗口起不来
set ELECTRON_RUN_AS_NODE=

if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" "desktop"
  exit /b 0
)

echo [Companion] 没找到 Electron 运行时，改用浏览器模式
echo [Companion] 想用桌面窗口，先在项目目录执行: npm i -D electron
start "" cmd /c "timeout /t 3 >nul & start http://127.0.0.1:3082"
npx tsx src/companion/server.ts
