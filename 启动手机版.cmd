@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem 手机端要和电脑连同一个 Wi-Fi。这里把后端从「只听本机」改成「听局域网」，
rem 一旦监听 0.0.0.0 就会自动生成访问码，手机第一次要用带 t= 的链接进。

set COMPANION_HOST=0.0.0.0
if "%COMPANION_PORT%"=="" set COMPANION_PORT=3082

echo.
echo  Companion 手机版
echo  --------------------------------------------
echo  1. 手机和这台电脑连同一个 Wi-Fi
echo  2. 看下面「手机：http://...」那一行，在手机浏览器里打开
echo  3. 想装到桌面就「添加到主屏幕」
echo  --------------------------------------------
echo.

npx tsx src/companion/server.ts

if errorlevel 1 (
  echo.
  echo 起来失败了。常见原因：
  echo   - 3082 已被桌面版占着：先把桌面版退出，或者 set COMPANION_PORT=3083 再跑
  echo   - 没装依赖：先执行 npm install
  echo.
  pause
)
