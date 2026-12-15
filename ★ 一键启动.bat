@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 期末答题系统 - 本地服务器

echo.
echo ==========================================
echo    期 末 答 题 系 统  正在启动
echo ==========================================
echo.

netstat -ano | findstr ":9000" | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto :already

where node >nul 2>nul
if not errorlevel 1 goto :sysnode

if exist "%~dp0node\node.exe" goto :bundled

echo 没有找到 Node.js，也没有找到随包附带的 node\node.exe。
echo 请确认解压时保留了完整文件夹（不要只复制其中几个文件）。
echo.
pause
exit /b

:sysnode
echo 正在用本机已安装的 Node.js 启动...
node server.js
goto :done

:bundled
echo 正在用随包附带的 Node.js 启动（无需安装任何软件）...
"%~dp0node\node.exe" server.js
goto :done

:already
echo 检测到 9000 端口已经有服务在运行。
echo 说明服务器已经启动过了，请直接用浏览器打开：
echo    教师端  http://localhost:9000/teacher
echo    学生端  见启动窗口里打印的局域网地址
echo.
echo 如果要重新启动，请先关闭另一个黑色服务器窗口。
echo.
pause
exit /b

:done
echo.
echo 服务器已停止。答题期间这个窗口不能关闭。
pause
